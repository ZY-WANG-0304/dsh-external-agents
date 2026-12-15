// Only send(..., next-step, wakeup) is eligible. The weak tag carries no
// ordering or ownership: replacements and injected context stay in the Inbox.
export function liveSteering(agent, handle, signal, turn, extract) {
  const eligible = new WeakSet();
  let accepting = true;
  let closed = false;
  let flight;
  let scheduled;
  const active = () => !closed && !signal.aborted && !agent.lifetimeSignal.aborted;
  const unsubscribe = agent.ctx.on('agent/inbox/discarded', ({ agent: owner }) => {
    if (owner === agent) schedule();
  });

  // Let done/abort reactions run before touching the handle. This wakeup
  // carries no message; pump re-reads the current Inbox head.
  function schedule() {
    if (accepting && active() && !flight && !scheduled && eligible.has(agent.inbox.nextStep[0])) {
      scheduled = setImmediate(pump);
    }
  }

  function stopOffering() {
    if (!accepting) return;
    accepting = false;
    unsubscribe();
    clearImmediate(scheduled);
    scheduled = undefined;
  }

  async function deliver(message, cutoff) {
    const { text, imageAttachments } = extract([message], agent.loopCtx);
    if (!text && !imageAttachments.length) return;
    try {
      // Race the actual driver result, without an async wrapper that could
      // move an already settled ACK past the end of the turn.
      const ack = handle.steer(text, imageAttachments);
      if (await Promise.race([ack, cutoff]) === false) return;
    } catch { return; }

    // Cancellation stops new offers. The Inbox still owns the exact occurrence
    // and ignores ACKs for cleared, removed or edited messages.
    if (!closed && !agent.lifetimeSignal.aborted) agent.inbox.acknowledgeLive(message, turn);
  }

  function pump() {
    scheduled = undefined;
    if (flight || !accepting || !active()) return;
    const head = agent.inbox.nextStep[0];
    if (!eligible.delete(head)) return;
    // A refused head remains in place, blocking all later live delivery.
    const cutoff = Promise.withResolvers();
    const settled = deliver(head, cutoff.promise).catch(error => {
      closed = true;
      agent.dispatch.emit('agent/error', { turn, step: agent.phase.step, error });
    }).finally(() => {
      flight = undefined;
      schedule();
    });
    flight = { settled, stop: () => cutoff.resolve(false) };
  }

  return {
    offer(message) {
      eligible.add(message);
      schedule();
    },
    close() { stopOffering(); closed = true; },
    async finish(completed) {
      stopOffering();
      if (!flight) return;
      // Resolve the cutoff immediately. Await only the winner's Inbox commit,
      // never a pending driver RPC after failure or cancellation.
      const { settled, stop } = flight;
      if (!completed || signal.aborted) {
        stop();
        return settled;
      }
      const timer = setTimeout(stop, 10_000);
      signal.addEventListener('abort', stop, { once: true });
      try {
        await settled;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      }
    },
  };
}
