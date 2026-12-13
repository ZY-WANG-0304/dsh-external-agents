const MAX_EVENTS = 256;
const TARGET_BYTES = 1024 * 1024;

export async function appendImportHistory(handle, events, historyLength, signal) {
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
      await handle.append(events.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += size;
  }
  signal.throwIfAborted();
  await handle.append(events.slice(start));
}
