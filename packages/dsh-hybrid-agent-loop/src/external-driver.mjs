import {
  isSafeForTipOnlyNativeFork, latestSessionSeq, readCliBinding, resolveBindingWatermarkSeq, saveCliBinding,
} from './binding-store.mjs';
import { planBinding } from './binding.mjs';
import { runInvocation } from './runtime.mjs';
import { sessionProjection } from './session-projection.mjs';
import { HISTORY_TOOL_NAME, buildBudgetedHandoff } from './handoff-budget.mjs';
import { normalizeCapabilities } from './registry.mjs';

export { CLI_BINDING_RECORD_TYPE, readCliBinding } from './binding-store.mjs';

export class CliPermissionError extends Error {}

export class CliInputError extends Error {
  constructor(reason, message) {
    super(reason);
    this.messageId = message?.id;
  }
}

/**
 * Resolve effective CLI permission tier (`readOnly` | `default` | `full`) from
 * DSH's native `ctx.sandboxPolicy` and `ctx.approval` services.
 * @param {any} ctx
 * @param {any} session
 * @returns {{ permission: 'readOnly' | 'default' | 'full'; cwd: string }}
 */
export function resolveCliExecutionPolicy(ctx, session) {
  const sandboxPolicy = ctx.get?.('sandboxPolicy');
  const approval = ctx.get?.('approval');
  const permissionPresets = ctx.get?.('permissionPresets');
  const resolved = sandboxPolicy ? sandboxPolicy.resolve({ session }) : undefined;
  const sandboxMode = resolved?.mode ?? 'workspace-write';
  const effectiveApproval =
    approval?.effectivePolicy?.(session) ??
    approval?.overrideOf?.(session) ??
    approval?.config?.policy ??
    'ask';
  const cwd = ctx.get?.('workingDirectory')?.get?.(session) ?? resolved?.workspaceRoot ?? session.header?.cwd ?? process.cwd();

  let currentPreset;
  try {
    currentPreset = permissionPresets?.current?.(session);
  } catch {
    currentPreset = undefined;
  }

  if (
    currentPreset === 'auto' ||
    (sandboxMode === 'danger-full-access' && effectiveApproval !== 'never')
  ) {
    throw new CliPermissionError(
      '外部智能体暂不支持「自动审查（auto）」权限模式，请切换到「仅可查看」「工作区内修改」或「完全权限」。（External coding agents do not support the experimental "auto" review permission preset yet.）',
    );
  }

  if (sandboxMode === 'read-only') {
    return { permission: 'readOnly', cwd };
  }
  if (sandboxMode === 'danger-full-access' && effectiveApproval === 'never') {
    return { permission: 'full', cwd };
  }
  return { permission: 'default', cwd };
}

/**
 * Resolve whether DSH Plan Mode is currently active on `session`, checking both
 * preset-isolated `planMode` service instances and root `ctx.planMode`.
 * @param {any} ctx
 * @param {any} agent
 * @param {any} session
 */
