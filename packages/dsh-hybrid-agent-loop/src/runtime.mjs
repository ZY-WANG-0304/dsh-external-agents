import { attemptBinding } from './binding.mjs';
import { liveSteering } from './live-steer.mjs';

export async function runInvocation(prepare, reprepared = false) {
  const {
    driver, capabilities, signal, plan, output, saveBinding, prepareContributions,
    policyMatches, checkOwner, buildEffectivePrompt, markFailed, inject, requestApproval,
    live, liveEligible, livePayload, onSteerReady, warn, cwd, modelArg, reasoningArg, permission, planMode, imageAttachments,
  } = prepare();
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
  const takeUsage = () => {
    const usage = latestUsage;
    latestUsage = undefined;
    return usage;
  };
  const prepareAttempt = async route => {
    const { mode } = route;
    const binding = attemptBinding(route, saveBinding);
    const terminal = new AbortController();
    const scope = new AbortController();
    const pending = new Set();
    const attempt = {
      binding,
      mode, terminal, signal: AbortSignal.any([signal, terminal.signal]),
      hostSignal: AbortSignal.any([signal, terminal.signal, scope.signal]),
      closed: false, started: false,
      track(operation) {
        pending.add(operation);
        const remove = () => pending.delete(operation);
        operation.then(remove, remove);
        return operation;
      },
      async close() {
        if (attempt.closed) return;
        attempt.closed = true;
        scope.abort();
        if (pending.size) await Promise.allSettled(pending);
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
      onPrepareFailure: markFailed,
      track: attempt.track,
      beforeTool() {
        if (attempt.closed || attempt.signal.aborted) throw new Error('External attempt ended');
        attempt.markStarted();
        if (!policyMatches()) throw new Error('External execution policy changed; start a new request');
      },
      onToolBatch(batch) {
        if (attempt.closed || signal.aborted) return;
        for (const context of batch.additionalContexts ?? []) inject(context);
        if (batch.concluded) terminal.abort();
      },
    }).catch(async error => {
      await attempt.close();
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
        if (event.type !== 'session_bound' || event.turnId) owner.markStarted();
        switch (event.type) {
          case 'session_bound':
          case 'turn_bound':
            owner.binding.observe(event, owner.started);
            return;
          case 'reasoning_delta': {
            if (typeof event.text === 'string' && event.text) {
              output.text('reasoning', event.text);
            }
            return;
          }
          case 'text_delta': {
            if (typeof event.text !== 'string') return;
            output.text('text', event.text, event.itemId, Boolean(event.itemId && event.replace));
            return;
          }
          case 'activity': {
            const activity = event.activity ?? event;
            if (!activity || !activity.id) return;
            if (activity.activityStatus === 'reported') {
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
          case 'usage': {
            const usage = event.usage ?? event;
            const counters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
            for (const key of counters) {
              if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) (latestUsage ??= {})[key] = usage[key];
            }
            if (Number.isSafeInteger(usage.contextWindow) && usage.contextWindow > 0) {
              output.updateWindow(usage.contextWindow);
            }
            return;
          }
          case 'notice': {
            const noticeText = typeof event.text === 'string' ? event.text : event.message;
            if (typeof noticeText === 'string' && noticeText) {
              output.text('reasoning', noticeText);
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
        if (owner.closed || owner.signal.aborted) {
          return { kind: 'approval', allow: false, message: 'Turn is already closed' };
        }
        owner.markStarted();
        if (!policyMatches()) return { kind: 'approval', allow: false, message: 'Execution policy changed' };
        const approval = requestApproval(req, owner.hostSignal);
        if (approval === undefined) return { kind: 'approval', allow: permission === 'full' };
        const outcome = await owner.track(Promise.resolve(approval));
        const allow = !owner.closed && !owner.signal.aborted && outcome === 'allowed-once' && policyMatches();
        return {
          kind: 'approval',
          allow,
          ...(allow && req.rawInput !== undefined ? { updatedInput: req.rawInput } : {}),
          ...(allow ? {} : { message: owner.closed || owner.signal.aborted || outcome === 'cancelled' ? 'Approval cancelled' : 'User rejected approval' }),
        };
      },
    });

    const canFallbackFromFork = error => attempt.mode === 'fork' && !attempt.signal.aborted &&
      !attempt.started && error?.code === 'EXTERNAL_FORK_UNAVAILABLE';

    const runDriverTurn = async owner => {
      const { mode, contributions, signal: driverSignal, terminal } = owner;
      const combinedSystemPromptAppend = contributions.systemPromptAppends.join('\n\n');
      const promptText = buildEffectivePrompt(mode, contributions, combinedSystemPromptAppend);
      signal.throwIfAborted();
      if (!policyMatches()) throw new Error('External execution policy changed during preparation');
      checkOwner();
      output.admit();
      driverSignal.throwIfAborted();
      checkOwner();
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
          externalSessionId: mode === 'resume' ? plan.externalSessionId : undefined,
          ...(mode === 'fork' ? { forkFromSessionId: plan.forkFromSessionId, forkAtTurnId: plan.forkAtTurnId } : {}),
          mcpServers: contributions.mcpServers,
          env: contributions.env,
          signal: driverSignal,
        },
        makeSink(owner),
      );

      let attemptLive;
      if (capabilities.steer && typeof turnHandle?.steer === 'function') {
        attemptLive = liveSteering(live, turnHandle, driverSignal, owner.hostSignal, liveEligible, message => {
          const payload = livePayload(message);
          if (payload) owner.markStarted();
          return payload;
        });
        onSteerReady?.(attemptLive.offer);
      } else {
        onSteerReady?.(null);
      }

      // The signal is authoritative. Some v1 handles also expose a stop callback.
      const abort = () => {
        try { turnHandle.abort(); } catch (error) { warn('Driver abort failed', error); }
      };
      const canAbort = typeof turnHandle?.abort === 'function';
      if (canAbort) {
        if (driverSignal.aborted) abort();
        else driverSignal.addEventListener('abort', abort, { once: true });
      }
      let attemptCompleted = false;
      try {
        await (turnHandle?.done ?? turnHandle);
        attemptCompleted = true;
      } catch (error) {
        if (!terminal.signal.aborted) {
          if (mode !== 'fork' || !canFallbackFromFork(error)) markFailed();
          throw error;
        }
        attemptCompleted = true;
      } finally {
        const draining = attemptLive?.finish(attemptCompleted);
        const closing = owner.close();
        onSteerReady?.(null);
        if (canAbort) driverSignal.removeEventListener('abort', abort);
        if (draining) await draining;
        await closing;
      }
    };

    if (!policyMatches() && !reprepared) {
      await attempt.close();
      attempt.terminal.abort();
      await attempt.contributions.cleanup();
      attempt = null;
      signal.throwIfAborted();
      return runInvocation(prepare, true);
    }
    let completed = false;
    try {
      try {
        await runDriverTurn(attempt);
      } catch (forkError) {
        if (!canFallbackFromFork(forkError)) {
          if (attempt.mode === 'fork') attempt.binding.provisional();
          throw forkError;
        }
        await attempt.close();
        attempt.terminal.abort();
        await attempt.contributions.cleanup();
        attempt = null;
        signal.throwIfAborted();
        attempt = await prepareAttempt({ mode: 'fresh' });
        await runDriverTurn(attempt);
      }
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
    const result = output.finish(takeUsage());
    attempt.binding.confirm();
    attempt.contributions.confirm();
    return result;
  } catch (error) {
    await attempt?.close();
    output.fail(takeUsage(), signal.aborted);
    throw error;
  } finally {
    await attempt?.close();
    onSteerReady?.(null);
    await attempt?.contributions.cleanup();
  }
}
