import { randomUUID } from 'node:crypto';

/** Durable ignorable plugin record type for external CLI background task snapshots. */
export const BG_TASK_RECORD_TYPE = 'plugin:dsh-external-agents/bg-task';

/** Process-scoped boot identifier; prevents stale running tasks from surviving DSH restarts. */
export const CURRENT_PROCESS_BOOT_ID = randomUUID();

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
  'ptc-mode',
  'tool-registry',
  'model-selection',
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
      const sourceKind = typeof message.source?.kind === 'string' ? message.source.kind : undefined;
      const sourceForm = typeof message.source?.form === 'string' ? message.source.form : undefined;
      if (text) {
        blocks.push({
          role,
          seq,
          text,
          ...(sourceKind && sourceKind !== 'user' ? { sourceKind } : {}),
          ...(sourceForm ? { sourceForm } : {}),
        });
      }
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

/**
 * Collect still-running external background tasks recorded in the current session
 * lifecycle. Ignores:
 * - records before the latest fork boundary (`session/end-seed` with `inherited: true`),
 * - records written by a previous DSH process (`bootId !== expectedBootId`),
 * - records beyond `throughSeq` when specified.
 *
 * Preserves each task's reported `awaited` flag (defaulting to `false` only when omitted).
 *
 * @param {any} session
 * @param {{ bootId?: string; throughSeq?: number }} [options]
 * @returns {Array<{ taskId: string; engine: string; kind: string; description: string; status: 'running'; awaited: boolean; detail?: string }>}
 */
export function collectActiveBackgroundTasks(session, options = {}) {
  const expectedBootId = options.bootId ?? CURRENT_PROCESS_BOOT_ID;
  const throughSeq = options.throughSeq;
  const events = session?.snapshotEvents?.() ?? [];
  let endSeedSeq = -1;
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
      endSeedSeq = typeof event.seq === 'number' ? event.seq : idx;
      break;
    }
  }
  const tasks = new Map();
  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (endSeedSeq >= 0 && seq <= endSeedSeq) continue;
    if (typeof throughSeq === 'number' && seq > throughSeq) break;
    if (event?.type !== BG_TASK_RECORD_TYPE) continue;
    const data = event.data;
    if (!data || typeof data !== 'object') continue;
    if (data.bootId !== expectedBootId) continue;
    const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
    if (!taskId) continue;
    const engine = typeof data.engine === 'string' && data.engine.trim() ? data.engine.trim() : 'external';
    const key = JSON.stringify([engine, data.externalSessionId, taskId]);
    const prev = tasks.get(key);
    if (prev && prev.status !== 'running') continue;
    const status = typeof data.status === 'string' ? data.status : (prev?.status ?? 'running');
    const awaited = typeof data.awaited === 'boolean' ? data.awaited : (prev?.awaited ?? false);
    const kind = typeof data.kind === 'string' && data.kind ? data.kind : (prev?.kind ?? 'other');
    const description = typeof data.description === 'string' ? data.description : (prev?.description ?? '');
    const detail = typeof data.detail === 'string' ? data.detail : prev?.detail;
    tasks.set(key, {
      ...(data.externalSessionId ? { externalSessionId: data.externalSessionId } : {}),
      taskId,
      engine,
      kind,
      description,
      status,
      awaited,
      ...(detail ? { detail } : {}),
    });
  }
  const active = [];
  for (const task of tasks.values()) {
    if (task.status === 'running') active.push(task);
  }
  return active;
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
