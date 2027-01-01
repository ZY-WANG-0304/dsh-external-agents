import { validateBackgroundTaskEvent } from './driver-v1.mjs';
import { attemptBinding } from './binding.mjs';
import { liveSteering } from './live-steer.mjs';

const DRIVER_CANCEL_GRACE_MS = 15_000;
const HOST_CLEANUP_GRACE_MS = 15_000;

function indicatesExecution(event, mode) {
  if (event.turnId) return true;
  if (event.type === 'notice' && event.phase === 'preparation') return false;
  return mode === 'resume' || event.type !== 'session_bound';
}

function hostCleanupGrace(signal, holdHostWork, warn) {
  const deadline = Promise.withResolvers();
  const expired = Symbol('host cleanup expired');
  let timer;
  const arm = () => { timer = setTimeout(() => deadline.resolve(expired), HOST_CLEANUP_GRACE_MS); };
  if (signal.aborted) arm();
  else signal.addEventListener('abort', arm, { once: true });
  return {
    async wait(operation, phase, disposeLate) {
      const pending = Promise.resolve(operation);
      const result = await Promise.race([pending, deadline.promise]);
      if (result !== expired) return result;
      warn(`Host ${phase} exceeded ${HOST_CLEANUP_GRACE_MS}ms cleanup grace; operation may still be running`);
      if (phase !== 'track') {
        const remaining = pending.then(disposeLate).catch(error => warn(`Late host ${phase} failed`, error));
        holdHostWork?.(remaining);
      }
      if (phase === 'prepare') throw signal.reason;
      return expired;
    },
    expired,
    dispose() {
      signal.removeEventListener('abort', arm);
      clearTimeout(timer);
    },
  };
}

function stopHandle(handle, warn) {
  const report = error => warn('Driver abort failed', error);
  try {
    if (typeof handle?.abort === 'function') Promise.resolve(handle.abort()).catch(report);
  } catch (error) { report(error); }
}

function cancellationGrace(signal, driverId, warn) {
  const deadline = Promise.withResolvers();
  let timer, phase;
  const expire = () => {
    warn(`Driver ${driverId}: ${phase} still pending ${DRIVER_CANCEL_GRACE_MS}ms after cancellation; physical cleanup unconfirmed`);
    deadline.reject(signal.reason);
  };
  const arm = () => { timer = setTimeout(expire, DRIVER_CANCEL_GRACE_MS); };
  if (signal.aborted) arm();
  else signal.addEventListener('abort', arm, { once: true });
  return {
    wait(operation, name) {
      phase = name;
      return Promise.race([operation, deadline.promise]);
    },
    dispose() {
      signal.removeEventListener('abort', arm);
      clearTimeout(timer);
    },
  };
}

