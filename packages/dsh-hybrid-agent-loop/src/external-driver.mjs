/**
 * ExternalCliDriver — drives one turn of any registered `ExternalAgentDriver`
 * (`local-codex`, `local-claude`, `local-antigravity`, or third-party drivers)
 * while emitting a 100% DSH Session Format V4 compliant event timeline, live
 * AssistantStreamFrames, native approvals, durable CLI session bindings,
 * TurnContributor composition, and cross-provider handoff context.
 */

import {
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm';
import { ToolCallRecovery } from '@deepseek-ai/dsh-session';
import {
  appendPluginRecord,
  canonicalHeader,
  headerEquals,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store';
import { liveSteering } from './live-steer.mjs';
import { AssistantStreamAttempt } from './loop.mjs';
import { HISTORY_TOOL_NAME, buildBudgetedHandoff } from './handoff-budget.mjs';
import { normalizeCapabilities } from './registry.mjs';

/** Durable ignorable plugin record type for external CLI session bindings. */
export const CLI_BINDING_RECORD_TYPE = 'plugin:dsh-external-agents/cli-binding';

/**
 * Read the latest CLI session binding recorded on a DSH Session.
 * @param {any} session
 * @returns {{ engine: string; provider: string; model: string; reasoning: string; permission: string; planMode?: boolean; externalSessionId: string; dshSessionId?: string; syncedUpToSeq?: number; syncedUpToTurn?: number; recordSeq: number; inheritedFromFork: boolean } | undefined}
 */
export function readCliBinding(session) {
  const events = session.snapshotEvents();
  let endSeedSeq = -1;
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
      endSeedSeq = typeof event.seq === 'number' ? event.seq : idx;
      break;
    }
  }
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    const record = pluginRecordOf(event);
    if (!record || record.type !== CLI_BINDING_RECORD_TYPE) continue;
    const data = record.data;
    if (
      data &&
      typeof data === 'object' &&
      typeof data.externalSessionId === 'string' &&
      typeof data.engine === 'string'
    ) {
      const recordSeq = typeof event.seq === 'number' ? event.seq : idx;
      const mismatchedSessionId =
        typeof data.dshSessionId === 'string' && data.dshSessionId !== session.id;
      const beforeForkBoundary = endSeedSeq >= 0 && recordSeq < endSeedSeq;
      return {
        ...data,
        recordSeq,
        inheritedFromFork: mismatchedSessionId || beforeForkBoundary,
      };
    }
  }
  return undefined;
}

export class CliPermissionError extends Error {}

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

  const resolveFileHostPath = (attachment) => {
    if (!attachment || typeof attachment !== 'object') return undefined;
    if (typeof attachmentsService?.fileHostPath === 'function') {
      try {
        const hostPath = attachmentsService.fileHostPath(attachment);
        if (typeof hostPath === 'string' && hostPath) return hostPath;
      } catch {
        // Fall through to savedPath fallback for synthetic/legacy fixtures.
      }
    }
    return typeof attachment.savedPath === 'string' && attachment.savedPath
      ? attachment.savedPath
      : undefined;
  };

  const resolveImageHostPath = (attachment) => {
    if (!attachment || typeof attachment !== 'object') return undefined;
    if (typeof attachmentsService?.imageHostPath === 'function') {
      try {
        const hostPath = attachmentsService.imageHostPath(attachment);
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
    if (message.source?.kind === 'runtime-context') continue;
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        const trimmed = block.text.trim();
        if (trimmed) textParts.push(trimmed);
      } else if (block?.type === 'file' && block.attachment) {
        const hostPath = resolveFileHostPath(block.attachment);
        if (hostPath) {
          textParts.push(`[File: ${block.attachment.name || hostPath} at ${hostPath}]`);
        }
      } else if (block?.type === 'image' && block.attachment) {
        const hostPath = resolveImageHostPath(block.attachment);
        if (hostPath) {
          const mediaType =
            (typeof block.attachment.mediaType === 'string' && block.attachment.mediaType) ||
            inferImageMediaType(block.attachment.name) ||
            inferImageMediaType(hostPath);
          const name =
            typeof block.attachment.name === 'string' && block.attachment.name
              ? block.attachment.name
              : undefined;
          imagePaths.push(hostPath);
          imageAttachments.push({
            path: hostPath,
            ...(mediaType ? { mediaType } : {}),
            ...(name ? { name } : {}),
          });
        }
      }
    }
  }
  return { text: textParts.join('\n\n'), imagePaths, imageAttachments };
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

