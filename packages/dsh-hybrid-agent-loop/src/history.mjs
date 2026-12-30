import { randomUUID } from 'node:crypto';

/** Durable ignorable plugin record type for external CLI background task snapshots. */
export const BG_TASK_RECORD_TYPE = 'plugin:dsh-external-agents/bg-task';

/** Process-scoped boot identifier; prevents stale running tasks from surviving DSH restarts. */
export const CURRENT_PROCESS_BOOT_ID = randomUUID();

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
