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

  async function deliver(message) {
    const { text, imageAttachments } = extract([message], agent.loopCtx);
    if (!text && !imageAttachments.length) return;
    try {
      if (await handle.steer(text, imageAttachments) === false) return;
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
    flight = deliver(head).catch(error => {
      closed = true;
      agent.dispatch.emit('agent/error', { turn, step: agent.phase.step, error });
    }).finally(() => {
      flight = undefined;
      schedule();
    });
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
      if (!completed || signal.aborted) {
        // Drain ACK reactions already queued by the driver without waiting
        // for an outstanding RPC on a failed or cancelled handle.
        await new Promise(resolve => setImmediate(resolve));
        closed = true;
        return;
      }
      const stop = Promise.withResolvers();
      const timer = setTimeout(stop.resolve, 10_000);
      signal.addEventListener('abort', stop.resolve, { once: true });
      try {
        await Promise.race([flight, stop.promise]);
      } finally {
        closed = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', stop.resolve);
      }
    },
  };
}
