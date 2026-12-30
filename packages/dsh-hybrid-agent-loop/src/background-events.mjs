/**
 * Phase 2 host-side manager for out-of-turn background task callbacks from
 * persistent external agent drivers (`capabilities.backgroundEvents: true`).
 *
 * Design invariants:
 *   1. Drivers NEVER run model inference on their own upon background completion.
 *      They only emit standard `task_started` / `task_updated` / `task_notification`
 *      events to the host callback.
 *   2. Every callback is gated by live Agent existence, workspace archive status,
 *      active `(engine, externalSessionId)` binding ownership, and terminal dedup.
 *   3. Terminal `task_notification` events are wrapped as standard DSH `UserMessage`
 *      entries with `source: { kind: 'external-background-task', form: 'notice', ... }`
 *      and routed back through `agent.followup` (idle) or `agent.steer` (running),
 *      reusing Phase 1's strict FIFO / `safeNoticeSteer` policy, durable log,
 *      archive gate, and UI presentation.
 */

import { validateBackgroundTaskEvent } from './driver-v1.mjs';
import { collectActiveBackgroundTasks, BG_TASK_RECORD_TYPE, CURRENT_PROCESS_BOOT_ID } from './history.mjs';

const TERMINAL_TASK_STATUSES = Object.freeze(new Set([
  'completed',
  'failed',
  'killed',
  'interrupted',
  'lost',
]));

const MAX_SUMMARY_CHARS = 120;

