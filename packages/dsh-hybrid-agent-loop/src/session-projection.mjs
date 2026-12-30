import {
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm';
import { ToolCallRecovery } from '@deepseek-ai/dsh-session';
import { appendPluginRecord, canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store';
import { readLatestTaskRecord } from './background-events.mjs';
import { readCliBinding, saveBackgroundTaskRecord } from './binding-store.mjs';

/**
 * Normalize external plan/todo entries into DSH's `TodoItem[]` shape.
 * @param {unknown} entries
 * @returns {Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>}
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

/**
 * Map terminal tool activity status to a granular DSH tool error code.
 * @param {string | undefined} status
 */
function externalToolErrorCode(status) {
  if (status === 'declined') return 'EXTERNAL_TOOL_DECLINED';
  if (status === 'interrupted') return 'EXTERNAL_TOOL_INTERRUPTED';
  return 'EXTERNAL_TOOL_FAILED';
}

/**
 * Keep only plain JSON-serializable metadata for `tool/result.meta`.
 * @param {unknown} value
 */
function sanitizeMeta(value) {
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return undefined;
  }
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
 */
function externalRequestEnvelope(session, selection, requestHeaderLogged, contextWindow) {
  let headerEntry;
  const config = {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  };
  const header = canonicalHeader({ config });
  const baseline = session.requestHeader();
  if (!requestHeaderLogged) {
    headerEntry = ['request/header', {
      header,
      reason: baseline === undefined ? 'initial' : 'resume',
    }];
  } else if (baseline === undefined || !headerEquals(baseline, header)) {
    headerEntry = ['request/header', {
      header,
      reason: 'change',
      startsSeries: true,
    }];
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
    return { headerEntry, contextEntry: ['request/context', requestContext] };
  }
  return { headerEntry };
}

export function sessionProjection(params, host, resolvedModel) {
  const { agent, session, selection, turn, onStepChange, claimedMessages } = params;
  let stepNumber = params.step ?? 1;
  let stepOpen = false;
  let requestHeaderLogged = params.requestHeaderLogged;
  let contextWindow = resolvedModel?.context?.contextWindow;
  let activeStream = null;
  const streamBlocks = [];
  let toolRecovery = null;
  let stopRecovery = null;
  const settledText = new Map();
  let lastTodosJson = null;
  let activeRetry = null;
  let openToolCount = 0;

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

  const openStep = (messages = []) => {
    if (stepOpen) return;
    const { headerEntry, contextEntry } = externalRequestEnvelope(session, selection, requestHeaderLogged, contextWindow);
    const entries = [['step/start', { turn, step: stepNumber }]];
    if (headerEntry) entries.push(headerEntry);
    if (session.surface.nodes.length === 0) {
      entries.push(['system/message', { turn, step: stepNumber, message: createSystemMessage('') }, { surfaceOp: 'append' }]);
    }
    for (const message of messages) entries.push(['user/message', message, { surfaceOp: 'append' }]);
    // The admitting projection cancels any uncommitted inputs at request/context.
    if (contextEntry) entries.push(contextEntry);
    session.append(entries);
    requestHeaderLogged = true;
    onStepChange(stepNumber);
    stepOpen = true;
    activeRetry = null;
    openToolCount = 0;
    toolRecovery = new ToolCallRecovery();
    stopRecovery = agent.ctx.on('session/event', (subject, event) => {
      if (subject === session) toolRecovery.observe(event);
    });
  };

  const ensureStreamStarted = () => {
    if (!stepOpen) openStep();
    markRetryStarted();
    if (activeStream) return activeStream;
    activeStream = host.createStream(stepNumber);
    activeStream.start();
    return activeStream;
  };

  const pushStreamText = (blockType, text, itemId, replace = false, phase) => {
    const settledKey = itemId ? `${blockType}:${itemId}` : undefined;
    const previous = settledKey ? settledText.get(settledKey) ?? '' : '';
    if (replace && previous && text.startsWith(previous)) text = text.slice(previous.length);
    // Separate Codex commentary from final answer into distinct steps when no
    // tool calls are still open in this step, so Chat's turn-process disclosure
    // folds commentary cleanly without violating V4 open-tool step invariants.
    if (
      openToolCount === 0 &&
      blockType === 'text' &&
      phase === 'final' &&
      streamBlocks.some(entry => entry.type === 'text' && entry.phase === 'commentary')
    ) {
      commitAssistantStep();
      closeStep(false);
    }
    let block = itemId
      ? streamBlocks.find(entry => entry.itemId === itemId && entry.type === blockType)
      : streamBlocks.at(-1);
    if (!text && !(replace && block)) return;
    const stream = ensureStreamStarted();
    if (!block || block.type !== blockType || block.itemId !== itemId) {
      block = { index: streamBlocks.length, type: blockType, itemId, phase, text: '' };
      streamBlocks.push(block);
      stream.push({ type: 'block-start', index: block.index, blockType });
    } else if (phase && !block.phase) {
      block.phase = phase;
    }
    let delta = '';
    if (replace) {
      if (text.startsWith(block.text)) {
        delta = text.slice(block.text.length);
      }
      block.text = text;
    } else {
      delta = text;
      block.text += text;
    }
    if (delta) stream.push({
      type: blockType === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: block.index,
      text: delta,
    });
  };

  const commitAssistantStep = ({ toolCalls = [], usage, interrupted = false, failed = false, stopReason } = {}) => {
    if (!activeStream && !toolCalls.length && !usage) return;
    const stream = ensureStreamStarted();
    for (const { index, itemId, type, text } of streamBlocks) {
      stream.push({ type: 'block-end', index, block: { type, text } });
      if (itemId) {
        const key = `${type}:${itemId}`;
        settledText.set(key, (settledText.get(key) ?? '') + text);
      }
    }
    let currentBlockIndex = streamBlocks.length - 1;
    streamBlocks.length = 0;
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
        : failed
          ? { kind: 'error', failure: { message: 'External driver failed', code: 'UNKNOWN' } }
          : stopReason === 'max-tokens'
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
      session.append('step/end', { turn, step: stepNumber });
      stepOpen = false;
      stepNumber += 1;
    }
  };

  const describeTool = activity => {
    const callId = `ext_${turn}_${stepNumber}_${activity.id}`;
    const toolName = String(activity.toolName || activity.kind || 'external_tool');
    const argsJson = serializeArguments(activity.arguments ?? { text: activity.text ?? '' });
    return { callId, toolName, argsJson };
  };

  const recordToolStart = entry => {
    // Preserve prior reasoning/commentary text in its own closed step before
    // opening the tool step (only when no tools are already open in this step)
    // so parallel tool calls never overwrite the assistant-step node in DSH Chat UI
    // and never close a step with unresolved tool calls.
    if (streamBlocks.length > 0 && openToolCount === 0) {
      commitAssistantStep();
      closeStep(false);
    }
    if (!stepOpen) openStep();
    markRetryStarted();
    const { callId, toolName, argsJson } = entry;
    commitAssistantStep({ toolCalls: [entry] });
    openToolCount += 1;
    session.append('tool/call', {
      turn,
      step: stepNumber,
      callId: ToolCallId(callId),
      name: toolName,
      arguments: argsJson,
    });
  };

  const recordToolCompletion = (entry, activity, allSettled) => {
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
    if (allSettled) {
      closeStep(false);
    }
  };

  const recordTodos = entries => {
    const todos = normalizeTodos(entries);
    if (todos.length === 0 && lastTodosJson === null) return;
    const json = JSON.stringify(todos);
    if (json === lastTodosJson) return;
    lastTodosJson = json;
    if (!stepOpen) openStep();
    session.append('todo/write', { todos });
  };

  const recordRetry = info => {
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


  const startedTasks = new Map();
  const recordBackgroundTask = (eventType, task, bindingId) => {
    if (params.registered && !params.registered()) return;
    const taskId = typeof task?.taskId === 'string' ? task.taskId.trim() : '';
    if (!taskId) return;
    const engine = params.expectedDriver?.id || selection.provider;
    const externalId = bindingId === undefined ? readCliBinding(session, engine)?.externalSessionId : bindingId || undefined;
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
    const driver = params.expectedDriver;
    if (externalId) record.externalSessionId = externalId;
    const key = JSON.stringify([externalId, taskId]);
    if (eventType === 'task_started' && !prev) startedTasks.set(key, record);
    if (eventType === 'task_notification') startedTasks.delete(key);
    saveBackgroundTaskRecord(session, record);
    if (params.registered && !params.registered()) return;
    params.ctx?.get?.('externalAgents')?.mirrorBackgroundTask?.({
      sessionId: session.id,
      engine,
      eventType,
      task: record,
      suppressHostDelivery: true,
      onCancel: externalId && driver?.cancelBackgroundTask
        ? reason => driver.cancelBackgroundTask(externalId, taskId, reason) : undefined,
    });
  };

  return {
    admit() { openStep(claimedMessages); },
    compaction(update) {
      appendPluginRecord(session, 'plugin:dsh-external-agents/compaction', { turn, ...update });
    },
    text: pushStreamText,
    describeTool,
    startTool: recordToolStart,
    completeTool: recordToolCompletion,
    todos: recordTodos,
    retry: recordRetry,
    backgroundTask: recordBackgroundTask,
    updateWindow(size) {
      contextWindow = size;
      if (session.requestContext()?.contextWindow !== size) {
        session.append('request/context', { provider: selection.provider, model: selection.model, contextWindow: size });
      }
    },
    finish(usage, stopReason) {
      commitAssistantStep({ usage, stopReason });
      closeStep(false);
      return {
        turnEndReason: stopReason === 'max-tokens' ? { kind: 'max-tokens' } : { kind: 'completed' },
        requestHeaderLogged,
      };
    },
    fail(usage, interrupted) {
      // A cancelled foreground sink cannot accept the driver's final lost event.
      for (const task of startedTasks.values()) {
        recordBackgroundTask('task_notification', { taskId: task.taskId, status: 'lost',
          summary: 'Foreground turn ended; termination unconfirmed' }, task.externalSessionId);
      }
      if (activeStream || usage) {
        try {
          commitAssistantStep({ usage, interrupted, failed: true });
        } catch {
          if (activeStream && !activeStream.ended) activeStream.abandon();
        }
      }
      closeStep(true);
    },
  };
}
