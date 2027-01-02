import { installCompact } from './compact.mjs';
/**
 * Cordis service plugin `dsh-hybrid-agent-loop`:
 * Drop-in replacement for `@deepseek-ai/dsh-agent-loop` providing `ctx.agentLoop`
 * and registering itself as the `ctx.agents` factory. Preserves all native DSH
 * projections (`modelSelection`, `inbox`), system-prompt variables, persistence
 * lifecycle, and crash recovery while routing external CLI providers to
 * `ExternalCliDriver`.
 */

import { randomUUID } from 'node:crypto';
import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent';
import { brandString } from '@deepseek-ai/dsh-brand';
import { errorChain } from '@deepseek-ai/dsh-llm';
import {
  SessionLogOffset,
  SessionPreparation,
  interruptedTurnClosers,
} from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { HybridLoopAgent } from './hybrid-agent.mjs';
import { stageImportHistory } from './import-history.mjs';
import { inboxProjectionDefinition } from './inbox.mjs';
import { ExternalAgentsService } from './registry.mjs';

export { createBackgroundEventHub } from './background-events.mjs';
export { createHostJobsMirror } from './host-jobs-mirror.mjs';
export { BG_TASK_RECORD_TYPE, CURRENT_PROCESS_BOOT_ID, collectActiveBackgroundTasks } from './history.mjs';
export { classifyContextTag, filterTurnInputItems } from './turn-input.mjs';
export { HybridLoopAgent } from './hybrid-agent.mjs';
export { inboxProjectionDefinition, HybridLoopInbox } from './inbox.mjs';
export {
  DRIVERS_CONFIG_PATH,
  DRIVERS_LIST_PATH,
  DRIVERS_REFRESH_MODELS_PATH,
  DriverVirtualLlmAdapter,
  EXTERNAL_AGENTS_CONTRACT_VERSION,
  ExternalAgentsService,
  SUPPORTED_CONTRACT_VERSIONS,
} from './registry.mjs';
export {
  CLI_BINDING_RECORD_TYPE,
  KNOWN_CONTEXT_FORMS,
  assembleTurnInputItems,
  buildHandoffSummary,
  executeExternalCliTurn,
  extractContextMetadata,
  extractPromptPayload,
  formatContextItemText,
  mapMessagesToTurnItems,
  readCliBinding,
  renderDefaultTurnPrompt,
  resolveCliExecutionPolicy,
} from './external-driver.mjs';
export {
  DEFAULT_HANDOFF_TOKEN_CAP,
  HISTORY_TOOL_NAME,
  buildBudgetedHandoff,
  computeHandoffCharBudget,
  estimateTokens,
} from './handoff-budget.mjs';

export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8;
export const CONFIGURED_AGENT_IDENTITIES_KEY = 'configuredAgentIdentities';

/** Cordis const enum FiberState values: FAILED=3, DISPOSED=4, UNLOADING=5. */
const INACTIVE_STATES = new Set([5, 4, 3]);

function throwCollectedFailures(failures, message) {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}

class FactoryOwnership {
  constructor(fiber) {
    this.fiber = fiber;
    this.accepting = true;
    this.teardown = new AbortController();
    this.inactive = Promise.withResolvers();
    this.liveAgents = new Set();
    this.startupTasks = new Set();
  }

  get signal() {
    return this.teardown.signal;
  }

  isActive() {
    return this.accepting && !INACTIVE_STATES.has(this.fiber.state);
  }

  track(dispose) {
    this.liveAgents.add(dispose);
    return () => {
      this.liveAgents.delete(dispose);
    };
  }

  trackStartup(job) {
    this.startupTasks.add(job);
    const forget = () => {
      this.startupTasks.delete(job);
    };
    void job.then(forget, forget);
  }

  trackWrapper(job) {
    this.trackStartup(job.then(() => undefined, () => undefined));
  }

  async waitWhileActive(job) {
    await Promise.race([job, this.inactive.promise]);
  }

  async dispose() {
    this.accepting = false;
    this.teardown.abort(new Error('hybrid agent loop is not active'));
    this.inactive.resolve();
    const settlements = await Promise.allSettled([
      ...[...this.liveAgents].map((dispose) => dispose()),
      ...this.startupTasks,
    ]);
    const failures = [];
    for (const result of settlements) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    throwCollectedFailures(failures, 'hybrid agent loop disposal failed');
  }
}

