import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { readCliBinding } from './binding-store.mjs';
import { resolveCliExecutionPolicy } from './external-driver.mjs';
import { normalizeCapabilities } from './registry.mjs';

const success = text => ({ kind: 'success', text });
const failure = text => ({ kind: 'error', text });
const empty = () => success('No compactable history yet.');
const unconfirmed = () => failure('Compaction unconfirmed. Changes may already have taken effect. Check the session before retrying.');

function formatResult(result) {
  switch (result?.outcome) {
    case 'completed': {
      const { beforeTokens, afterTokens, durationMs } = result;
      const valid = value => Number.isSafeInteger(value) && value >= 0;
      const summary = valid(beforeTokens) && valid(afterTokens)
        ? `${beforeTokens} → ${afterTokens} tokens`
        : 'Context compacted.';
      const duration = valid(durationMs) ? ` (${durationMs} ms)` : '';
      return success(summary + duration);
    }
    case 'no_change': return empty();
    case 'unconfirmed': return unconfirmed();
    default: return failure('Invalid compaction result.');
  }
}

async function nativeCompact(ctx, { agent, signal, commandId }) {
  const backend = ctx.get('compaction');
  if (!backend) return failure('Native compaction is disabled.');
  let result;
  try {
    result = await backend.compactNow(agent, signal, commandId);
  } catch (error) {
    if (signal.aborted) return failure('Compaction cancelled.');
    if (error?.name !== 'ManualCompactionError') throw error;
    const messages = {
      busy: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.',
      cancelled: 'Compaction cancelled.',
      changed: 'The history selected for compaction changed before it could be replaced. The attempt is recorded in the session log.',
      summary: 'Compaction could not produce a useful summary. The attempt is recorded in the session log.',
      commit: 'Some session history may have changed. Inspect the current session state before retrying.',
      persistence: 'Compaction finished, but the session could not be saved.',
    };
    return failure(messages[error.code] ?? 'Compaction failed.');
  }
  if (result === null) return empty();
  return {
    kind: 'success',
    text: `Compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens).`,
    sourceEventSeq: result.summarySeq,
  };
}

async function execute(ctx, invocation) {
  const { agent, rawInput, commandId } = invocation;
  if (rawInput.trim()) return failure('Usage: /compact (no arguments)');
  const registry = ctx.get('externalAgents');
  const { provider, model } = agent.model.current();
  const driver = registry.getDriverByProvider(provider);
  // A disabled or unloaded driver must never send its history to a native model.
  if (!driver && !registry.listDrivers().some(row => row.providerId === provider)) {
    if (!ctx.llm.listProviders().some(item => item.id === provider)) {
      return failure('Selected provider unavailable. Switch models or re-enable the driver.');
    }
    return nativeCompact(ctx, invocation);
  }
  if (!driver || !registry.isExternalProvider(provider)) return failure('External driver unavailable.');
  if (!driver.compact) return failure('Compaction is not supported by this driver.');
  return agent.runMaintenance(async maintenance => {
    const signal = AbortSignal.any([maintenance, invocation.signal, AbortSignal.timeout(300_000)]);
    signal.throwIfAborted();
    const { session } = agent;
    const binding = readCliBinding(session, driver.id);
    if (binding?.inheritedFromFork) return failure('Fork has no independent thread yet.');
    if (!binding?.externalSessionId.trim() || binding.dshSessionId !== session.id || binding.provider !== provider) {
      return failure('No owned external session.');
    }
    const { permission, cwd } = resolveCliExecutionPolicy(ctx, session);
    const capabilities = normalizeCapabilities(driver.capabilities);
    if (!capabilities.resume) return failure('This driver cannot resume the compacted session.');
    if (!capabilities.permissions.includes(permission)) {
      return failure('Unsupported permission mode.');
    }
    registry.checkHostWork(session.id, cwd);
    const current = agent.model.current();
    if (current.provider !== provider || current.model !== model ||
        registry.getDriverByProvider(provider) !== driver || !registry.isExternalProvider(provider)) {
      return failure('Model route changed.');
    }
    // Only the driver's terminal result settles a human command. Activities are
    // neither conversation messages nor evidence of a successful compaction.
    // DSH settles command/done itself on request cancellation, discarding our return value.
    const warnOnCancel = () => {
      try {
        appendPluginRecord(session, 'plugin:dsh-external-agents/compaction', {
          id: commandId, trigger: 'manual', status: 'cancelled',
        });
      } catch {
        ctx.logger.warn('Could not record the compact cancellation warning.');
      }
    };
    signal.throwIfAborted();
    invocation.signal.addEventListener('abort', warnOnCancel, { once: true });
    try {
      const result = await driver.compact({
        operationId: commandId, externalSessionId: binding.externalSessionId,
        cwd, permission, signal, model: model === 'default' ? undefined : model, env: {},
      }, { emit() {} });
      signal.throwIfAborted();
      return formatResult(result);
    } catch (error) {
      // Cleanup can outlive the deadline after an explicit engine failure.
      const aborted = error?.name === 'AbortError' || (signal.aborted && error === signal.reason);
      if (!aborted) throw error;
      if (signal.reason?.name === 'TimeoutError') return unconfirmed();
      return failure('Compaction cancelled. Changes may already have taken effect.');
    } finally {
      invocation.signal.removeEventListener('abort', warnOnCancel);
    }
  });
}

// A scoped fallback leaves the global name available even if the official
// plugin is loaded later. ScopedLayers uses undefined for the global view.
export function installCompact(ctx) {
  const scopes = new Map();
  let warned = false;
  const attach = agent => {
    const scope = agent.ctx.inject(['commands'], local => {
      let unregister;
      const sync = () => {
        if (local.commands.find(undefined, 'compact')) {
          if (!warned) {
            warned = true;
            ctx.logger.warn('Disable the existing /compact command to enable external compaction.');
          }
          if (unregister) {
            const dispose = unregister;
            unregister = undefined;
            dispose();
          }
          return;
        }
        if (local.commands.find(agent, 'compact')) return;
        unregister = local.commands.register({
          definitionId: 'dsh-hybrid-agent-loop/compact',
          name: 'compact',
          description: 'Compact older conversation history',
          handler: invocation => execute(ctx, invocation).catch(error =>
            failure(String(error?.message ?? error ?? '').trim() || 'Compaction failed.')),
        });
      };
      sync();
      local.on('commands/change', sync);
    });
    scopes.set(agent, scope);
    return scope.await();
  };
  ctx.on('agent/created', async ({ agent }) => { await attach(agent); });
  ctx.on('agent/disposed', ({ agent }) => { scopes.delete(agent); });
  ctx.effect(() => () => Promise.all([...scopes.values()].map(scope => scope.dispose())));
  for (const agent of ctx.agents.list()) void attach(agent);
}
