function extractTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .map(block => block?.type === 'image' || block?.type === 'file'
      ? `[${block.type}: ${block.attachment?.name ?? 'attachment'}]`
      : block?.type === 'text' ? block.text : '')
    .filter(Boolean)
    .join('\n');
}

/**
 * Extract ordered `(msg, seq)` pairs from a DSH session, honoring `afterSeq`.
 * Works with both full `Session` instances and lightweight test doubles.
 * @param {any} session
 * @param {number | undefined} afterSeq
 */
export function collectSessionSurfaceItems(session, afterSeq) {
  const items = [];
  const surfaceSeqs = session?.surface?.nodes ?? [];
  if (typeof session?.deriveEventMessage === 'function') {
    const events = session.snapshotEvents();
    let turn;
    let cursor = 0;
    for (const seq of surfaceSeqs) {
      if (afterSeq !== undefined && seq <= afterSeq) continue;
      const message = session.deriveEventMessage(events[seq]);
      if (!message || message.role === 'system') continue;
      if (seq < cursor) { cursor = 0; turn = undefined; }
      while (cursor <= seq) {
        const event = events[cursor++];
        if (event.type === 'turn/start') turn = event.data.turn;
      }
      items.push({ seq, message, turn });
    }
    return items;
  }
  const derived = session?.deriveMessages?.() ?? [];

  if (Array.isArray(derived) && derived.length > 0) {
    const hasAlignedSeqs = Array.isArray(surfaceSeqs) && surfaceSeqs.length === derived.length;
    if (typeof afterSeq !== 'number' || hasAlignedSeqs) {
      for (let idx = 0; idx < derived.length; idx += 1) {
        const seq = hasAlignedSeqs && typeof surfaceSeqs[idx] === 'number' ? surfaceSeqs[idx] : idx;
        if (typeof afterSeq === 'number' && seq <= afterSeq) continue;
        items.push({ seq, message: derived[idx] });
      }
      return items;
    }
  }

  const events = session?.snapshotEvents?.() ?? [];
  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (typeof afterSeq === 'number' && seq <= afterSeq) continue;
    if (event?.type === 'user/message') {
      items.push({ seq, message: event.data });
    } else if (event?.type === 'assistant/message') {
      items.push({ seq, message: event.data?.message });
    } else if (event?.type === 'tool/result') {
      items.push({ seq, message: event.data?.message });
    }
  }
  return items;
}

const SKIPPED_HISTORY_SOURCES = new Set([
  'runtime-context',
  'agent-instructions',
  'skill-catalog',
  'time-context',
  'tmux-context',
  'plan-mode',
]);

export function historyTurns(entries) {
  const turns = [];
  let current, hostTurn;
  for (const { seq, message, turn } of entries) {
    if (!message || SKIPPED_HISTORY_SOURCES.has(message.source?.kind)) continue;
    const { role } = message;
    if (!['user', 'assistant', 'tool'].includes(role)) continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const blocks = [];
    for (const block of content) {
      if (role === 'assistant' && block?.type === 'tool-call' && typeof block.name === 'string') {
        blocks.push({ role: 'call', seq, name: block.name, callId: typeof block.id === 'string' ? block.id : '',
          arguments: typeof block.arguments === 'string' ? block.arguments : '' });
      } else if (role === 'assistant') {
        const text = extractTextBlocks([block]);
        if (text) blocks.push({ role, seq, text });
      }
    }
    if (role === 'user') {
      const text = extractTextBlocks(content);
      if (text) blocks.push({ role, seq, text });
    } else if (role === 'tool') {
      blocks.push({ role, seq, text: extractTextBlocks(content), isError: Boolean(message.isError),
        callId: message.toolCallId ?? message.source?.callId ?? message.callId ?? '' });
    }
    if (!blocks.length) continue;
    if (!current || turn !== hostTurn || (turn === undefined && role === 'user' && current.items.at(-1).role !== 'user')) {
      current = { turnIndex: turns.length + 1, firstSeq: seq, lastSeq: seq, items: [] };
      turns.push(current);
      hostTurn = turn;
    }
    current.firstSeq = Math.min(current.firstSeq, seq);
    current.lastSeq = Math.max(current.lastSeq, seq);
    for (const item of blocks) current.items.push(item);
  }
  return turns;
}

export function sliceTurns(turns, fromSeq, toSeq) {
  if (fromSeq === undefined && toSeq === undefined) return turns;
  const selected = [];
  for (const turn of turns) {
    const items = turn.items.filter(({ seq }) =>
      (fromSeq === undefined || seq >= fromSeq) && (toSeq === undefined || seq <= toSeq));
    if (items.length) selected.push({ ...turn, items,
      firstSeq: items.reduce((min, item) => Math.min(min, item.seq), Infinity),
      lastSeq: items.reduce((max, item) => Math.max(max, item.seq), -Infinity) });
  }
  return selected;
}