async function raceAbort(operation, signal, id) {
  const toAbortError = () =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });
  if (signal.aborted) throw toAbortError();
  const aborted = Promise.withResolvers();
  const listener = () => {
    aborted.reject(toAbortError());
  };
  signal.addEventListener('abort', listener, { once: true });
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise]);
  } finally {
    signal.removeEventListener('abort', listener);
  }
}

async function raceAbortCall(operation, signal, id, releaseAbandoned) {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason });
  }
  const pending = Promise.resolve().then(operation);
  try {
    return await raceAbort(pending, signal, id);
  } catch (error) {
    if (signal.aborted && releaseAbandoned !== undefined) {
      void pending.then(releaseAbandoned, () => undefined);
    }
    throw error;
  }
}

function assertAgentOptions(options) {
  if (
    options.maxTokens !== undefined &&
    (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)
  ) {
    throw new TypeError('agent maxTokens must be a positive safe integer');
  }
}

function applyLauncherIdentities(agents, identities) {
  if (identities === undefined) return agents;
  return agents.map((agent) => {
    const identity = identities[agent.id];
    if (identity === undefined) return agent;
    const { sessionId: _s, resumeSessionId: _r, ...rest } = agent;
    return identity.resume
      ? { ...rest, resumeSessionId: identity.id }
      : { ...rest, sessionId: identity.id };
  });
}

function validateConfiguredAgents(agents) {
  const exactIdentities = new Map();
  for (const { id, sessionId, resumeSessionId } of agents) {
    const hasResumeId = resumeSessionId !== undefined && resumeSessionId !== '';
    if (sessionId !== undefined && hasResumeId) {
      throw new Error(`agent "${id}": sessionId and resumeSessionId are mutually exclusive`);
    }
    const exactIdentity = hasResumeId ? resumeSessionId : sessionId;
    if (exactIdentity === undefined) continue;
    const firstId = exactIdentities.get(exactIdentity);
    if (firstId !== undefined) {
      throw new Error(
        `agents "${firstId}" and "${id}" use duplicate exact session identity "${exactIdentity}"`,
      );
    }
    exactIdentities.set(exactIdentity, id);
  }
}

export class HybridAgentLoop extends Service {
  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections'];

  static Config = z.object({
    maxParallelToolCalls: z.number().step(1).min(1).default(DEFAULT_MAX_PARALLEL_TOOL_CALLS).volatile(),
    agents: z
      .array(
        z.object({
          id: z.string().required(),
          sessionId: z.string().min(1),
          provider: z.string(),
          model: z.string(),
          reasoningEffort: z.string().min(1),
          maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
          cwd: z.string(),
          resumeSessionId: z.string(),
        }),
      )
      .default([]),
  });

  constructor(ctx, config) {
    // A manual row toggle can override disabled: !!js before the first restart.
    // Leave the native loop in charge. Service registers immediately in super().
    const started = ctx.get('profileContext')?.startedBundles;
    if (started && !started.includes('dsh-external-agents') && ctx.get('agentLoop')) {
      return {};
    }
    super(ctx, 'agentLoop');
    this.config = {
      agents: applyLauncherIdentities(config.agents ?? [], ctx.get(CONFIGURED_AGENT_IDENTITIES_KEY)),
      maxParallelToolCalls: config.maxParallelToolCalls,
    };
    validateConfiguredAgents(this.config.agents);
    this.ownership = new FactoryOwnership(ctx.fiber);
    this.runtime = { ctx };
  }

  async [Service.init]() {
    const ctx = this.runtime.ctx;
    const ownership = this.ownership;
    ctx.effect(() => () => ownership.dispose(), 'hybridAgentLoop.transactions()');
    if (!ctx.get('externalAgents')) {
      const registryFiber = ctx.plugin(ExternalAgentsService);
      await registryFiber.await();
    }
    installCompact(ctx);
    this.modelProjectionHandle = await ctx.sessionProjections.register(
      modelSelectionProjectionDefinition,
    );
    this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition);
    ctx.effect(() => ctx.agents.setFactory(this), 'hybridAgentLoop.setFactory()');
    ctx.systemPrompt.variable(
      'provider',
      (context) => context.modelSelection?.provider ?? context.agent?.options.provider,
    );
    ctx.systemPrompt.variable(
      'model',
      (context) => context.modelSelection?.model ?? context.agent?.options.model,
    );

