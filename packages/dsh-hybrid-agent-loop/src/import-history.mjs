import { link, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const MAX_EVENTS = 256;
const TARGET_BYTES = 1024 * 1024;

export function* importBatches(events, historyLength, signal) {
  // Keep the source record, CLI binding, selection and seed boundary together.
  // An individual event can exceed the byte target and must remain intact.
  let start = 0;
  let bytes = 0;
  for (let i = 0; i <= historyLength; i++) {
    signal.throwIfAborted();
    const end = i === historyLength ? events.length : i + 1;
    let size = 0;
    for (let j = i; j < end; j++) size += Buffer.byteLength(JSON.stringify(events[j]));
    if (i > start && (end - start > MAX_EVENTS || bytes + size > TARGET_BYTES)) {
      yield events.slice(start, i);
      start = i;
      bytes = 0;
    }
    bytes += size;
  }
  signal.throwIfAborted();
  yield events.slice(start);
}

// The JSONL backend publishes its first append. Keep multi-batch writes in a
// separate backend until the complete artifact can be linked without overwrite.
// Other backends and small imports retain DSH's single-append creation path.
export async function stageImportHistory(persistence, session, historyLength, signal) {
  if (persistence?.name !== 'session-persistence-jsonl') return;
  const events = session.snapshotEvents();
  const iterator = importBatches(events, historyLength, signal);
  const first = iterator.next().value;
  if (first.length === events.length) return;

  const { Context } = await import('@deepseek-ai/cordis');
  const jsonl = await import('@deepseek-ai/dsh-session-persistence-jsonl');
  const root = resolve(persistence.config.root);
  // Keep temporary artifacts below the two levels scanned by the live backend.
  const staging = join(root, '.import-staging', 'pending');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(staging, 'batch-'));
  try {
    const ctx = new Context();
    let location;
    try {
      await ctx.plugin(jsonl, { root: temp, compression: persistence.config.compression }).await();
      const handle = await ctx.sessionPersistence.create(session.header, {
        inheritedEventCount: session.inheritedEventCount, signal,
      });
      try {
        await handle.append(first, { signal });
        for (const batch of iterator) await handle.append(batch, { signal });
      } finally {
        await handle.close();
      }
      location = (await ctx.sessionPersistence.stat(session.header.id, { signal }))?.location;
    } finally {
      await ctx.fiber.dispose();
    }
    if (location?.kind !== 'jsonl') throw new Error('Missing staged JSONL session');
    const path = relative(temp, location.path);
    if (path.split(sep).length !== 3 || path.startsWith('..')) throw new Error('Unexpected JSONL session path');
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    await link(location.path, target);
    if (process.platform !== 'win32') {
      const sessionDir = dirname(target);
      for (const path of [sessionDir, dirname(sessionDir), root]) {
        const directory = await open(path, 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const handle = await persistence.open(session.header.id, 'write', { signal });
  return { handle, storedCount: events.length };
}