export function resolvePlanModeActive(ctx, agent, session) {
  const presets = ctx.get?.('agentPresets');
  const planModeService =
    presets?.serviceFor?.(agent, 'planMode') ??
    agent?.ctx?.get?.('planMode') ??
    ctx.get?.('planMode');
  if (!planModeService) {
    return false;
  }
  try {
    if (typeof planModeService.selectedActive === 'function') {
      return Boolean(planModeService.selectedActive(session));
    }
    if (typeof planModeService.loggedActive === 'function') {
      return Boolean(planModeService.loggedActive(session));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Resolve the active DSH Agent Preset ID for `agent`/`session` (e.g. `'standard'`,
 * `'minimal'`, `'cordis'`, or a custom preset id).
 * @param {any} ctx
 * @param {any} agent
 * @param {any} session
 */
export function resolveAgentPresetId(ctx, agent, session) {
  const presets = ctx.get?.('agentPresets');
  const id =
    presets?.composedPreset?.(agent?.ctx) ??
    presets?.presetForSession?.(session) ??
    session?.header?.agentPreset ??
    null;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Infer an image MIME type from a filename or path extension when attachment metadata omits it.
 * @param {string} [hint]
 */
function inferImageMediaType(hint) {
  const normalized = String(hint || '').toLowerCase();
  if (normalized.endsWith('.png')) return 'image/png';
  if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) return 'image/jpeg';
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.gif')) return 'image/gif';
  return undefined;
}

/**
 * Format a concise approval reason string for DSH's native approval card, including
 * bounded operation details (`req.detail`) since DSH's approval UI only renders `toolName`
 * and `reason`.
 * @param {{ toolName?: string; reason?: string; detail?: string }} req
 */
export function formatApprovalReason(req) {
  const baseReason = String(
    req?.reason || `External agent requests approval for ${req?.toolName || 'tool'}`,
  ).trim();
  const rawDetail = typeof req?.detail === 'string' ? req.detail.trim() : '';
  if (!rawDetail) return baseReason;
  if (baseReason.includes(rawDetail)) return baseReason;
  const maxDetailChars = 400;
  const clipped =
    rawDetail.length > maxDetailChars
      ? `${rawDetail.slice(0, maxDetailChars - 1)}…`
      : rawDetail;
  return `${baseReason}\n${clipped}`;
}

/**
 * Extract plain user text and normalized local image attachments from a batch of UserMessages.
 * Supports both real DSH `ctx.attachments` durable references (`imageHostPath` / `fileHostPath`)
 * and legacy `attachment.savedPath` fixtures.
 * @param {readonly any[]} messages
 * @param {any} [ctx]
 * @returns {{ text: string; imagePaths: string[]; imageAttachments: Array<{ path: string; mediaType?: string; name?: string }> }}
 */
export function extractPromptPayload(messages, ctx) {
  const textParts = [];
  const imagePaths = [];
  const imageAttachments = [];
  const attachmentsService = ctx?.get?.('attachments');

  const resolveHostPath = (attachment, resolver) => {
    if (!attachment || typeof attachment !== 'object') return undefined;
    if (typeof attachmentsService?.[resolver] === 'function') {
      try {
        const hostPath = attachmentsService[resolver](attachment);
        if (typeof hostPath === 'string' && hostPath) return hostPath;
      } catch {
        // Fall through to savedPath fallback for synthetic/legacy fixtures.
      }
    }
    return typeof attachment.savedPath === 'string' && attachment.savedPath
      ? attachment.savedPath
      : undefined;
  };

  for (const message of messages) {
    if (!message || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (block?.type === 'file') {
        const hostPath = resolveHostPath(block.attachment, 'fileHostPath');
        if (!hostPath) throw new CliInputError('Cannot resolve file attachment', message);
        textParts.push(`[File: ${block.attachment.name || hostPath} at ${hostPath}]`);
      } else if (block?.type === 'image') {
        const hostPath = resolveHostPath(block.attachment, 'imageHostPath');
        if (!hostPath) throw new CliInputError('Cannot resolve image attachment', message);
        const name = typeof block.attachment.name === 'string' ? block.attachment.name : undefined;
        const mediaType = (typeof block.attachment.mediaType === 'string' && block.attachment.mediaType) ||
          inferImageMediaType(name) || inferImageMediaType(hostPath);
        imagePaths.push(hostPath);
        textParts.push({ image: imagePaths.length });
        imageAttachments.push({ path: hostPath, ...(mediaType ? { mediaType } : {}), ...(name ? { name } : {}) });
      }
    }
  }
  const mixed = textParts.some(part => typeof part === 'string' && part.trim());
  const text = mixed ? textParts.map(part => typeof part === 'string' ? part : `[Image ${part.image}]`).join('\n\n') : '';
  if (!text && !imagePaths.length) throw new CliInputError('External input contains no text or images');
  return { text, imagePaths, imageAttachments };
}

/**
 * Build a bounded conversation handoff digest from earlier surface messages when
 * switching providers/models, starting a fresh external CLI session, or resuming an
 * external CLI thread after intervening turns executed on another model/engine.
 * @param {any} session
 * @param {{ maxChars?: number; afterSeq?: number; header?: string } | number} [options]
 */
export function buildHandoffSummary(session, options = {}) {
  const normalized = typeof options === 'number' ? { maxChars: options } : options;
  return buildBudgetedHandoff(session, normalized).text;
}


export function executeExternalCliTurn(params, host) {
  return runInvocation(() => prepareInvocation(params, host));
}

function prepareInvocation(params, host) {
  const {
    ctx,
    agent,
    session,
    turn,
    selection,
    claimedMessages,
    signal,
    onSteerReady,
  } = params;

  const externalAgents = ctx.get?.('externalAgents');
  if (!externalAgents) {
    throw new Error('externalAgents service is not mounted; cannot execute external coding agent turn.');
  }
  const driver = externalAgents.getDriverByProvider(selection.provider);
  if (!driver || (params.expectedDriver && driver !== params.expectedDriver)) {
    throw new Error(
      `External coding agent driver for provider "${selection.provider}" is not registered or enabled.`,
    );
  }
  const engine = driver.id;
  const checkOwner = () => {
    externalAgents.checkHostWork?.(session.id, cwd);
    if (externalAgents.getDriverByProvider(selection.provider) !== driver ||
        (params.expectedDriver && !externalAgents.isExternalProvider(selection.provider))) {
      throw new Error('External driver changed during preparation');
    }
  };

  const { permission, cwd } = resolveCliExecutionPolicy(ctx, session);
  externalAgents.checkHostWork?.(session.id, cwd);
  const planMode = resolvePlanModeActive(ctx, agent, session);
  const agentPresetId = resolveAgentPresetId(ctx, agent, session);
  const capabilities = normalizeCapabilities(driver.capabilities);
  const supportedPermissions = capabilities.permissions;
  if (!supportedPermissions.includes(permission)) {
    throw new CliPermissionError(
      `External coding agent "${driver.provider.displayName}" does not support permission mode "${permission}" (supported: ${supportedPermissions.join(', ')}).`,
    );
  }

  const resolvedModel = externalAgents.resolveModel(selection.provider, selection.model);
  const extract = messages => {
    const payload = extractPromptPayload(messages, ctx);
    if (payload.imageAttachments.length && !resolvedModel.inputModalities?.includes('image')) {
      throw new CliInputError(`Model ${selection.model} does not support images`,
        messages.find(message => message.content?.some(block => block.type === 'image')));
    }
    return payload;
  };
  const admit = () => {
    try {
      return extract(claimedMessages);
    } catch (error) {
      if (!(error instanceof CliInputError)) throw error;
      const original = host.pendingClaim();
      if (original.length === claimedMessages.length && original.every((message, index) => message === claimedMessages[index])) throw error;
      if (original.length) extract(original);
      throw new Error('Pre-step produced invalid external input', { cause: error });
    }
  };
  const { text: userPrompt, imageAttachments } = admit();
  const policyMatches = () => {
    const policy = resolveCliExecutionPolicy(ctx, session);
    return policy.permission === permission && policy.cwd === cwd &&
      resolvePlanModeActive(ctx, agent, session) === planMode && resolveAgentPresetId(ctx, agent, session) === agentPresetId;
  };
  const liveEligible = () => {
    checkOwner();
    const current = agent.model.current();
    return current && (current.provider !== selection.provider ||
      (current.model === selection.model && current.reasoningEffort === selection.reasoningEffort)) && policyMatches();
  };
  const existingBinding = readCliBinding(session, engine);

  const modelArg = selection.model === 'default' ? undefined : selection.model;
  const reasoningArg = driver.capabilities?.reasoningEffort === false ? '' : selection.reasoningEffort || '';
  const plan = planBinding(existingBinding, capabilities, {
    atTip: () => isSafeForTipOnlyNativeFork(ctx, existingBinding),
    watermark: () => resolveBindingWatermarkSeq(session, existingBinding),
  });
  const historyEnd = latestSessionSeq(session);
  const buildEffectivePrompt = (mode, contributions, combinedSystemPromptAppend) => {
    const handoffBudgetBase = {
      maxTokens: externalAgents.getHandoffSettings?.()?.maxTokens,
      contextWindow: resolvedModel?.context?.contextWindow,
      reservedText: [userPrompt, combinedSystemPromptAppend, ...contributions.promptPrefixes].filter(Boolean).join('\n\n'),
      historyToolAvailable: capabilities.mcpServers && contributions.historyToolAvailable,
      historyToolName: HISTORY_TOOL_NAME,
      throughSeq: historyEnd,
    };
    const priorHandoff =
      mode === 'fresh'
        ? buildHandoffSummary(session, {
            ...handoffBudgetBase,
            ...(existingBinding?.inheritedFromFork
              ? {
                  header:
                    'Conversation history from this forked DSH session (starting a fresh external CLI thread from the fork point):',
                }
              : {}),
          })
        : typeof plan.syncedUpToSeq === 'number'
          ? buildHandoffSummary(session, {
              ...handoffBudgetBase,
              afterSeq: plan.syncedUpToSeq,
              header:
                mode === 'fork'
                  ? 'Incremental conversation update between the forked external thread turn and the fork point (handled by another model / native DSH):'
                  : 'Incremental conversation update since your last turn in this DSH session (handled by another model / native DSH):',
            })
          : '';
    const promptSections = [];
    if (combinedSystemPromptAppend && !capabilities.systemPromptAppend) {
      promptSections.push(combinedSystemPromptAppend);
    }
    if (contributions.promptPrefixes.length > 0) {
      promptSections.push(contributions.promptPrefixes.join('\n\n'));
    }
    if (priorHandoff) {
      promptSections.push(priorHandoff);
    }
    return promptSections.length > 0
      ? `${promptSections.join('\n\n')}\n\nCurrent user request:\n${userPrompt}`
      : userPrompt;
  };

  return {
    driver, capabilities, signal, plan, checkOwner, buildEffectivePrompt, policyMatches,
    cwd, modelArg, reasoningArg, permission, planMode, imageAttachments,
    output: sessionProjection(params, host, resolvedModel),
    live: host.live, liveEligible, livePayload: message => extract([message]), onSteerReady, markFailed: host.markFailed,
    inject: context => agent.inject(context),
    warn: (...args) => ctx.logger?.warn(...args),
    holdHostWork: operation => externalAgents.holdHostWork?.(session.id, cwd, operation),
    prepareContributions: callbacks => externalAgents.prepareTurnContributions({
      sessionId: session.id, driver, selection, permission, cwd, agentPresetId, planMode, ...callbacks,
    }),
    requestApproval(req, approvalSignal) {
      const service = ctx.get?.('approval');
      if (!service) return undefined;
      return Promise.resolve(service.request({
        agent,
        toolName: String(req.toolName || 'external_tool'),
        reason: formatApprovalReason(req),
        signal: approvalSignal,
      }));
    },
    saveBinding(record) {
      saveCliBinding(session, turn, {
        engine, provider: selection.provider, model: modelArg || '', reasoning: reasoningArg,
        permission, planMode, ...record,
      });
    },
  };
}