function boundSummary(text) {
  const normalized = String(text || '').trim().replace(/\s+/g, ' ');
  if (normalized.length <= MAX_SUMMARY_CHARS) return normalized;
  return `${normalized.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

export function readLatestTaskRecord(session, engine, taskId, externalSessionId, bootId = CURRENT_PROCESS_BOOT_ID) {
  const events = session?.snapshotEvents?.() ?? [];
  let endSeedSeq = -1;
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
      endSeedSeq = typeof event.seq === 'number' ? event.seq : idx;
      break;
    }
  }
  let latest;
  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (endSeedSeq >= 0 && seq <= endSeedSeq) continue;
    if (event?.type !== BG_TASK_RECORD_TYPE) continue;
    const data = event.data;
    if (!data || typeof data !== 'object') continue;
    if (data.bootId !== bootId || data.engine !== engine || data.taskId !== taskId || data.externalSessionId !== externalSessionId) continue;
    latest = {
      ...latest,
      ...data,
    };
  }
  return latest;
}

function formatBackgroundNotificationText(record) {
  const lines = [
    `External background task finished (${record.engine}/${record.kind}, id=${record.taskId}, status=${record.status}${record.awaited ? ', awaited' : ''}).`,
  ];
  if (record.description) lines.push(`Description: ${record.description}`);
  if (record.summary) lines.push(`Result: ${record.summary}`);
  return lines.join('\n');
}

function safeDispose(fn, warn) {
  try {
    if (typeof fn === 'function') fn();
  } catch (error) {
    warn?.('Failed to dispose background event subscription', error);
  }
}

/**
 * Create a host-side background event hub for persistent external drivers.
 *
 * @param {{
 *   getAgent: (sessionId: string) => any;
 *   isArchived?: (sessionId: string) => boolean;
 *   readBinding: (session: any, engine: string) => any;
 *   saveTaskRecord: (session: any, record: any) => void;
 *   onTaskEvent?: (info: { sessionId: string; engine: string; eventType: string; task: any; externalSessionId: string; driver: any }) => void;
 *   createMessage: (input: { content: any[]; source: any }) => any;
 *   bootId?: string;
 *   warn?: (...args: any[]) => void;
 * }} deps
 */
export function createBackgroundEventHub(deps) {
  const {
    getAgent,
    isArchived = () => false,
    readBinding,
    saveTaskRecord,
    onTaskEvent,
    createMessage,
    bootId = CURRENT_PROCESS_BOOT_ID,
    warn,
  } = deps;

  /** Map<`${sessionId}:${engine}`, { sessionId, engine, externalSessionId, dispose }> */
  const subscriptions = new Map();

  const unsubscribeKey = (key) => {
    const existing = subscriptions.get(key);
    if (!existing) return;
    subscriptions.delete(key);
    safeDispose(existing.dispose, warn);
  };

  const retire = (key, entry, reason, { notifyMirror, session = getAgent(entry.sessionId)?.session } = {}) => {
    unsubscribeKey(key);
    const { sessionId, engine, externalSessionId } = entry;
    if (!session) return;
    for (const task of collectActiveBackgroundTasks(session, { bootId })) {
      if (task.engine !== engine || task.externalSessionId !== externalSessionId) continue;
      const record = { ...task, bootId, status: 'lost', summary: reason + '; termination unconfirmed' };
      saveTaskRecord(session, record);
      if (notifyMirror) {
        onTaskEvent?.({ sessionId, engine, task: record, eventType: 'task_notification', externalSessionId });
      }
    }
  };

  const handleEvent = (key, expectedSessionId, driver, expectedExternalSessionId, event) => {
    const currentSub = subscriptions.get(key);
    if (!currentSub || currentSub.externalSessionId !== expectedExternalSessionId) return false;

    try {
      validateBackgroundTaskEvent(event);
    } catch (error) {
      warn?.(`Ignoring invalid background task event from driver "${driver.id}"`, error);
      return false;
    }

    const agent = getAgent(expectedSessionId);
    if (!agent || !agent.session) {
      unsubscribeKey(key);
      return false;
    }
    const archived = isArchived(expectedSessionId);

    const binding = readBinding(agent.session, driver.id);
    if (!binding || binding.inheritedFromFork || binding.externalSessionId !== expectedExternalSessionId) {
      return false;
    }

    const task = event.task ?? event;
    const taskId = String(task.taskId).trim();
    const prev = readLatestTaskRecord(agent.session, driver.id, taskId, expectedExternalSessionId, bootId);
    if (archived && (!prev || event.type !== 'task_notification')) {
      if (!collectActiveBackgroundTasks(agent.session, { bootId }).some(t =>
        t.engine === driver.id && t.externalSessionId === expectedExternalSessionId)) unsubscribeKey(key);
      return false;
    }

    // Prevent duplicate delivery if the task already settled (e.g. in-turn or earlier callback).
    if (prev && TERMINAL_TASK_STATUSES.has(prev.status)) {
      return false;
    }

    const status =
      event.type === 'task_notification'
        ? task.status
        : (typeof task.status === 'string' ? task.status : (prev?.status ?? 'running'));
    const awaited =
      typeof task.awaited === 'boolean' ? task.awaited : (prev?.awaited ?? false);
    const kind =
      typeof task.kind === 'string' && task.kind ? task.kind : (prev?.kind ?? 'other');
    const description =
      typeof task.description === 'string' ? task.description : (prev?.description ?? '');
    const detail =
      typeof task.detail === 'string' ? task.detail.slice(0, 400) : prev?.detail;
    const summary =
      typeof task.summary === 'string' ? task.summary.slice(0, 400) : prev?.summary;

    const record = {
      engine: driver.id,
      externalSessionId: expectedExternalSessionId,
      taskId,
      kind,
      description,
      status,
      awaited,
      bootId,
      ...(detail ? { detail } : {}),
      ...(summary ? { summary } : {}),
    };
    saveTaskRecord(agent.session, record);
    try {
      onTaskEvent?.({
        sessionId: expectedSessionId,
        engine: driver.id,
        eventType: event.type,
        task: record,
        externalSessionId: expectedExternalSessionId,
        driver,
      });
    } catch (error) {
      warn?.('Background task observer hook failed', error);
    }

    // Archive suppresses delivery, not settlement: jobs must release their owner.
    if (archived) {
      if (!collectActiveBackgroundTasks(agent.session, { bootId }).some(t =>
        t.engine === driver.id && t.externalSessionId === expectedExternalSessionId)) unsubscribeKey(key);
      return false;
    }
    if (event.type !== 'task_notification') {
      return true;
    }

    const summaryLine = boundSummary(
      `${driver.id} background ${kind} ${status}: ${description || taskId}`,
    );
    const message = createMessage({
      content: [{ type: 'text', text: formatBackgroundNotificationText(record) }],
      source: {
        kind: 'external-background-task',
        form: 'notice',
        summary: summaryLine,
        engine: driver.id,
        taskId,
        status,
      },
    });

    if (agent.status === 'running') {
      agent.steer(message);
    } else {
      agent.followup(message);
    }
    return true;
  };

  return {
    ensureSubscribed(sessionId, driver, externalSessionId) {
      if (
        !sessionId ||
        !externalSessionId ||
        !driver?.capabilities?.backgroundEvents ||
        typeof driver.subscribeBackgroundEvents !== 'function'
      ) {
        return false;
      }
      const key = `${sessionId}:${driver.id}`;
      const existing = subscriptions.get(key);
      if (existing) {
        if (existing.externalSessionId === externalSessionId) return true;
        retire(key, existing, 'External session replaced', { notifyMirror: true });
      }
      const entry = {
        sessionId,
        engine: driver.id,
        externalSessionId,
        dispose: null,
      };
      subscriptions.set(key, entry);
      try {
        const dispose = driver.subscribeBackgroundEvents(externalSessionId, (event) =>
          subscriptions.get(key) === entry && handleEvent(key, sessionId, driver, externalSessionId, event),
        );
        if (subscriptions.get(key) !== entry) {
          safeDispose(dispose, warn);
          return false;
        }
        entry.dispose = typeof dispose === 'function' ? dispose : null;
        return true;
      } catch (error) {
        subscriptions.delete(key);
        warn?.(`Failed to subscribe background events for "${driver.id}" (${externalSessionId})`, error);
        return false;
      }
    },

    disposeSession(sessionId, session) {
      for (const [key, entry] of [...subscriptions.entries()]) {
        if (entry.sessionId === sessionId) retire(key, entry, 'Session disposed', { session });
      }
    },

    disposeDriver(engine) {
      for (const [key, entry] of [...subscriptions.entries()]) {
        if (entry.engine === engine) retire(key, entry, 'Driver unregistered');
      }
    },

    disposeAll() {
      for (const [key, entry] of [...subscriptions]) retire(key, entry, 'Service disposed');
    },

    get activeCount() {
      return subscriptions.size;
    },
  };
}
