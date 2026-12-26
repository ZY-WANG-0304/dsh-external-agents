export function planBinding(binding, capabilities, history) {
  if (!binding?.externalSessionId) return { mode: 'fresh' };
  const inherited = binding.inheritedFromFork;
  const resume = !inherited && capabilities.resume;
  const fork = inherited && !binding.unconfirmed && capabilities.fork;
  const atTurn = fork && capabilities.forkAtTurn && binding.externalTurnId;
  if (!resume && !(fork && (atTurn || history.atTip()))) return { mode: 'fresh' };
  return {
    mode: resume ? 'resume' : 'fork',
    externalSessionId: resume ? binding.externalSessionId : undefined,
    forkFromSessionId: fork ? binding.externalSessionId : undefined,
    forkAtTurnId: atTurn || undefined,
    syncedUpToSeq: history.watermark(),
    syncedUpToTurn: binding.syncedUpToTurn,
  };
}

export function attemptBinding(plan, save) {
  let sessionId, turnId, checkpoint;
  const fork = plan.mode === 'fork';
  function publish(confirmed) {
    if (!sessionId || (fork && sessionId === plan.forkFromSessionId)) return;
    const key = JSON.stringify([sessionId, turnId]);
    if (!confirmed && checkpoint === key) return;
    const inherits = fork || (plan.mode === 'resume' && sessionId === plan.externalSessionId);
    save({
      externalSessionId: sessionId,
      ...(turnId ? { externalTurnId: turnId } : {}),
      ...(confirmed ? {} : {
        unconfirmed: true,
        syncedUpToTurn: inherits ? plan.syncedUpToTurn ?? 0 : 0,
        syncedUpToSeq: inherits ? plan.syncedUpToSeq ?? -1 : -1,
      }),
    });
    checkpoint = key;
  }
  return {
    observe(event, started) {
      if (event.type === 'session_bound') {
        const next = typeof event.sessionId === 'string' && event.sessionId.trim() ? event.sessionId : event.externalSessionId;
        if (typeof next !== 'string' || !next.trim()) return;
        if (sessionId && next !== sessionId) turnId = undefined;
        sessionId = next;
      }
      if (typeof event.turnId === 'string' && event.turnId.trim()) turnId = event.turnId;
      if (!fork || started) publish(false);
    },
    provisional() { publish(false); },
    confirm() {
      if (plan.mode === 'resume') sessionId ??= plan.externalSessionId;
      publish(true);
    },
  };
}
