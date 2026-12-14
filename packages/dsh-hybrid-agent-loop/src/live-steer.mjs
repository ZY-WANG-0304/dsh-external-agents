// RC1 reuses the running phase across turns, but replaces its AbortSignal.
// Never let a delayed acknowledgement append into the next turn.
const pending = new WeakMap();

export function steerExternal(agent, message, extractPromptPayload) {
  const handler = agent.liveSteerHandler;
  if (!handler || agent.phase.kind !== 'running') return false;
  const { signal } = agent.phase.abort;
  if (signal.aborted) return false;
  const { text, imageAttachments } = extractPromptPayload([message], agent.loopCtx);
  if (!text && !imageAttachments.length) return false;

  const jobs = pending.get(signal) ?? new Set();
  pending.set(signal, jobs);
  const active = () => pending.get(signal) === jobs && !signal.aborted && !agent.lifetimeSignal.aborted;
  const job = Promise.resolve().then(() => active() && handler(text, imageAttachments)).then(
    () => {
      if (active()) agent.session.append('user/message', message, { surfaceOp: 'append' });
    },
    () => {
      if (active()) agent.followup(message);
    },
  ).catch(error => agent.dispatch.emit('agent/error', {
    turn: agent.phase.turn, step: agent.phase.step, error,
  }));
  jobs.add(job);
  void job.then(() => jobs.delete(job));
  return true;
}

export function discardSteers(signal) {
  pending.delete(signal);
}

export async function finishSteers(signal) {
  const jobs = pending.get(signal);
  if (!jobs?.size) return;
  // An unresponsive RPC must not indefinitely pin a finished CLI turn.
  const stop = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const interrupted = Promise.withResolvers();
  const cancel = () => interrupted.reject(stop.reason);
  stop.throwIfAborted();
  stop.addEventListener('abort', cancel, { once: true });
  try {
    await Promise.race([Promise.all(jobs), interrupted.promise]);
  } finally {
    stop.removeEventListener('abort', cancel);
    discardSteers(signal);
  }
}