/**
 * Determine whether an inherited binding from a parent DSH session is safe to
 * pass to a tip-only native fork (`capabilities.fork && !capabilities.forkAtTurn`).
 * Tip-only forks cannot truncate parent turns after the fork boundary, so we
 * require the parent session to still be live (or readable) and have no turns
 * recorded on that same external thread after `binding.syncedUpToSeq`.
 *
 * @param {any} ctx
 * @param {any} binding
 */
function isSafeForTipOnlyNativeFork(ctx, binding) {
  const parentSessionId = typeof binding?.dshSessionId === 'string' ? binding.dshSessionId : '';
  if (!parentSessionId) return false;
  const parentSession =
    ctx.get?.('agents')?.get?.(parentSessionId)?.session ??
    ctx.get?.('sessions')?.get?.(parentSessionId);
  if (!parentSession || typeof parentSession.snapshotEvents !== 'function') {
    return false;
  }
  const parentEvents = parentSession.snapshotEvents();
  const syncedSeq = typeof binding.syncedUpToSeq === 'number' ? binding.syncedUpToSeq : -1;
  const recordSeq = typeof binding.recordSeq === 'number' ? binding.recordSeq : -1;
  const watermark = Math.max(syncedSeq, recordSeq);
  if (watermark < 0) return false;
  for (let idx = parentEvents.length - 1; idx >= 0; idx -= 1) {
    const event = parentEvents[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (seq <= watermark) break;
    const record = pluginRecordOf(event);
    if (
      record?.type === CLI_BINDING_RECORD_TYPE &&
      record.data?.externalSessionId === binding.externalSessionId
    ) {
      return false;
    }
    if (event?.type === 'turn/start' || event?.type === 'user/message') {
      return false;
    }
  }
  return true;
}

function latestSessionSeq(session) {
  const events = session.snapshotEvents?.() ?? [];
  if (events.length === 0) return -1;
  const last = events[events.length - 1];
  return typeof last?.seq === 'number' ? last.seq : events.length - 1;
}

function resolveBindingWatermarkSeq(session, binding) {
  if (!binding) return undefined;
  if (typeof binding.syncedUpToSeq === 'number') return binding.syncedUpToSeq;
  const events = session.snapshotEvents?.() ?? [];
  if (typeof binding.syncedUpToTurn === 'number') {
    for (let idx = events.length - 1; idx >= 0; idx -= 1) {
      const event = events[idx];
      if (event?.type === 'turn/end' && event.data?.turn === binding.syncedUpToTurn) {
        return typeof event.seq === 'number' ? event.seq : idx;
      }
    }
  }
  const recordSeq = binding.recordSeq;
  if (typeof recordSeq === 'number') {
    for (const event of events) {
      if (typeof event?.seq === 'number' && event.seq > recordSeq && event.type === 'turn/end') {
        return event.seq;
      }
    }
    return recordSeq;
  }
  return undefined;
}

/**
 * Stringify tool arguments deterministically as valid JSON text.
 * @param {unknown} value
 */
function serializeArguments(value) {
  if (typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify({ input: value });
    }
  }
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

/**
 * Ensure `request/header` and `request/context` are logged inside the open turn
 * for the external CLI provider/model route so V4 relationships and token meters stay intact.
 * @param {any} session
 * @param {{ provider: string; model: string; reasoningEffort?: string }} selection
 * @param {boolean} requestHeaderLogged
 * @param {number | undefined} contextWindow
 * @returns {boolean} updated requestHeaderLogged flag
 */
function logExternalRequestEnvelope(session, selection, requestHeaderLogged, contextWindow) {
  const config = {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  };
  const header = canonicalHeader({ config });
  const baseline = session.requestHeader();
  if (!requestHeaderLogged) {
    session.append('request/header', {
      header,
      reason: baseline === undefined ? 'initial' : 'resume',
    });
  } else if (baseline === undefined || !headerEquals(baseline, header)) {
    session.append('request/header', {
      header,
      reason: 'change',
      startsSeries: true,
    });
  }

  const requestContext = {
    provider: selection.provider,
    model: selection.model,
    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
  };
  const previousContext = session.requestContext();
  if (
    previousContext?.provider !== requestContext.provider ||
    previousContext?.model !== requestContext.model ||
    previousContext?.contextWindow !== requestContext.contextWindow
  ) {
    session.append('request/context', requestContext);
  }
  return true;
}

export function isExternalSelection(agent, selection) {
  const provider = selection.provider;
  if (agent.loopCtx.get('externalAgents')?.isExternalProvider(provider)) return true;
  if (!agent.loopCtx.llm.listProviders().some(item => item.id === provider)
      && readCliBinding(agent.session)?.provider === provider) {
    throw new Error(`External coding agent driver for "${provider}" is not installed or enabled. Switch models or re-enable the driver plugin.`);
  }
  return false;
}

export async function executeSelectedTurn(agent, selection, turn, signal, claimedMessages, step) {
  const result = await executeExternalCliTurn({
    ctx: agent.loopCtx,
    agent,
    session: agent.session,
    dispatch: agent.dispatch,
    turn,
    selection,
    claimedMessages,
    step,
    signal,
    nextAttempt: () => ++agent.assistantAttemptCounter,
    nextRevision: () => ++agent.assistantStreamRevision,
    onStepChange: (stepNumber) => {
      if (agent.phase.kind === 'running') agent.phase.step = stepNumber;
    },
    requestHeaderLogged: agent.requestHeaderLogged,
    onSteerReady: (handler) => {
      agent.liveSteerHandler = handler;
    },
  });
  agent.requestHeaderLogged = result.requestHeaderLogged;
  agent.requestSurfaceGeneration = agent.session.surface.contentGeneration;
  return result.turnEndReason;
}

export async function executeExternalCliTurn(params) {
  const {
    ctx,
    agent,
    session,
    dispatch,
    turn,
    selection,
    claimedMessages,
    signal,
    nextAttempt,
    nextRevision,
    onStepChange,
    onSteerReady,
  } = params;

  const externalAgents = ctx.get?.('externalAgents');
  if (!externalAgents) {
    throw new Error('externalAgents service is not mounted; cannot execute external coding agent turn.');
  }
  const driver = externalAgents.getDriverByProvider(selection.provider);
  if (!driver) {
    throw new Error(
      `External coding agent driver for provider "${selection.provider}" is not registered or enabled.`,
    );
  }
  const engine = driver.id;

  const { text: userPrompt, imageAttachments } = extractPromptPayload(claimedMessages, ctx);
  const { permission, cwd } = resolveCliExecutionPolicy(ctx, session);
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
  const existingBinding = readCliBinding(session);

  const modelArg = selection.model === 'default' ? undefined : selection.model;
  const reasoningArg = selection.reasoningEffort || '';
  const supportsResume = capabilities.resume;
  const matchesImportedBinding =
    Boolean(existingBinding?.imported) &&
    existingBinding.engine === engine;
  const matchesRuntimeBinding = existingBinding?.engine === engine;
  const canResumeBinding =
    supportsResume &&
    Boolean(existingBinding?.externalSessionId) &&
    !existingBinding.inheritedFromFork &&
    (matchesRuntimeBinding || matchesImportedBinding);
  const canNativeForkAtTurn =
    Boolean(existingBinding?.inheritedFromFork) &&
    Boolean(existingBinding?.externalSessionId) &&
    existingBinding.engine === engine &&
    capabilities.fork &&
    capabilities.forkAtTurn &&
    Boolean(existingBinding.externalTurnId);
  const canNativeForkAtTip =
    Boolean(existingBinding?.inheritedFromFork) &&
    Boolean(existingBinding?.externalSessionId) &&
    existingBinding.engine === engine &&
    capabilities.fork &&
    !canNativeForkAtTurn &&
    isSafeForTipOnlyNativeFork(ctx, existingBinding);
  const canForkBinding = !canResumeBinding && (canNativeForkAtTurn || canNativeForkAtTip);

  const resumeWatermarkSeq =
    canResumeBinding || canForkBinding
      ? resolveBindingWatermarkSeq(session, existingBinding)
      : undefined;
  const contributions = await externalAgents.prepareTurnContributions({
    sessionId: session.id,
    driver,
    permission,
    cwd,
    signal,
    isResuming: canResumeBinding || canForkBinding,
    agentPresetId,
    planMode,
  });

  const combinedSystemPromptAppend = contributions.systemPromptAppends.join('\n\n');
  const historyToolAvailable = Boolean(
    capabilities.mcpServers &&
      contributions.mcpServers &&
      Object.prototype.hasOwnProperty.call(contributions.mcpServers, 'dsh_host'),
  );
  const handoffBudgetBase = {
    maxTokens: externalAgents.getHandoffSettings?.()?.maxTokens,
    contextWindow: resolvedModel?.context?.contextWindow,
    reservedText: [userPrompt, combinedSystemPromptAppend, ...contributions.promptPrefixes]
      .filter(Boolean)
      .join('\n\n'),
    historyToolAvailable,
    historyToolName: HISTORY_TOOL_NAME,
  };
  const buildEffectivePrompt = (mode) => {
    const priorHandoff =
      mode === 'fresh'
        ? buildHandoffSummary(session, {
            ...handoffBudgetBase,
            ...(existingBinding?.inheritedFromFork
              ? {
                  header:
                    'Conversation history from this rewound/forked DSH session (starting a fresh external CLI thread from the fork point):',
                }
              : {}),
          })
        : typeof resumeWatermarkSeq === 'number'
          ? buildHandoffSummary(session, {
              ...handoffBudgetBase,
              afterSeq: resumeWatermarkSeq,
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
  const initialMode = canResumeBinding ? 'resume' : canForkBinding ? 'fork' : 'fresh';
  const effectivePrompt = buildEffectivePrompt(initialMode);
  const forkFromSessionId = canForkBinding ? existingBinding.externalSessionId : undefined;
  const forkAtTurnId = canNativeForkAtTurn
    ? existingBinding.externalTurnId
    : undefined;

  let stepNumber = params.step ?? 1;
  let live;
  let stepOpen = false;
  let turnClosed = false;
  let requestHeaderLogged = params.requestHeaderLogged;
  /** @type {AssistantStreamAttempt | null} */
  let activeStream = null;
  let currentBlockIndex = -1;
  let currentBlockType = null;
  let latestUsage = undefined;
  let toolRecovery = null;
  let stopRecovery = null;
  let boundSessionId = canResumeBinding ? existingBinding.externalSessionId : undefined;
  let boundTurnId = undefined;
  let bindingPersistedThisTurn = false;
  let sessionBoundReceived = false;
  let hasAssistantOutput = false;
  let deferBindingPersist = canForkBinding;
  const persistCliBinding = (externalSessionId) => {
    if (!externalSessionId) return;
    bindingPersistedThisTurn = true;
    try {
      appendPluginRecord(session, CLI_BINDING_RECORD_TYPE, {
        engine,
        provider: selection.provider,
        model: modelArg || '',
        reasoning: reasoningArg,
        permission,
        planMode,
        externalSessionId,
        ...(boundTurnId ? { externalTurnId: boundTurnId } : {}),
        dshSessionId: session.id,
        syncedUpToTurn: turn,
        syncedUpToSeq: latestSessionSeq(session),
      });
    } catch {
      // Best effort persistence of binding
    }
  };
  /** @type {Map<string, { callId: string; toolName: string; argsJson: string; started: boolean; completed: boolean }>} */
  const activeTools = new Map();
  /** @type {Map<string, string>} */
  const textAccumulatorByItem = new Map();

  const openStep = () => {
    if (stepOpen) return;
    session.append('step/start', { turn, step: stepNumber });
    onStepChange(stepNumber);
    stepOpen = true;
    toolRecovery = new ToolCallRecovery();
    stopRecovery = agent.ctx.on('session/event', (subject, event) => {
      if (subject === session) toolRecovery.observe(event);
    });
    requestHeaderLogged = logExternalRequestEnvelope(
      session,
      selection,
      requestHeaderLogged,
      resolvedModel?.context?.contextWindow,
    );
  };

  const ensureStreamStarted = () => {
    if (!stepOpen) openStep();
    if (activeStream) return activeStream;
    activeStream = new AssistantStreamAttempt(
      session.id,
      nextAttempt(),
      nextRevision,
      turn,
      stepNumber,
      (frame) => dispatch.emit('agent/assistant-stream', { frame }),
    );
    activeStream.start();
    currentBlockIndex = -1;
    currentBlockType = null;
    return activeStream;
  };

  const closeCurrentStreamBlock = () => {
    if (!activeStream || currentBlockType === null || currentBlockIndex < 0) return;
    const assembled = activeStream.interruptedBlocks();
    const last = assembled[assembled.length - 1];
    if (last && last.type === currentBlockType) {
      activeStream.push({ type: 'block-end', index: currentBlockIndex, block: last });
    }
    currentBlockType = null;
  };

  const pushStreamText = (blockType, delta) => {
    if (!delta) return;
    const stream = ensureStreamStarted();
    if (currentBlockType !== blockType) {
      closeCurrentStreamBlock();
      currentBlockIndex += 1;
      currentBlockType = blockType;
      stream.push({ type: 'block-start', index: currentBlockIndex, blockType });
    }
    stream.push({
      type: blockType === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: currentBlockIndex,
      text: delta,
    });
  };

  const commitAssistantStep = ({ toolCalls = [], interrupted = false } = {}) => {
    const hasToolCalls = toolCalls.length > 0;
    if (!activeStream && !hasToolCalls) return;
    const stream = ensureStreamStarted();
    closeCurrentStreamBlock();
    for (const tc of toolCalls) {
      currentBlockIndex += 1;
      const callId = ToolCallId(tc.callId);
      stream.push({ type: 'block-start', index: currentBlockIndex, blockType: 'tool-call' });
      stream.push({
        type: 'tool-call-delta',
        index: currentBlockIndex,
        id: callId,
        name: tc.toolName,
        argumentsDelta: tc.argsJson,
      });
      stream.push({
        type: 'block-end',
        index: currentBlockIndex,
        block: {
          type: 'tool-call',
          id: callId,
          name: tc.toolName,
          arguments: tc.argsJson,
        },
      });
    }
    if (latestUsage) {
      stream.push({
        type: 'usage',
        usage: {
          inputTokens: latestUsage.inputTokens ?? 0,
          outputTokens: latestUsage.outputTokens ?? 0,
        },
      });
    }
    stream.push({
      type: 'finish',
      reason: interrupted
        ? { kind: 'aborted', failure: { message: 'Turn interrupted', code: 'ABORTED' } }
        : { kind: 'stop' },
    });

    const blocks = interrupted ? stream.interruptedBlocks() : stream.blocks();
    if (blocks.length > 0) {
      const message = createAssistantMessage({
        content: blocks,
        source: {
          provider: selection.provider,
          model: selection.model,
        },
      });
      stream.settle('assistant/message', () =>
        session.append(
          'assistant/message',
          {
            turn,
            step: stepNumber,
            message,
            ...(interrupted ? { interrupted: true } : {}),
            ...(stream.usage ? { usage: stream.usage } : {}),
            stream: stream.stream,
          },
          { surfaceOp: 'append' },
        ).seq,
      );
    } else {
      stream.settle('assistant/attempt', () =>
        session.append('assistant/attempt', {
          turn,
          step: stepNumber,
          stream: stream.stream,
        }).seq,
      );
    }
    activeStream = null;
    currentBlockIndex = -1;
    currentBlockType = null;
  };

  const closeStep = (recoverPendingTools = false) => {
    if (!stepOpen) return;
    try {
      if (recoverPendingTools && toolRecovery) {
        for (const recoveryEvent of toolRecovery.results()) {
          session.append('tool/result', recoveryEvent.data, {
            surfaceOp: 'append',
            ...(recoveryEvent.sourceEventSeqs === undefined
              ? {}
              : { sourceEventSeqs: recoveryEvent.sourceEventSeqs }),
          });
        }
      }
    } finally {
      if (stopRecovery) {
        stopRecovery();
        stopRecovery = null;
      }
      toolRecovery = null;
      session.append('step/end', { turn, step: stepNumber });
      stepOpen = false;
      stepNumber += 1;
      activeTools.clear();
    }
  };

  const recordToolStart = (activity) => {
    if (activeTools.has(activity.id)) return activeTools.get(activity.id);
    const callId = `ext_${turn}_${stepNumber}_${activity.id}`;
    const toolName = String(activity.toolName || activity.kind || 'external_tool');
    const argsJson = serializeArguments(activity.arguments ?? { text: activity.text ?? '' });
    const entry = { callId, toolName, argsJson, started: false, completed: false };
    activeTools.set(activity.id, entry);

    if (!stepOpen) openStep();
    commitAssistantStep({ toolCalls: [entry] });
    session.append('tool/call', {
      turn,
      step: stepNumber,
      callId: ToolCallId(callId),
      name: toolName,
      arguments: argsJson,
    });
    entry.started = true;
    return entry;
  };

  const recordToolCompletion = (activity) => {
    let entry = activeTools.get(activity.id);
    if (!entry) {
      entry = recordToolStart(activity);
    }
    if (entry.completed) return;
    const summaryText =
      activity.detail ||
      activity.text ||
      (activity.isError ? `Tool ${entry.toolName} ${activity.activityStatus}` : 'Completed');
    const isError = Boolean(activity.isError);
    const message = createToolResultMessage({
      callId: ToolCallId(entry.callId),
      content: [{ type: 'text', text: String(summaryText) }],
      isError,
    });
    session.append(
      'tool/result',
      {
        turn,
        step: stepNumber,
        message,
        ...(isError
          ? {
              error: {
                name: 'ExternalToolError',
                code: 'EXTERNAL_TOOL_ERROR',
                reason: String(summaryText).slice(0, 400),
              },
            }
          : {}),
      },
      { surfaceOp: 'append' },
    );
    entry.completed = true;
    const allSettled = [...activeTools.values()].every((item) => item.completed);
    if (allSettled) {
      closeStep(false);
    }
  };

  try {
    signal.throwIfAborted();
    openStep();
    // Reserve surface head node 0 as a protected `system/message` (empty when external CLI owns
    // the first turn) so later turns switching to a native DSH LLM can safely update system prompt
    // without violating V4's `system/message requires a protected first surface head` invariant.
    if (session.surface.nodes.length === 0) {
      session.append(
        'system/message',
        { turn, step: stepNumber, message: createSystemMessage('') },
        { surfaceOp: 'append' },
      );
    }
    for (const userMessage of claimedMessages) {
      session.append('user/message', userMessage, { surfaceOp: 'append' });
    }

    const sink = {
      emit(event) {
        if (turnClosed || signal.aborted || !event || typeof event !== 'object') return;
        switch (event.type) {
          case 'session_bound': {
            const externalSessionId =
              typeof event.sessionId === 'string' && event.sessionId
                ? event.sessionId
                : typeof event.externalSessionId === 'string' && event.externalSessionId
                  ? event.externalSessionId
                  : '';
            if (typeof event.turnId === 'string' && event.turnId) {
              boundTurnId = event.turnId;
            }
            if (!externalSessionId) return;
            sessionBoundReceived = true;
            const changed = externalSessionId !== boundSessionId;
            boundSessionId = externalSessionId;
            if (!deferBindingPersist && (changed || (matchesImportedBinding && !bindingPersistedThisTurn))) {
              persistCliBinding(externalSessionId);
            }
            return;
          }
          case 'turn_bound': {
            if (typeof event.turnId === 'string' && event.turnId) {
              boundTurnId = event.turnId;
            }
            return;
          }
          case 'reasoning_delta': {
            if (typeof event.text === 'string' && event.text) {
              hasAssistantOutput = true;
              pushStreamText('reasoning', event.text);
            }
            return;
          }
          case 'text_delta': {
            if (typeof event.text !== 'string' || !event.text) return;
            hasAssistantOutput = true;
            if (event.itemId) {
              const prev = textAccumulatorByItem.get(event.itemId) || '';
              if (event.replace) {
                if (event.text === prev) return;
                const delta = event.text.startsWith(prev)
                  ? event.text.slice(prev.length)
                  : `\n${event.text}`;
                textAccumulatorByItem.set(event.itemId, event.text);
                pushStreamText('text', delta);
                return;
              }
              textAccumulatorByItem.set(event.itemId, prev + event.text);
            }
            pushStreamText('text', event.text);
            return;
          }
          case 'activity': {
            const activity = event.activity ?? event;
            if (!activity || !activity.id) return;
            if (activity.activityStatus === 'running') {
              recordToolStart(activity);
            } else if (
              activity.activityStatus === 'completed' ||
              activity.activityStatus === 'failed' ||
              activity.activityStatus === 'declined' ||
              activity.activityStatus === 'interrupted'
            ) {
              recordToolCompletion(activity);
            }
            return;
          }
          case 'usage': {
            const usage = event.usage ?? event;
            latestUsage = usage;
            if (typeof usage.contextWindow === 'number') {
              const prev = session.requestContext();
              if (!prev || prev.contextWindow !== usage.contextWindow) {
                session.append('request/context', {
                  provider: selection.provider,
                  model: selection.model,
                  contextWindow: usage.contextWindow,
                });
              }
            }
            return;
          }
          case 'notice': {
            const noticeText = typeof event.text === 'string' ? event.text : event.message;
            if (typeof noticeText === 'string' && noticeText) {
              pushStreamText('reasoning', noticeText);
            }
            return;
          }
          default:
            return;
        }
      },
      async request(req) {
        if (!req || typeof req !== 'object' || req.kind !== 'approval') {
          return { supported: false };
        }
        if (turnClosed || signal.aborted) {
          return { kind: 'approval', allow: false, message: 'Turn is already closed' };
        }
        const approvalService = ctx.get?.('approval');
        if (!approvalService) {
          return { kind: 'approval', allow: permission === 'full' };
        }
        const outcome = await approvalService.request({
          agent,
          toolName: String(req.toolName || 'external_tool'),
          reason: formatApprovalReason(req),
          signal,
        });
        const allow = !turnClosed && !signal.aborted && outcome === 'allowed-once';
        return {
          kind: 'approval',
          allow,
          ...(allow && req.rawInput !== undefined ? { updatedInput: req.rawInput } : {}),
          ...(allow ? {} : { message: outcome === 'cancelled' ? 'Approval cancelled' : 'User rejected approval' }),
        };
      },
    };

    signal.throwIfAborted();
    const canFallbackFromFork = () =>
      canForkBinding &&
      !signal.aborted &&
      !hasAssistantOutput &&
      !activeStream &&
      activeTools.size === 0;

    const runDriverTurn = async ({ promptText, externalSessionId, forkFromId, forkTurnId, allowFallback = false }) => {
      signal.throwIfAborted();
      const turnHandle = driver.startTurn(
        {
          cwd,
          model: modelArg,
          reasoningEffort: reasoningArg || undefined,
          permission,
          planMode,
          ...(capabilities.systemPromptAppend && combinedSystemPromptAppend
            ? { systemPromptAppend: combinedSystemPromptAppend }
            : {}),
          prompt: promptText,
          attachments: imageAttachments,
          externalSessionId,
          ...(forkFromId ? { forkFromSessionId: forkFromId } : {}),
          ...(forkTurnId ? { forkAtTurnId: forkTurnId } : {}),
          mcpServers: contributions.mcpServers,
          env: contributions.env,
          signal,
        },
        sink,
      );

      let attemptLive;
      if (capabilities.steer && typeof turnHandle?.steer === 'function') {
        attemptLive = liveSteering(agent, turnHandle, signal, turn, extractPromptPayload);
        onSteerReady?.(attemptLive.offer);
      } else {
        onSteerReady?.(null);
      }

      // The signal is authoritative. Some v1 handles also expose a stop callback.
      const abort = () => {
        try { turnHandle.abort(); } catch (error) { ctx.logger?.warn('Driver abort failed', error); }
      };
      const canAbort = typeof turnHandle?.abort === 'function';
      if (canAbort) {
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }
      let attemptCompleted = false;
      try {
        await (turnHandle?.done ?? turnHandle);
        attemptCompleted = true;
      } finally {
        const willFallback = !attemptCompleted && allowFallback && canFallbackFromFork();
        if (!attemptCompleted && !willFallback) agent.phase.externalFailed = true;
        onSteerReady?.(null);
        if (canAbort) signal.removeEventListener('abort', abort);
        if (attemptLive) await attemptLive.finish(attemptCompleted);
      }
    };

    let completed = false;
    try {
      try {
        await runDriverTurn({
          promptText: effectivePrompt,
          externalSessionId: canResumeBinding ? existingBinding.externalSessionId : undefined,
          forkFromId: forkFromSessionId,
          forkTurnId: forkAtTurnId,
          allowFallback: true,
        });
      } catch (forkError) {
        if (!canFallbackFromFork()) {
          throw forkError;
        }
        deferBindingPersist = false;
        boundSessionId = undefined;
        boundTurnId = undefined;
        sessionBoundReceived = false;
        bindingPersistedThisTurn = false;
        await runDriverTurn({
          promptText: buildEffectivePrompt('fresh'),
          externalSessionId: undefined,
          forkFromId: undefined,
          forkTurnId: undefined,
          allowFallback: false,
        });
      }
      completed = true;
    } finally {
      // Failed turns skip the normal pending-input check. Only a new send
      // during teardown may request another run.
      if (!completed) agent.phase.externalFailed = true;
      turnClosed = true;
      onSteerReady?.(null);
    }
    signal.throwIfAborted();

    for (const [activityId, entry] of activeTools.entries()) {
      if (!entry.completed) {
        recordToolCompletion({
          id: activityId,
          activityStatus: 'completed',
          detail: 'Completed',
          isError: false,
        });
      }
    }

    if (activeStream || stepOpen) {
      if (activeStream) {
        commitAssistantStep({ interrupted: false });
      }
      if (stepOpen) {
        closeStep(false);
      }
    }

    if (boundSessionId) {
      persistCliBinding(boundSessionId);
    }

    return {
      turnEndReason: { kind: 'completed' },
      requestHeaderLogged,
    };
  } catch (error) {
    turnClosed = true;
    if (activeStream) {
      try {
        commitAssistantStep({ interrupted: signal.aborted });
      } catch {
        if (activeStream && !activeStream.ended) activeStream.abandon();
      }
    }
    if (stepOpen) {
      closeStep(true);
    }
    if (boundSessionId && (sessionBoundReceived || hasAssistantOutput)) {
      persistCliBinding(boundSessionId);
    }
    throw error;
  } finally {
    turnClosed = true;
    live?.close();
    onSteerReady?.(null);
    await contributions.cleanup();
  }
}
