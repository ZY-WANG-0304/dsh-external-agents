import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session';
import { BG_TASK_RECORD_TYPE, CURRENT_PROCESS_BOOT_ID } from './history.mjs';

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

export function saveBackgroundTaskRecord(session, data) {
  return appendPluginRecord(session, BG_TASK_RECORD_TYPE, {
    ...data,
    bootId: typeof data?.bootId === 'string' && data.bootId ? data.bootId : CURRENT_PROCESS_BOOT_ID,
    updatedAt: Date.now(),
  });
}
