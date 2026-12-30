import {
  isSafeForTipOnlyNativeFork, latestSessionSeq, readCliBinding, resolveBindingWatermarkSeq, saveCliBinding,
} from './binding-store.mjs';
import { planBinding } from './binding.mjs';
import { runInvocation } from './runtime.mjs';
import { sessionProjection } from './session-projection.mjs';
import { HISTORY_TOOL_NAME, buildBudgetedHandoff } from './handoff-budget.mjs';
import { normalizeCapabilities } from './registry.mjs';
import {
  assembleTurnInputItems,
  filterTurnInputItems,
  mapMessagesToTurnItems,
  renderDefaultTurnPrompt,
} from './turn-input.mjs';

export {
  BG_TASK_RECORD_TYPE,
  CLI_BINDING_RECORD_TYPE,
  CURRENT_PROCESS_BOOT_ID,
  collectActiveBackgroundTasks,
  readCliBinding,
} from './binding-store.mjs';
export {
  KNOWN_CONTEXT_FORMS,
  assembleTurnInputItems,
  classifyContextTag,
  extractContextMetadata,
  filterTurnInputItems,
  formatContextItemText,
  mapMessagesToTurnItems,
  renderDefaultTurnPrompt,
} from './turn-input.mjs';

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
 * and flattened local image attachments from a batch of DSH UserMessages.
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
    resolveFilePath: attachment => resolveHostPath(attachment, 'fileHostPath'),
    resolveImagePath: attachment => resolveHostPath(attachment, 'imageHostPath'),
    createInputError: (reason, message) => new CliInputError(reason, message),
    allowImages: options.allowImages ?? true,
    modelName: options.modelName ?? '',
  });
  const { prompt: text, attachments: imageAttachments } = renderDefaultTurnPrompt(items);
  if (!text && imageAttachments.length === 0) {
    throw new CliInputError('External input contains no deliverable text or images');
  }
  const imagePaths = imageAttachments.map(item => item.path);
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
  const registered = externalAgents.captureDriverRegistration?.(driver) ?? (() => externalAgents.getDriverByProvider(selection.provider) === driver);
  const checkOwner = () => {
    externalAgents.checkHostWork?.(session.id, cwd);
    if (!registered() || externalAgents.getDriverByProvider(selection.provider) !== driver ||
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
  const allowImages = Boolean(resolvedModel.inputModalities?.includes('image'));
  const extract = (messages, renderOptions = {}) =>
    extractPromptPayload(messages, ctx, {
      allowImages,
      modelName: selection.model,
      ...renderOptions,
    });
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
  const { text: userPrompt, imageAttachments, items: messageItems } = admit();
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
  let activeFilterOptions = {
    skipPlanMode: true,
    skipBaselineInstructions: true,
    skipSkillCatalog: false,
    skipHostOnlySources: true,
  };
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
    const hasNativeSkills = Boolean(capabilities.skills && Array.isArray(contributions?.skills) && contributions.skills.length > 0);
    const hasHostSkillCatalog =
      (typeof combinedSystemPromptAppend === 'string' && combinedSystemPromptAppend.includes('Available DSH skills')) ||
      (Array.isArray(contributions?.promptPrefixes) && contributions.promptPrefixes.some(p => typeof p === 'string' && p.includes('Available DSH skills')));
    const filterOptions = {
      skipPlanMode: true,
      skipBaselineInstructions: true,
      skipSkillCatalog: hasNativeSkills || hasHostSkillCatalog,
      skipHostOnlySources: true,
    };
    activeFilterOptions = filterOptions;
    const handoffMode = mode === 'fresh' ? 'fresh' : mode === 'fork' ? 'fork' : 'incremental';
    const items = assembleTurnInputItems({
      combinedSystemPromptAppend,
      supportsSystemPromptAppend: Boolean(capabilities.systemPromptAppend),
      promptPrefixes: contributions.promptPrefixes,
      handoffMode,
      priorHandoff,
      messageItems,
      filterOptions,
    });
    const { prompt, attachments } = renderDefaultTurnPrompt(items);
    return { prompt, attachments, items };
  };

  return {
    driver, capabilities, signal, plan, checkOwner, buildEffectivePrompt, policyMatches,
    cwd, modelArg, reasoningArg, permission, planMode, imageAttachments,
    output: sessionProjection({ ...params, expectedDriver: driver, registered }, host, resolvedModel),
    live: host.live, liveEligible,
    livePayload: messages => {
      const extracted = extract(Array.isArray(messages) ? messages : [messages]);
      const items = filterTurnInputItems(extracted.items, activeFilterOptions);
      const { prompt: text, attachments: filteredAttachments } = renderDefaultTurnPrompt(items);
      return {
        text,
        imagePaths: filteredAttachments.map(att => att.path),
        imageAttachments: filteredAttachments,
        items,
      };
    },
    onSteerReady, markFailed: host.markFailed,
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
      if (!registered()) return;
      saveCliBinding(session, turn, {
        engine, provider: selection.provider, model: modelArg || '', reasoning: reasoningArg,
        permission, planMode, ...record,
      });
      if (record?.externalSessionId && capabilities.backgroundEvents && registered()) {
        externalAgents.subscribeBackgroundEvents?.(session.id, driver, record.externalSessionId);
      }
    },
  };
}
