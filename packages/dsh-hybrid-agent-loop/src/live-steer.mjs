// Only send(..., next-step, wakeup) is eligible. The weak tag carries no
// ordering or ownership: replacements and injected context stay in the Inbox.
// Non-user messages (async notices, relays, scheduled triggers) stay queued
// until turn end unless the driver declares `safeNoticeSteer: true`, preserving
// strict FIFO order (a queued non-live head blocks later human steers until
// the turn finishes or the head is discarded).
export function liveSteering(host, handle, signal, admissionSignal, eligibleNow, extract, options = {}) {
  const safeNoticeSteer = Boolean(options?.safeNoticeSteer);
  const eligible = new WeakSet();
  let accepting = true;
  let closed = false;
  let flight;
  let scheduled;
  const active = () => !closed && !signal.aborted && !host.lifetime.aborted;
  const unsubscribe = host.onDiscard(schedule);

  // Let done/abort reactions run before touching the handle. This wakeup
  // carries no message; pump re-reads the current Inbox head.
  function schedule() {
    if (accepting && active() && !flight && !scheduled && eligible.has(host.head())) {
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
    let admittedMessages = [message];
    try {
      if (!eligibleNow()) return;
      const admission = host.admit(message, admissionSignal, eligibleNow);
      if (!await Promise.race([admission, cutoff])) return;
      if (!active() || !accepting || host.head() !== message || !eligibleNow()) return;
      admittedMessages = host.admittedMessages?.(message) ?? [message];
      const payload = extract(admittedMessages);
      if (!payload || !active() || !accepting || host.head() !== message) return;
      const { text, imageAttachments, items } = payload;
      // Race the actual driver result, without an async wrapper that could
      // move an already settled ACK past the end of the turn.
      const ack = items !== undefined
        ? handle.steer(text, imageAttachments, items)
        : handle.steer(text, imageAttachments);
      if (await Promise.race([ack, cutoff]) === false) return;
    } catch { return; }

    // Cancellation stops new offers. The Inbox still owns the exact occurrence
    // and ignores ACKs for cleared, removed or edited messages.
    if (!closed && !host.lifetime.aborted) host.acknowledge(message, admittedMessages);
  }

  function pump() {
    scheduled = undefined;
    if (flight || !accepting || !active()) return;
    const head = host.head();
    if (!eligible.delete(head)) return;
    // A refused head remains in place, blocking all later live delivery.
    const cutoff = Promise.withResolvers();
    const stop = () => cutoff.resolve(false);
    const cancel = () => queueMicrotask(stop);
    signal.addEventListener('abort', cancel, { once: true });
    const settled = deliver(head, cutoff.promise).catch(error => {
      closed = true;
      host.report(error);
    }).finally(() => {
      signal.removeEventListener('abort', cancel);
      flight = undefined;
      schedule();
    });
    flight = { settled, stop };
  }

  return {
    offer(message) {
      const isHuman = message?.source == null || message.source.kind === 'user';
      if (!isHuman && !safeNoticeSteer) return;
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
