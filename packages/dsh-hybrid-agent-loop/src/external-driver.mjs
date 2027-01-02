import { compactionProgress } from './compaction-progress.mjs';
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
import {
  ToolCallRecovery,
  appendPluginRecord,
  canonicalHeader,
  headerEquals,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session';
import { AssistantStreamAttempt } from './assistant-stream.mjs';
import { HISTORY_TOOL_NAME, buildBudgetedHandoff } from './handoff-budget.mjs';
import { normalizeCapabilities } from './registry.mjs';
import {
  filterTurnInputItems,
  assembleTurnInputItems,
  mapMessagesToTurnItems,
  renderDefaultTurnPrompt,
} from './turn-input.mjs';

export {
  KNOWN_CONTEXT_FORMS,
  assembleTurnInputItems,
  extractContextMetadata,
  formatContextItemText,
  mapMessagesToTurnItems,
  renderDefaultTurnPrompt,
} from './turn-input.mjs';

import { CLI_BINDING_RECORD_TYPE, readCliBinding, saveBackgroundTaskRecord } from './binding-store.mjs';
import { readLatestTaskRecord } from './background-events.mjs';
import { validateBackgroundTaskEvent } from './driver-v1.mjs';
export { CLI_BINDING_RECORD_TYPE, readCliBinding };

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
    throw new Error(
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
 * Extract normalized `TurnInputItem[]`, backward-compatible default prompt text,
 * and flattened local image attachments from a batch of UserMessages.
 * Supports both real DSH `ctx.attachments` durable references (`imageHostPath` / `fileHostPath`)
 * and legacy `attachment.savedPath` fixtures.
 * @param {readonly any[]} messages
 * @param {any} [ctx]
 * @param {{ allowImages?: boolean; modelName?: string }} [options]
 * @returns {{
 *   text: string;
 *   imagePaths: string[];
 *   imageAttachments: Array<{ path: string; mediaType?: string; name?: string }>;
 *   items: readonly any[];
 * }}
 */
export function extractPromptPayload(messages, ctx, options = {}) {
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

  const items = mapMessagesToTurnItems(messages, {
    resolveFilePath: (attachment) => resolveHostPath(attachment, 'fileHostPath'),
    resolveImagePath: (attachment) => resolveHostPath(attachment, 'imageHostPath'),
    createInputError: (reason) => new Error(reason),
    allowImages: options.allowImages ?? true,
    modelName: options.modelName ?? '',
  });
  const { prompt: text, attachments: imageAttachments } = renderDefaultTurnPrompt(items);
  if (!text && imageAttachments.length === 0) {
    throw new Error('External input contains no deliverable text or images');
  }
  const imagePaths = imageAttachments.map((item) => item.path);
  return { text, imagePaths, imageAttachments, items };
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
  const registered = externalAgents.captureDriverRegistration(driver);

  const { text: userPrompt, imageAttachments, items: messageItems } = extractPromptPayload(claimedMessages, ctx);
  const { permission, cwd } = resolveCliExecutionPolicy(ctx, session);
  const planMode = resolvePlanModeActive(ctx, agent, session);
  const agentPresetId = resolveAgentPresetId(ctx, agent, session);
  const capabilities = normalizeCapabilities(driver.capabilities);
  const supportedPermissions = capabilities.permissions;
  if (!supportedPermissions.includes(permission)) {
    throw new Error(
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
  const filterOptions = {
    skipSkillCatalog: Boolean(capabilities.skills && contributions.skills?.length) ||
      combinedSystemPromptAppend.includes('Available DSH skills') ||
      contributions.promptPrefixes.some(prefix => prefix.includes('Available DSH skills')),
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
    const handoffMode = mode === 'fresh' ? 'fresh' : mode === 'fork' ? 'fork' : 'incremental';
    const items = filterTurnInputItems(assembleTurnInputItems({
      combinedSystemPromptAppend,
      supportsSystemPromptAppend: Boolean(capabilities.systemPromptAppend),
      promptPrefixes: contributions.promptPrefixes,
      handoffMode,
      priorHandoff,
      messageItems,
    }), filterOptions);
    const { prompt, attachments } = renderDefaultTurnPrompt(items);
    return { prompt, attachments, items };
  };
  const initialMode = canResumeBinding ? 'resume' : canForkBinding ? 'fork' : 'fresh';
  const effectiveTurnInput = buildEffectivePrompt(initialMode);
  const forkFromSessionId = canForkBinding ? existingBinding.externalSessionId : undefined;
  const forkAtTurnId = canNativeForkAtTurn
    ? existingBinding.externalTurnId
    : undefined;

  let stepNumber = 1;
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
  const startedTasks = new Map();
  const recordBackgroundTask = (eventType, task, externalId) => {
    if (!registered()) return;
    const taskId = typeof task?.taskId === 'string' ? task.taskId.trim() : '';
    if (!taskId) return;
    const prev = readLatestTaskRecord(session, engine, taskId, externalId);
    if (prev && prev.status !== 'running') return;
    const status =
      eventType === 'task_notification'
        ? (typeof task.status === 'string' ? task.status : 'completed')
        : (typeof task.status === 'string' ? task.status : (prev?.status ?? 'running'));
    const awaited =
      typeof task.awaited === 'boolean' ? task.awaited : (prev?.awaited ?? false);
    const kind =
      typeof task.kind === 'string' && task.kind ? task.kind : (prev?.kind ?? 'other');
    const description =
      typeof task.description === 'string' ? task.description : (prev?.description ?? '');
    const detail =
      typeof task.detail === 'string' ? task.detail.slice(0, 400) : prev?.detail;
    const summary =
      typeof task.summary === 'string' ? task.summary.slice(0, 400) : prev?.summary;
    const record = {
      engine,
      turn,
      taskId,
      kind,
      description,
      status,
      awaited,
      ...(detail ? { detail } : {}),
      ...(summary ? { summary } : {}),
    };
    if (externalId) record.externalSessionId = externalId;
    const key = JSON.stringify([externalId, taskId]);
    if (eventType === 'task_started' && !prev) startedTasks.set(key, record);
    if (eventType === 'task_notification') startedTasks.delete(key);
    saveBackgroundTaskRecord(session, record);
    if (!registered()) return;
    externalAgents.mirrorBackgroundTask({
      sessionId: session.id,
      engine,
      eventType,
      task: record,
      suppressHostDelivery: true,
      onCancel: externalId && driver?.cancelBackgroundTask
        ? reason => driver.cancelBackgroundTask(externalId, taskId, reason) : undefined,
    });
  };
  const pendingTasks = [];
  const flushTasks = () => {
    for (const event of pendingTasks.splice(0)) recordBackgroundTask(event.type, event.task ?? event, boundSessionId);
  };
  const loseTasks = () => {
    flushTasks();
    for (const task of startedTasks.values()) {
      recordBackgroundTask('task_notification', { ...task, status: 'lost',
        summary: 'Foreground turn ended without confirming task termination' }, task.externalSessionId);
    }
  };
  const persistCliBinding = (externalSessionId) => {
    if (!externalSessionId || !registered()) return;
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
/**
 * Normalize external plan/todo entries into DSH's `TodoItem[]` shape.
 * @param {unknown} entries
 */
function normalizeTodos(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const rawContent = entry.content ?? entry.step ?? entry.title ?? entry.text;
    if (typeof rawContent !== 'string' || !rawContent.trim()) continue;
    const rawStatus = String(entry.status ?? 'pending').toLowerCase().replace(/-/g, '_');
    const status =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'inprogress' || rawStatus === 'running'
          ? 'in_progress'
          : 'pending';
    out.push({ content: rawContent.trim(), status });
  }
  return out;
}

function externalToolErrorCode(status) {
  if (status === 'declined') return 'EXTERNAL_TOOL_DECLINED';
  if (status === 'interrupted') return 'EXTERNAL_TOOL_INTERRUPTED';
  return 'EXTERNAL_TOOL_FAILED';
}

function sanitizeMeta(value) {
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

  /** @type {Map<string, { callId: string; toolName: string; argsJson: string; started: boolean; completed: boolean }>} */
  const progress = compactionProgress(update => {
    try { appendPluginRecord(session, 'plugin:dsh-external-agents/compaction', { turn, ...update }); }
    catch { ctx.logger.warn('Could not display external compaction status'); }
  });
  const activeTools = new Map();
  /** @type {Set<string>} */
  const settledTools = new Set();
  /** @type {Map<string, string>} */
  const textAccumulatorByItem = new Map();
  let lastTodosJson = null;
  if (typeof session.snapshotEvents === 'function') {
    const priorEvents = session.snapshotEvents();
    for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
      if (priorEvents[i]?.type === 'todo/write' && Array.isArray(priorEvents[i]?.data?.todos)) {
        lastTodosJson = JSON.stringify(priorEvents[i].data.todos);
        break;
      }
    }
  }
  let activeRetry = null;
  let openToolCount = 0;
  let currentStepHasCommentary = false;
  let stopReason;

  const markRetryStarted = () => {
    if (!activeRetry || activeRetry.started) return;
    session.append('llm/retry-started', {
      retryId: activeRetry.retryId,
      turn,
      step: activeRetry.step,
      retry: activeRetry.retry,
    });
    activeRetry.started = true;
  };

  const openStep = () => {
    if (stepOpen) return;
    session.append('step/start', { turn, step: stepNumber });
    onStepChange(stepNumber);
    stepOpen = true;
    activeRetry = null;
    openToolCount = 0;
    currentStepHasCommentary = false;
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
    markRetryStarted();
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

  const pushStreamText = (blockType, delta, phase) => {
    if (!delta) return;
    if (
      openToolCount === 0 &&
      blockType === 'text' &&
      phase === 'final' &&
      currentStepHasCommentary &&
      activeStream
    ) {
      commitAssistantStep();
      closeStep(false);
    }
    const stream = ensureStreamStarted();
    if (blockType === 'text' && phase === 'commentary') {
      currentStepHasCommentary = true;
    }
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

  const commitAssistantStep = ({ toolCalls = [], interrupted = false, includeUsage = false, finishReason } = {}) => {
    const hasToolCalls = toolCalls.length > 0;
    const usage = includeUsage ? latestUsage : undefined;
    if (!activeStream && !hasToolCalls && !usage) return;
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
    if (usage) {
      stream.push({
        type: 'usage',
        usage: {
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
          ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
          ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
          ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        },
      });
    }
    stream.push({
      type: 'finish',
      reason: interrupted
        ? { kind: 'aborted', failure: { message: 'Turn interrupted', code: 'ABORTED' } }
        : finishReason === 'max-tokens'
          ? { kind: 'max-tokens' }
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
    currentStepHasCommentary = false;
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
      activeRetry = null;
      openToolCount = 0;
      currentStepHasCommentary = false;
      session.append('step/end', { turn, step: stepNumber });
      stepOpen = false;
      stepNumber += 1;
      activeTools.clear();
    }
  };

  const recordToolStart = (activity) => {
    if (activeTools.has(activity.id)) return activeTools.get(activity.id);
    if (activeStream && openToolCount === 0) {
      commitAssistantStep();
      closeStep(false);
    }
    if (!stepOpen) openStep();
    markRetryStarted();
    const callId = `ext_${turn}_${stepNumber}_${activity.id}`;
    const toolName = String(activity.toolName || activity.kind || 'external_tool');
    const argsJson = serializeArguments(activity.arguments ?? { text: activity.text ?? '' });
    const entry = { callId, toolName, argsJson, started: false, completed: false };
    activeTools.set(activity.id, entry);

    commitAssistantStep({ toolCalls: [entry] });
    openToolCount += 1;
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
    if (settledTools.has(activity.id)) return;
    let entry = activeTools.get(activity.id);
    if (!entry) {
      entry = recordToolStart(activity);
    }
    if (entry.completed) return;
    commitAssistantStep();
    if (openToolCount > 0) openToolCount -= 1;
    const isError = activity.activityStatus !== 'completed' || activity.isError === true;
    const summaryText =
      activity.detail ||
      activity.text ||
      (isError ? `Tool ${entry.toolName} ${activity.activityStatus === 'completed' ? 'failed' : activity.activityStatus}` : 'Completed');
    const message = createToolResultMessage({
      callId: ToolCallId(entry.callId),
      content: [{ type: 'text', text: String(summaryText) }],
      isError,
    });
    const meta = sanitizeMeta(activity.meta);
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
                code: externalToolErrorCode(activity.activityStatus),
                reason: String(summaryText).slice(0, 400),
              },
            }
          : {}),
        ...(meta !== undefined ? { meta } : {}),
      },
      { surfaceOp: 'append' },
    );
    entry.completed = true;
    settledTools.add(activity.id);
    const allSettled = [...activeTools.values()].every((item) => item.completed);
    if (allSettled) {
      closeStep(false);
    }
  };

  const recordTodos = (entries) => {
    const todos = normalizeTodos(entries);
    if (todos.length === 0 && lastTodosJson === null) return;
    const json = JSON.stringify(todos);
    if (json === lastTodosJson) return;
    lastTodosJson = json;
    if (!stepOpen) openStep();
    session.append('todo/write', { todos });
  };

  const recordRetry = (info) => {
    if (!info || typeof info !== 'object') return;
    if (!stepOpen) openStep();
    const nextAttempt = activeRetry && activeRetry.step === stepNumber ? activeRetry.retry + 1 : 1;
    const retryId = activeRetry && activeRetry.step === stepNumber
      ? activeRetry.retryId
      : `ext_retry_${turn}_${stepNumber}`;
    const maxRetries = Number.isSafeInteger(info.maxRetries) && info.maxRetries >= nextAttempt
      ? info.maxRetries
      : Math.max(nextAttempt, 3);
    const delayMs = Number.isSafeInteger(info.delayMs) && info.delayMs >= 0
      ? Math.min(info.delayMs, 2_147_483_647)
      : 0;
    const message = String(info.message || info.error || 'External provider retry');
    const code = typeof info.code === 'string' && info.code ? info.code : 'EXTERNAL_RETRY';
    const failure = {
      message,
      code,
      ...(Number.isSafeInteger(info.status) && info.status >= 100 && info.status <= 599 ? { status: info.status } : {}),
    };
    session.append('llm/retry', {
      retryId,
      turn,
      step: stepNumber,
      provider: selection.provider,
      mode: 'normal',
      policyKey: 'external',
      retry: nextAttempt,
      maxRetries,
      delayMs,
      failure,
    });
    activeRetry = { retryId, step: stepNumber, retry: nextAttempt, started: false };
  };

  try {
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
        if (turnClosed || !event || typeof event !== 'object') return;
        switch (event.type) {
          case 'task_started':
          case 'task_updated':
          case 'task_notification': {
            if (!registered()) return;
            try { validateBackgroundTaskEvent(event); }
            catch (error) { ctx.logger?.warn?.('Ignoring invalid background event', error); return; }
            pendingTasks.push(event);
            if (sessionBoundReceived) flushTasks();
            return;
          }
          case 'session_bound': {
            if (!registered()) return;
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
            if (capabilities.backgroundEvents) {
              externalAgents.subscribeBackgroundEvents(session.id, driver, externalSessionId);
            }
            flushTasks();
            return;
          }
          case 'turn_bound': {
            if (typeof event.turnId === 'string' && event.turnId) {
              boundTurnId = event.turnId;
            }
            return;
          }
          case 'reasoning_delta': {
            if (typeof event.text !== 'string' || !event.text) return;
            hasAssistantOutput = true;
            if (event.itemId) {
              const key = `reasoning:${event.itemId}`;
              const prev = textAccumulatorByItem.get(key) || '';
              if (event.replace) {
                if (event.text === prev) return;
                const delta = event.text.startsWith(prev) ? event.text.slice(prev.length) : event.text;
                textAccumulatorByItem.set(key, event.text);
                pushStreamText('reasoning', delta);
                return;
              }
              textAccumulatorByItem.set(key, prev + event.text);
            }
            pushStreamText('reasoning', event.text);
            return;
          }
          case 'text_delta': {
            if (typeof event.text !== 'string' || !event.text) return;
            hasAssistantOutput = true;
            if (event.itemId) {
              const key = `text:${event.itemId}`;
              const prev = textAccumulatorByItem.get(key) || '';
              if (event.replace) {
                if (event.text === prev) return;
                const delta = event.text.startsWith(prev)
                  ? event.text.slice(prev.length)
                  : `\n${event.text}`;
                textAccumulatorByItem.set(key, event.text);
                pushStreamText('text', delta, event.phase);
                return;
              }
              textAccumulatorByItem.set(key, prev + event.text);
            }
            pushStreamText('text', event.text, event.phase);
            return;
          }
          case 'activity': {
            const activity = event.activity ?? event;
            if (!activity || !activity.id) return;
            if (activity.kind === 'compaction') return progress.update(activity);
            const planEntries =
              Array.isArray(activity.todos) ? activity.todos
                : activity.kind === 'plan'
                  ? (activity.arguments?.todos ?? activity.arguments?.plan ?? activity.arguments?.entries)
                  : undefined;
            if (Array.isArray(planEntries)) {
              recordTodos(planEntries);
              if (activity.activityStatus === 'reported' && (planEntries.length > 0 || activity.kind === 'plan')) return;
            }
            if (activity.kind === 'compaction') return;
            if (activity.activityStatus === 'reported') {
              if (activeTools.has(activity.id)) return;
              const detail = activity.detail || activity.text;
              if (detail) pushStreamText('reasoning', `\n${detail}\n`);
              return;
            }
            if (settledTools.has(activity.id)) return;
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
          case 'retry': {
            recordRetry(event.retry ?? event);
            return;
          }
          case 'finish': {
            if (event.reason === 'max-tokens' || event.reason === 'max_tokens') {
              stopReason = 'max-tokens';
            }
            return;
          }
          case 'usage': {
            const usage = event.usage ?? event;
            const counters = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
            const nextUsage = {};
            for (const key of counters) {
              if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) nextUsage[key] = usage[key];
            }
            if (Object.keys(nextUsage).length > 0) latestUsage = nextUsage;
            if (typeof usage.contextWindow === 'number' && usage.contextWindow > 0) {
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
            if (event.kind === 'retry' && event.retry) {
              recordRetry(event.retry);
              return;
            }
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
        if (turnClosed) {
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
        const allow = outcome === 'allowed-once';
        return {
          kind: 'approval',
          allow,
          ...(allow && req.rawInput !== undefined ? { updatedInput: req.rawInput } : {}),
          ...(allow ? {} : { message: outcome === 'cancelled' ? 'Approval cancelled' : 'User rejected approval' }),
        };
      },
    };

    const runDriverTurn = async ({
      promptText,
      attachments = imageAttachments,
      items,
      externalSessionId,
      forkFromId,
      forkTurnId,
    }) => {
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
          attachments,
          ...(Array.isArray(items) ? { items } : {}),
          externalSessionId,
          ...(forkFromId ? { forkFromSessionId: forkFromId } : {}),
          ...(forkTurnId ? { forkAtTurnId: forkTurnId } : {}),
          mcpServers: contributions.mcpServers,
          skills: contributions.skills,
          env: contributions.env,
          signal,
        },
        sink,
      );

      const steering = turnHandle?.steer && onSteerReady?.(turnHandle, {
        safeNoticeSteer: capabilities.safeNoticeSteer, filterOptions,
      });
      let completed = false;
      try {
        await (turnHandle?.done ?? turnHandle);
        completed = true;
      } finally {
        await steering?.finish(completed);
        onSteerReady?.(null);
      }
    };

    try {
      await runDriverTurn({
        promptText: effectiveTurnInput.prompt,
        attachments: effectiveTurnInput.attachments,
        items: effectiveTurnInput.items,
        externalSessionId: canResumeBinding ? existingBinding.externalSessionId : undefined,
        forkFromId: forkFromSessionId,
        forkTurnId: forkAtTurnId,
      });
    } catch (forkError) {
      const canFallbackFromFork =
        canForkBinding &&
        !signal.aborted &&
        !hasAssistantOutput &&
        !activeStream &&
        activeTools.size === 0;
      if (!canFallbackFromFork) {
        throw forkError;
      }
      loseTasks();
      deferBindingPersist = false;
      boundSessionId = undefined;
      boundTurnId = undefined;
      sessionBoundReceived = false;
      bindingPersistedThisTurn = false;
      const freshTurnInput = buildEffectivePrompt('fresh');
      await runDriverTurn({
        promptText: freshTurnInput.prompt,
        attachments: freshTurnInput.attachments,
        items: freshTurnInput.items,
        externalSessionId: undefined,
        forkFromId: undefined,
        forkTurnId: undefined,
      });
    }
    if (signal.aborted) loseTasks();
    else flushTasks();
    turnClosed = true;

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

    if (activeStream || latestUsage || stepOpen) {
      if (activeStream || latestUsage) {
        commitAssistantStep({ interrupted: false, includeUsage: true, finishReason: stopReason });
      }
      if (stepOpen) {
        closeStep(false);
      }
    }

    if (boundSessionId) {
      persistCliBinding(boundSessionId);
    }

    return {
      turnEndReason: stopReason === 'max-tokens' ? { kind: 'max-tokens' } : { kind: 'completed' },
      requestHeaderLogged,
    };
  } catch (error) {
    turnClosed = true;
    loseTasks();
    if (activeStream || latestUsage) {
      try {
        commitAssistantStep({ interrupted: signal.aborted, includeUsage: true });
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
    progress.close(signal);
    onSteerReady?.(null);
    await contributions.cleanup();
  }
}