    for (const { id, sessionId, cwd, resumeSessionId, ...options } of this.config.agents) {
      const meta = cwd === undefined ? {} : { cwd };
      if (resumeSessionId === undefined || resumeSessionId === '') {
        const configuredId = sessionId ?? brandString(`${id}-session-${randomUUID()}`);
        const persistence = sessionId === undefined ? undefined : ctx.get('sessionPersistence');
        if (persistence === undefined) {
          const startup = this.create(configuredId, options, meta).then(
            () => undefined,
            (error) => {
              this.reportConfiguredStartupFailure(id, 'restore', configuredId, error);
            },
          );
          this.ownership.trackStartup(startup);
        } else {
          const startup = this.restoreOrCreateConfigured(
            ctx,
            persistence,
            configuredId,
            options,
            meta,
          ).catch((error) => {
            this.reportConfiguredStartupFailure(id, 'restore', configuredId, error);
          });
          this.ownership.trackStartup(startup);
        }
        continue;
      }
      ctx.effect(() => {
        const fiber = ctx.inject(['sessionPersistence'], (childCtx) => {
          void this.resumeWith(ctx, childCtx.sessionPersistence, {
            resumeSessionId,
            agentOptions: options,
            setup: (_agentCtx, agent) => {
              this.applyConfiguredRoute(agent, options);
            },
          }).catch((error) => {
            this.reportConfiguredStartupFailure(id, 'resume', resumeSessionId, error);
          });
        });
        return fiber.dispose;
      }, `hybridAgentLoop.resume(${id})`);
    }
  }

  applyConfiguredRoute(agent, options) {
    const { provider, model, reasoningEffort } = options;
    if (!provider || !model) return;
    const previous = agent.model.current();
    const selection = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
    if (
      selection.reasoningEffort === undefined &&
      previous !== undefined &&
      previous.provider === selection.provider &&
      previous.model === selection.model &&
      previous.reasoningEffort !== undefined
    ) {
      selection.reasoningEffort = previous.reasoningEffort;
    }
    agent.model.select(selection);
  }

  reportConfiguredStartupFailure(configId, action, sessionId, error) {
    if (!this.ownership.isActive()) return;
    this.ctx.logger?.warn(
      `agent "${configId}": config-driven ${action} of "${sessionId}" failed: ${errorChain(error)}`,
    );
    const args = ['agent-loop/config-start-failed', { sessionId, error }];
    for (const callback of this.ctx.events.dispatch('emit', args)) {
      try {
        void Promise.resolve(callback(...args)).catch(() => {});
      } catch {}
    }
  }

  async restoreOrCreateConfigured(ownerCtx, persistence, sessionId, agentOptions, meta) {
    await this.waitForDrainingConfiguredIdentity(ownerCtx, sessionId);
    if (!this.ownership.isActive()) return;
    try {
      await this.resumeWith(ownerCtx, persistence, {
        resumeSessionId: sessionId,
        agentOptions,
        setup: (_agentCtx, agent) => {
          this.applyConfiguredRoute(agent, agentOptions);
        },
      });
      return;
    } catch (error) {
      if (!this.ownership.isActive()) return;
      if (!(error instanceof SessionPersistenceNotFoundError)) throw error;
    }
    await this.create(sessionId, agentOptions, meta);
  }

  async waitForDrainingConfiguredIdentity(ownerCtx, sessionId) {
    if (
      ownerCtx.agents.get(sessionId) === undefined &&
      ownerCtx.sessions.get(sessionId) === undefined
    ) {
      return;
    }
    const released = Promise.withResolvers();
    const checkReleased = () => {
      if (
        ownerCtx.agents.get(sessionId) === undefined &&
        ownerCtx.sessions.get(sessionId) === undefined
      ) {
        released.resolve();
      }
    };
    const disposeAgentListener = ownerCtx.on('agent/disposed', () => {
      checkReleased();
    });
    const disposeSessionListener = ownerCtx.on('session/disposed', checkReleased);
    try {
      checkReleased();
      await this.ownership.waitWhileActive(released.promise);
    } finally {
      disposeAgentListener();
      disposeSessionListener();
    }
  }

  async initializeAgent(ownerCtx, options) {
    const { session, agentOptions, source, stored, setup, signal: callerSignal } = options;
    const id = session.id;
    const loopCtx = this.runtime.ctx;

    const abort = new AbortController();
    const onCallerAbort = () => {
      abort.abort(
        callerSignal?.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }),
      );
    };
    const onFactoryTeardown = () => {
      abort.abort(this.ownership.signal.reason);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true });

    let machine;
    let detachSession;
    let detachAgent;
    let disposing;
    let publication;
    let ready = false;
    const machineReady = Promise.withResolvers();

    const teardown = () =>
      (disposing ??= (async () => {
        abort.abort(
          new Error(
            this.ownership.isActive()
              ? `agent "${id}" lifecycle disposed`
              : 'hybrid agent loop is not active',
          ),
        );
        callerSignal?.removeEventListener('abort', onCallerAbort);
        this.ownership.signal.removeEventListener('abort', onFactoryTeardown);
        const failures = [];
        try {
          if (publication !== undefined) await publication.promise;
          if (machine === undefined) await machineReady.promise;
          if (machine !== undefined) {
            try {
              machine.cancel({ kind: 'disposed' }, { keepInbox: !ready });
            } catch (error) {
              failures.push(error);
            }
            await machine.whenIdle();
          }
        } catch (error) {
          failures.push(error);
        }
        try {
          await machine?.scope.dispose();
        } catch (error) {
          failures.push(error);
        }
        try {
          await stored?.handle.close();
        } catch (error) {
          failures.push(error);
        }
        try {
          detachAgent?.();
          detachSession?.();
        } finally {
          untrack();
        }
        throwCollectedFailures(failures, `agent "${id}" disposal failed`);
      })());

    let unfollowScope;
    let unfollowOwner;
    const dispose = async () => {
      try {
        await teardown();
      } finally {
        await Promise.all([unfollowOwner?.(), unfollowScope?.()]);
      }
    };
    const untrack = this.ownership.track(dispose);

    try {
      assertAgentOptions(agentOptions);
      ownerCtx.fiber.assertActive();
      if (!this.ownership.isActive()) throw new Error('hybrid agent loop is not active');
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason });
      }
      const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn;
      const projections = {
        modelSelection: this.modelProjectionHandle.readerFor(session),
        inbox: this.inboxProjectionHandle.readerFor(session),
      };
      unfollowOwner = ownerCtx.effect(function* () {
        const created = (machine = new HybridLoopAgent(
          loopCtx,
          id,
          agentOptions,
          session,
          projections,
          lastTurn,
          abort.signal,
        ));
        machineReady.resolve();
        if (!INACTIVE_STATES.has(loopCtx.fiber.state)) {
          unfollowScope = loopCtx.effect(function* () {
            yield created.scope.rawDispose;
            yield () => teardown();
          }, `hybridAgentLoop.scope(${id})`);
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`));
          try {
            await teardown();
          } finally {
            await unfollowScope?.();
          }
        };
      }, `hybridAgentLoop.lifecycle(${id})`);
    } catch (error) {
      machineReady.resolve();
      untrack();
      callerSignal?.removeEventListener('abort', onCallerAbort);
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown);
      await stored?.handle.close().catch(() => {});
      throw error;
    }

    const assertLive = () => {
      if (!abort.signal.aborted) return;
      throw abort.signal.reason instanceof Error
        ? abort.signal.reason
        : new Error(String(abort.signal.reason));
    };

    try {
      if (machine === undefined) throw new Error(`agent "${id}" lifecycle did not construct its driver`);
      const agent = machine;
      assertLive();

      return await agent.runMaintenance(async () => {
        publication = Promise.withResolvers();
        try {
          assertLive();
          await this.appendUnstoredSuffix(stored, session);
          assertLive();
          detachSession = agent.ctx.sessions.enter(session);
          agent.ctx.sessions.announce(session);
          assertLive();
          const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id);
          assertLive();
          setupCommit?.commit();
          assertLive();
          detachAgent = loopCtx.agents.enter(agent);
          await loopCtx.agents.announce(agent, source, abort.signal);
          assertLive();
          ready = true;
          callerSignal?.removeEventListener('abort', onCallerAbort);
          return { agent, dispose };
        } catch (error) {
          agent.cancel({ kind: 'disposed' }, { keepInbox: true });
          throw error;
        } finally {
          publication.resolve();
          publication = undefined;
        }
      });
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
  }

  async create(id, options = {}, meta = {}) {
    const preparation = SessionPreparation.create(
      this.runtime.ctx.sessions.prepare(id, { meta }),
    );
    try {
      const stored = await this.createStoredSession(preparation.session);
      return (
        await this.initializeAgent(this.ctx, {
          session: preparation.session,
          stored,
          agentOptions: options,
          source: 'startup',
        })
      ).agent;
    } finally {
      preparation[Symbol.dispose]();
    }
  }

  async createStoredSession(session, signal) {
    const persistence = this.runtime.ctx.get('sessionPersistence');
    if (persistence === undefined) return undefined;
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(signal === undefined ? {} : { signal }),
    });
    return { handle, storedCount: 0 };
  }

  async appendUnstoredSuffix(stored, session) {
    if (stored === undefined) return;
    const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount));
    if (suffix.length > 0) await stored.handle.append(suffix);
    stored.storedCount += suffix.length;
  }

  async createAgent(ownerCtx, options) {
    const preparation = SessionPreparation.create(
      this.runtime.ctx.sessions.prepare(options.sessionId, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
        ...(options.meta === undefined ? {} : { meta: options.meta }),
        ...(options.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: options.inheritedEventCount }),
      }),
    );
    const published = (async () => {
      try {
        const staged = options.importHistoryLength === undefined ? undefined
          : await stageImportHistory(
              this.runtime.ctx.get('sessionPersistence'), preparation.session,
              options.importHistoryLength, AbortSignal.any([this.ownership.signal, ...(options.signal ? [options.signal] : [])]),
            );
        const stored = staged ?? (
          options.signal === undefined
            ? await this.createStoredSession(preparation.session)
            : await raceAbortCall(
                () => this.createStoredSession(preparation.session, options.signal),
                options.signal,
                options.sessionId,
                (abandoned) => {
                  void abandoned?.handle.close().catch(() => {});
                },
              ));
        return await this.initializeAgent(ownerCtx, {
          session: preparation.session,
          stored,
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          signal: options.signal,
          source: 'startup',
        });
      } finally {
        preparation[Symbol.dispose]();
      }
    })();
    this.ownership.trackWrapper(published);
    return published;
  }

  async resume(ownerCtx, options) {
    const persistence = this.runtime.ctx.get('sessionPersistence');
    if (persistence === undefined) {
      throw new Error(
        'cannot resume: session persistence is not configured (load a dsh-session-persistence backend)',
      );
    }
    return this.resumeWith(ownerCtx, persistence, options);
  }

  resumeWith(ownerCtx, persistence, options) {
    const id = options.resumeSessionId;
    const published = (async () => {
      const ownerAbort = new AbortController();
      const unfollowOwner = ownerCtx.effect(
        () => () => {
          ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`));
        },
        `hybridAgentLoop.resume-load(${id})`,
      );
      const fused = AbortSignal.any([
        ...(options.signal === undefined ? [] : [options.signal]),
        ownerAbort.signal,
        this.ownership.signal,
      ]);
      let handle;
      let stored;
      let preparation;
      try {
        try {
          handle = await raceAbortCall(
            () => persistence.open(id, 'write', { signal: fused }),
            fused,
            id,
            (abandoned) => {
              void abandoned.close();
            },
          );
          const coldRead = await handle.read(0, undefined, { signal: fused });
          fused.throwIfAborted();
          const persisted = coldRead.events;
          const closers = interruptedTurnClosers(persisted);
          if (closers.length > 0) await handle.append(closers);
          preparation = SessionPreparation.create(
            this.runtime.ctx.sessions.prepare(id, {
              seed: [...persisted, ...closers],
              meta: structuredClone(handle.header),
              inheritedEventCount: handle.inheritedEventCount,
              eventState: coldRead.eventState,
            }),
          );
          stored = { handle, storedCount: persisted.length + closers.length };
          await this.appendUnstoredSuffix(stored, preparation.session);
        } finally {
          await unfollowOwner();
        }
        ownerCtx.fiber.assertActive();
        if (!this.ownership.isActive()) throw new Error('hybrid agent loop is not active');
        const owned = stored;
        handle = undefined;
        return await this.initializeAgent(ownerCtx, {
          session: preparation.session,
          stored: owned,
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          signal: options.signal,
          source: 'resume',
        });
      } finally {
        preparation?.[Symbol.dispose]();
        await handle?.close().catch(() => {});
      }
    })();
    this.ownership.trackWrapper(published);
    return published;
  }
}

export default HybridAgentLoop;
