import fs, { link, mkdir, mkdtemp, open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const MAX_EVENTS = 256;
const TARGET_BYTES = 1024 * 1024;

export function* importBatches(events, historyLength, signal) {
  // Keep any optional seed suffix together. Import completion happens in Agent setup.
  // An individual event can exceed the byte target and must remain intact.
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < events.length && i <= historyLength; i++) {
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

// Session IDs are global across workspace directories. Serialize the final
// existence check and publication across DSH processes sharing this root.
// SQLite releases its write lock on close or process exit, including crashes.
async function withStorageLock(root, signal, action, name = 'publish.sqlite') {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(root, '.import-staging', name));
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const deadline = performance.now() + 10000;
    for (;;) {
      signal.throwIfAborted();
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if ((error?.errcode & 0xff) !== 5 || performance.now() >= deadline) throw error; // SQLITE_BUSY
        await delay(20, undefined, { signal });
      }
    }
    return await action();
  } finally {
    db.close();
  }
}

// Keep the identity lock through setup and live-event flush. A fixed set of
// lock files bounds disk usage. Colliding threads wait but never share data.
// This lock always precedes the short global JSONL publication lock.
export async function withImportLock(persistence, digest, signal, action) {
  const root = persistence.config?.root ?? persistence.rootPath;
  if (!root) return action();
  await mkdir(join(root, '.import-staging'), { recursive: true, mode: 0o700 });
  return withStorageLock(root, signal, action, `thread-${digest.slice(0, 2)}.sqlite`);
}

// The JSONL backend publishes its first append. Keep multi-batch writes in a
// separate backend until the complete artifact can be linked without overwrite.
// Other backends retain DSH's single-append creation path.
export async function stageImportHistory(persistence, session, historyLength, signal) {
  if (!persistence?.config?.root) return;
  const jsonl = await import('@deepseek-ai/dsh-session-persistence-jsonl').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  });
  if (!jsonl || !(persistence instanceof jsonl.JsonlSessionPersistence)) return;
  const events = session.snapshotEvents();
  const iterator = importBatches(events, historyLength, signal);
  const first = iterator.next().value;
  const root = resolve(persistence.config.root);
  // Keep temporary artifacts below the two levels scanned by the live backend.
  const staging = join(root, '.import-staging', 'pending');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  const options = { inheritedEventCount: session.inheritedEventCount, signal };
  if (first.length === events.length) {
    return withStorageLock(root, signal, async () => {
      // create() checks every project for this ID before claiming it.
      const handle = await persistence.create(session.header, options);
      try {
        await handle.append(first, { signal });
        return { handle, storedCount: events.length };
      } catch (error) {
        await handle.close();
        throw error;
      }
    });
  }

  const { Context } = await import('@deepseek-ai/cordis');
  const temp = await mkdtemp(join(staging, 'batch-'));
  try {
    const ctx = new Context();
    let location;
    try {
      await ctx.plugin(jsonl, { root: temp, compression: persistence.config.compression }).await();
      const handle = await ctx.sessionPersistence.create(session.header, options);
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
    await withStorageLock(root, signal, async () => {
      if (await persistence.stat(session.header.id, { signal })) throw new Error('Session already exists');
      signal.throwIfAborted();
      await link(location.path, target);
    });
    if (process.platform !== 'win32') {
      const sessionDir = dirname(target);
      for (const path of [sessionDir, dirname(sessionDir), root]) {
        const directory = await open(path, 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      }
    }
  } finally {
    // Cleanup cannot undo publication or replace the original write error.
    try {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 2 });
    } catch (error) {
      console.warn('Could not remove the session import staging directory', temp, error.code);
    }
  }
  const handle = await persistence.open(session.header.id, 'write', { signal });
  return { handle, storedCount: events.length };
}