export async function runInvocation(prepare, reprepared = false) {
  const {
    driver, capabilities, signal, plan, output, saveBinding, prepareContributions,
    policyMatches, checkOwner, buildEffectivePrompt, markFailed, inject, requestApproval, holdHostWork,
    live, liveEligible, livePayload, onSteerReady, warn, cwd, modelArg, reasoningArg, permission, planMode, imageAttachments,
  } = prepare();
  const compactions = new Map();
  const publishCompaction = update => {
    try { output.compaction?.(update); }
    catch { warn('Could not display external compaction status'); }
  };
  const activeTools = new Map();
  const settledTools = new Set();
  const startTool = activity => {
    if (activeTools.has(activity.id)) return;
    const handle = output.describeTool(activity);
    activeTools.set(activity.id, handle);
    output.startTool(handle);
  };
  const completeTool = activity => {
    startTool(activity);
    if (settledTools.has(activity.id)) return;
    const handle = activeTools.get(activity.id);
    activeTools.delete(activity.id);
    settledTools.add(activity.id);
    output.completeTool(handle, activity, activeTools.size === 0);
  };
  let latestUsage;
  let stopReason;
  const takeUsage = () => {
    const usage = latestUsage;
    latestUsage = undefined;
    return usage;
  };
  const prepareAttempt = async route => {
    const { mode } = route;
    const queuedTasks = [];
    let bound = false;
    const flushTasks = externalId => {
      for (const event of queuedTasks.splice(0)) output.backgroundTask?.(event.type, event.task ?? event, externalId);
    };
    const binding = attemptBinding(route, record => {
      saveBinding(record);
      bound = true;
      flushTasks(record.externalSessionId);
    });
    const terminal = new AbortController();
    const scope = new AbortController();
    const pending = new Set();
    const tools = new Set();
    const hostSignal = AbortSignal.any([signal, terminal.signal, scope.signal]);
    const grace = hostCleanupGrace(hostSignal, holdHostWork, warn);
    hostSignal.addEventListener('abort', () => {
      if (tools.size) holdHostWork?.(Promise.allSettled(tools));
    }, { once: true });
    const attempt = {
      binding, flushTasks,
      task(event) {
        if (bound) output.backgroundTask?.(event.type, event.task ?? event);
        else queuedTasks.push(event);
      },
      mode, terminal, signal: AbortSignal.any([signal, terminal.signal]),
      hostSignal,
      closed: false, started: false,
      track(operation, approval = false) {
        pending.add(operation);
        if (!approval) {
          tools.add(operation);
          if (hostSignal.aborted) holdHostWork?.(operation);
        }
        const remove = () => { pending.delete(operation); tools.delete(operation); };
        operation.then(remove, remove);
        return operation;
      },
      async close() {
        if (attempt.closed) return;
        attempt.closed = true;
        scope.abort();
        if (pending.size) {
          const result = await grace.wait(Promise.allSettled(pending), 'track');
          attempt.unfinished = result === grace.expired;
        }
      },
      async cleanup() {
        try { await attempt.contributions.cleanup(); }
        finally { grace.dispose(); }
      },
      markStarted() {
        if (attempt.started) return;
        attempt.started = true;
        if (mode === 'fork') binding.provisional();
      },
    };
    attempt.contributions = await prepareContributions({
      isResuming: mode !== 'fresh',
      signal: attempt.hostSignal,
      onPrepareFailure() { markFailed(); scope.abort(); },
      waitHost: grace.wait,
      track: operation => attempt.track(operation),
      beforeTool({ preparation = false } = {}) {
        if (attempt.closed || hostSignal.aborted) throw new Error('External attempt ended');
        if (!preparation) attempt.markStarted();
        if (!policyMatches()) throw new Error('External execution policy changed; start a new request');
      },
      onToolBatch(batch) {
        if (attempt.closed || hostSignal.aborted) return;
        for (const context of batch.additionalContexts ?? []) inject(context);
        if (batch.concluded) terminal.abort();
      },
    }).catch(async error => {
      await attempt.close();
      grace.dispose();
      throw error;
    });
    return attempt;
  };

  let attempt = await prepareAttempt(plan);
  try {
    signal.throwIfAborted();
    const makeSink = owner => ({
      emit(event) {
        if (owner.closed || owner.signal.aborted || !event || typeof event !== 'object') return;
        if (indicatesExecution(event, owner.mode)) owner.markStarted();
        switch (event.type) {
          case 'session_bound':
          case 'turn_bound':
            owner.binding.observe(event, owner.started);
            return;
          case 'reasoning_delta': {
            if (typeof event.text === 'string' && event.text) {
              output.text('reasoning', event.text, event.itemId, Boolean(event.itemId && event.replace));
            }
            return;
          }
          case 'text_delta': {
            if (typeof event.text !== 'string') return;
            output.text('text', event.text, event.itemId, Boolean(event.itemId && event.replace), event.phase);
            return;
          }
          case 'activity': {
            const activity = event.activity ?? event;
            if (typeof activity.id !== 'string' || !activity.id.trim()) return;
            if (activity.kind === 'compaction') {
              const { id, activityStatus } = activity;
              let status = activityStatus;
              if (status === 'interrupted') status = 'cancelled';
              else if (status === 'declined' || (status === 'completed' && activity.isError)) status = 'failed';
              else if (!['running', 'completed', 'failed'].includes(status)) return;
              const prior = compactions.get(id);
              if (prior && prior.status !== 'running') return;
              const source = ['auto', 'manual'].includes(activity.trigger) ? activity.trigger : 'unknown';
              const trigger = prior && prior.trigger !== 'unknown' ? prior.trigger : source;
              const update = { id, status, trigger };
              for (const key of ['beforeTokens', 'afterTokens', 'durationMs']) {
                if (Number.isSafeInteger(activity[key]) && activity[key] >= 0) update[key] = activity[key];
              }
              if (prior && Object.keys(update).every(key => prior[key] === update[key])) return;
              compactions.set(id, { ...prior, ...update });
              publishCompaction(update);
              return;
            }
            // Sync structured plan / TodoWrite updates to native DSH `todo/write`
            // instead of polluting reasoning text.
            const planEntries =
              Array.isArray(activity.todos) ? activity.todos
                : activity.kind === 'plan'
                  ? (activity.arguments?.todos ?? activity.arguments?.plan ?? activity.arguments?.entries)
                  : undefined;
            if (Array.isArray(planEntries) && typeof output.todos === 'function') {
              output.todos(planEntries);
              if (activity.activityStatus === 'reported' && (planEntries.length > 0 || activity.kind === 'plan')) return;
            }
            if (activity.activityStatus === 'reported') {
              // Intermediate progress update for an already running tool: do not dump into reasoning.
              if (activeTools.has(activity.id)) return;
              const detail = activity.detail || activity.text;
              if (detail) output.text('reasoning', `\n${detail}\n`);
              return;
            }
            if (settledTools.has(activity.id)) return;
            if (activity.activityStatus === 'running') {
              startTool(activity);
            } else if (
              activity.activityStatus === 'completed' ||
              activity.activityStatus === 'failed' ||
              activity.activityStatus === 'declined' ||
              activity.activityStatus === 'interrupted'
            ) {
              completeTool(activity);
            }
            return;
          }
          case 'retry': {
            if (typeof output.retry === 'function') {
              output.retry(event.retry ?? event);
            }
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
            for (const key of counters) {
              if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) (latestUsage ??= {})[key] = usage[key];
            }
            if (Number.isSafeInteger(usage.contextWindow) && usage.contextWindow > 0) {
              output.updateWindow(usage.contextWindow);
            }
            return;
          }
          case 'notice': {
            if (event.kind === 'retry' && event.retry && typeof output.retry === 'function') {
              output.retry(event.retry);
              return;
            }
            const noticeText = typeof event.text === 'string' ? event.text : event.message;
            if (typeof noticeText === 'string' && noticeText) {
              output.text('reasoning', noticeText);
            }
            return;
          }
          case 'task_started':
          case 'task_updated':
          case 'task_notification': {
            try { validateBackgroundTaskEvent(event); }
            catch (error) { warn?.('Ignoring invalid background event', error); return; }
            owner.task(event);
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
        if (owner.closed || owner.signal.aborted) {
          return { kind: 'approval', allow: false, message: 'Turn is already closed' };
        }
        owner.markStarted();
        if (!policyMatches()) return { kind: 'approval', allow: false, message: 'Execution policy changed' };
        const approval = requestApproval(req, owner.hostSignal);
        if (approval === undefined) return { kind: 'approval', allow: permission === 'full' };
        const pending = owner.track(Promise.resolve(approval), true);
        const cancelled = Promise.withResolvers();
        const deny = () => cancelled.resolve('cancelled');
        if (owner.hostSignal.aborted) deny();
        else owner.hostSignal.addEventListener('abort', deny, { once: true });
        let outcome;
        try { outcome = await Promise.race([cancelled.promise, pending]); }
        finally { owner.hostSignal.removeEventListener('abort', deny); }
        const allow = !owner.closed && !owner.signal.aborted && outcome === 'allowed-once' && policyMatches();
        return {
          kind: 'approval',
          allow,
          ...(allow && req.rawInput !== undefined ? { updatedInput: req.rawInput } : {}),
          ...(allow ? {} : { message: owner.closed || owner.signal.aborted || outcome === 'cancelled' ? 'Approval cancelled' : 'User rejected approval' }),
        };
      },
    });

    const canFallback = error => !attempt.signal.aborted && !attempt.started && !attempt.unfinished && (
      (attempt.mode === 'fork' && error?.code === 'EXTERNAL_FORK_UNAVAILABLE') ||
      (attempt.mode === 'resume' && error?.code === 'EXTERNAL_RESUME_UNAVAILABLE')
    );

    const runDriverTurn = async owner => {
      const { mode, contributions, signal: driverSignal } = owner;
      const combinedSystemPromptAppend = contributions.systemPromptAppends.join('\n\n');
      const built = buildEffectivePrompt(mode, contributions, combinedSystemPromptAppend);
      const isStructured = built && typeof built === 'object';
      const promptText = isStructured ? built.prompt : built;
      const turnAttachments = isStructured ? (built.attachments ?? imageAttachments) : imageAttachments;
      const turnItems = isStructured && Array.isArray(built.items)
        ? built.items
        : Object.freeze([
            Object.freeze({
              kind: 'user',
              text: typeof promptText === 'string' ? promptText : '',
              ...(turnAttachments?.length ? { attachments: Object.freeze([...turnAttachments]) } : {}),
            }),
          ]);
      signal.throwIfAborted();
      if (!policyMatches()) throw new Error('External execution policy changed during preparation');
      checkOwner();
      output.admit();
      driverSignal.throwIfAborted();
      checkOwner();
      const returned = driver.startTurn(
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
          attachments: turnAttachments,
          items: turnItems,
          externalSessionId: mode === 'resume' ? plan.externalSessionId : undefined,
          ...(mode === 'fork' ? { forkFromSessionId: plan.forkFromSessionId, forkAtTurnId: plan.forkAtTurnId } : {}),
          mcpServers: contributions.mcpServers,
          ...(capabilities.skills ? { skills: contributions.skills ?? [] } : {}),
          env: contributions.env,
          signal: driverSignal,
        },
        makeSink(owner),
      );

      const grace = cancellationGrace(driverSignal, driver.id, warn);
      try {
        await awaitDriver(owner, returned, grace);
      } finally {
        grace.dispose();
      }
    };

    const awaitDriver = async (owner, returned, grace) => {
      const { signal: driverSignal, terminal } = owner;
      const asynchronous = typeof returned?.then === 'function';
      let turnHandle = returned;
      if (asynchronous) {
        const pending = Promise.resolve(returned);
        try {
          turnHandle = await grace.wait(pending, 'startTurn');
        } catch (error) {
          if (driverSignal.aborted) {
            pending.then(handle => {
              Promise.resolve(handle?.done).catch(() => {});
              stopHandle(handle, warn);
            }, () => {}).catch(error => warn('Late driver handle cleanup failed', error));
          }
          if (!terminal.signal.aborted) throw error;
          turnHandle = undefined;
        }
      }
      const legacy = asynchronous && turnHandle === undefined;
      const done = turnHandle?.done;
      const abort = () => stopHandle(turnHandle, warn);
      const canAbort = typeof turnHandle?.abort === 'function';
      if (!legacy && typeof done?.then !== 'function') {
        terminal.abort();
        if (canAbort) abort();
        throw new TypeError(`Driver ${driver.id}: startTurn must return a handle with a done promise`);
      }

      let attemptLive;
      if (!driverSignal.aborted && capabilities.steer && typeof turnHandle?.steer === 'function') {
        attemptLive = liveSteering(live, turnHandle, driverSignal, owner.hostSignal, liveEligible, messages => {
          const payload = livePayload(messages);
          if (payload) owner.markStarted();
          return payload;
        }, { safeNoticeSteer: Boolean(capabilities.safeNoticeSteer) });
        onSteerReady?.(attemptLive.offer);
      } else {
        onSteerReady?.(null);
      }

      // The signal is authoritative. Some v1 handles also expose a stop callback.
      if (canAbort) {
        if (driverSignal.aborted) abort();
        else driverSignal.addEventListener('abort', abort, { once: true });
      }
      const finish = async (succeeded, error) => {
        if (owner.closed) return;
        const completed = succeeded || terminal.signal.aborted;
        if (!completed && !canFallback(error)) markFailed();
        grace.dispose();
        const draining = attemptLive?.finish(completed);
        const closing = owner.close();
        onSteerReady?.(null);
        if (canAbort) driverSignal.removeEventListener('abort', abort);
        if (draining) await draining;
        await closing;
        if (!completed) throw error;
      };
      if (legacy) return finish(true);
      const settled = Promise.resolve(done).then(() => finish(true), error => finish(false, error));
      try {
        await grace.wait(settled, 'done');
      } catch (error) {
        if (owner.closed) throw error;
        await finish(false, error);
      }
    };

    if (!policyMatches() && !reprepared) {
      await attempt.close();
      attempt.terminal.abort();
      await attempt.cleanup();
      attempt = null;
      signal.throwIfAborted();
      return runInvocation(prepare, true);
    }
    let completed = false;
    try {
      try {
        await runDriverTurn(attempt);
      } catch (error) {
        if (!canFallback(error)) {
          if (attempt.mode === 'fork') attempt.binding.provisional();
          throw error;
        }
        await attempt.close();
        attempt.terminal.abort();
        await attempt.cleanup();
        attempt = null;
        signal.throwIfAborted();
        checkOwner();
        attempt = await prepareAttempt({ mode: 'fresh' });
        await runDriverTurn(attempt);
      }
      if (attempt.unfinished) throw new Error('External host operation did not settle during cleanup');
      completed = true;
    } finally {
      // Failed turns skip the normal pending-input check. Only a new send
      // during teardown may request another run.
      if (!completed) markFailed();
      onSteerReady?.(null);
    }
    signal.throwIfAborted();

    for (const id of activeTools.keys()) {
      completeTool({ id, activityStatus: 'interrupted', detail: 'External tool ended without a reported result' });
    }
    const result = output.finish(takeUsage(), stopReason);
    attempt.binding.confirm();
    attempt.flushTasks(null);
    attempt.contributions.confirm();
    return result;
  } catch (error) {
    await attempt?.close();
    output.fail(takeUsage(), signal.aborted);
    throw error;
  } finally {
    for (const [id, { status, trigger }] of compactions) {
      if (status === 'running') publishCompaction({ id, trigger, status: signal.aborted ? 'cancelled' : 'unconfirmed' });
    }
    await attempt?.close();
    onSteerReady?.(null);
    await attempt?.cleanup();
  }
}
