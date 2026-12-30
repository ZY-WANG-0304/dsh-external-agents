import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store';
import { BG_TASK_RECORD_TYPE, CURRENT_PROCESS_BOOT_ID, collectActiveBackgroundTasks } from './history.mjs';

export { BG_TASK_RECORD_TYPE, CURRENT_PROCESS_BOOT_ID, collectActiveBackgroundTasks };

/** Durable ignorable plugin record type for external CLI session bindings. */
export const CLI_BINDING_RECORD_TYPE = 'plugin:dsh-external-agents/cli-binding';

/**
 * Read the latest CLI session binding recorded on a DSH Session.
 * @param {any} session
 * @returns {{ engine: string; provider: string; model: string; reasoning: string; permission: string; planMode?: boolean; externalSessionId: string; dshSessionId?: string; syncedUpToSeq?: number; syncedUpToTurn?: number; recordSeq: number; inheritedFromFork: boolean } | undefined}
 */
export function readCliBinding(session, engine) {
  const events = session.snapshotEvents();
  let endSeedSeq = -1;
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) {
      endSeedSeq = typeof event.seq === 'number' ? event.seq : idx;
      break;
    }
  }
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const event = events[idx];
    const record = pluginRecordOf(event);
    if (!record || record.type !== CLI_BINDING_RECORD_TYPE) continue;
    const data = record.data;
    if (
      data &&
      (engine === undefined || data.engine === engine) &&
      typeof data === 'object' &&
      typeof data.externalSessionId === 'string' &&
      typeof data.engine === 'string'
    ) {
      const recordSeq = typeof event.seq === 'number' ? event.seq : idx;
      const mismatchedSessionId =
        typeof data.dshSessionId === 'string' && data.dshSessionId !== session.id;
      const beforeForkBoundary = endSeedSeq >= 0 && recordSeq < endSeedSeq;
      return {
        ...data,
        recordSeq,
        inheritedFromFork: mismatchedSessionId || beforeForkBoundary,
      };
    }
  }
  return undefined;
}

/**
 * Determine whether an inherited binding from a parent DSH session is safe to
 * pass to a tip-only native fork (`capabilities.fork && !capabilities.forkAtTurn`).
 * Tip-only forks cannot truncate parent turns after the fork boundary, so we
 * require the parent session to still be live (or readable) and have no turns
 * recorded on that same external thread after `binding.syncedUpToSeq`.
 *
 * @param {any} ctx
 * @param {any} binding
 */
export function isSafeForTipOnlyNativeFork(ctx, binding) {
  const parentSessionId = typeof binding?.dshSessionId === 'string' ? binding.dshSessionId : '';
  if (!parentSessionId) return false;
  const parentSession =
    ctx.get?.('agents')?.get?.(parentSessionId)?.session ??
    ctx.get?.('sessions')?.get?.(parentSessionId);
  if (!parentSession || typeof parentSession.snapshotEvents !== 'function') {
    return false;
  }
  const parentEvents = parentSession.snapshotEvents();
  const watermark = binding.recordSeq;
  const anchor = parentEvents[watermark];
  if (!anchor || pluginRecordOf(anchor)?.type !== CLI_BINDING_RECORD_TYPE ||
      anchor.data?.externalSessionId !== binding.externalSessionId || anchor.data.engine !== binding.engine) return false;
  for (let idx = parentEvents.length - 1; idx >= 0; idx -= 1) {
    const event = parentEvents[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (seq <= watermark) break;
    const record = pluginRecordOf(event);
    if (
      record?.type === CLI_BINDING_RECORD_TYPE &&
      record.data?.externalSessionId === binding.externalSessionId
    ) {
      return false;
    }
    if (event?.type === 'turn/start' || event?.type === 'user/message') {
      return false;
    }
  }
  return true;
}

export function latestSessionSeq(session) {
  const events = session.snapshotEvents?.() ?? [];
  if (events.length === 0) return -1;
  const last = events[events.length - 1];
  return typeof last?.seq === 'number' ? last.seq : events.length - 1;
}

export function resolveBindingWatermarkSeq(session, binding) {
  if (!binding) return undefined;
  const { recordSeq, syncedUpToSeq } = binding;
  if (syncedUpToSeq !== undefined) {
    return Number.isSafeInteger(syncedUpToSeq) && syncedUpToSeq >= -1 && syncedUpToSeq < recordSeq
      ? syncedUpToSeq : -1;
  }
  if (binding.unconfirmed) return -1;
  const events = session.snapshotEvents?.() ?? [];
  if (typeof binding.syncedUpToTurn === 'number') {
    for (let idx = events.length - 1; idx >= 0; idx -= 1) {
      const event = events[idx];
      if ((event?.seq ?? idx) <= recordSeq && event?.type === 'turn/end' && event.data?.turn === binding.syncedUpToTurn) {
        return typeof event.seq === 'number' ? event.seq : idx;
      }
    }
  }
  return recordSeq;
}

export function saveCliBinding(session, turn, data) {
  return appendPluginRecord(session, CLI_BINDING_RECORD_TYPE, {
    ...data, dshSessionId: session.id,
    ...(!data.unconfirmed ? { syncedUpToTurn: turn, syncedUpToSeq: latestSessionSeq(session) } : {}),
  });
}

export function saveBackgroundTaskRecord(session, data) {
  return appendPluginRecord(session, BG_TASK_RECORD_TYPE, {
    ...data,
    bootId: typeof data?.bootId === 'string' && data.bootId ? data.bootId : CURRENT_PROCESS_BOOT_ID,
    updatedAt: Date.now(),
  });
}
