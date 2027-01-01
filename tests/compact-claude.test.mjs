import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeDriver } from '../packages/dsh-external-agent-providers/src/drivers/claude.mjs';

const start = { type: 'system', subtype: 'status', status: 'compacting', uuid: 'start' };
const boundary = { type: 'system', subtype: 'compact_boundary', uuid: 'boundary',
  compact_metadata: { trigger: 'manual', pre_tokens: 49315, post_tokens: 10444, duration_ms: 33279 } };
const auto = { ...boundary, compact_metadata: { trigger: 'auto', pre_tokens: 40000 } };
const empty = { type: 'result', subtype: 'success', num_turns: 0, result: '', uuid: 'end' };
const stats = { beforeTokens: 49315, afterTokens: 10444, durationMs: 33279 };

function replay(t, events, { history = [], close = false, turn = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'claude-compact-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binaryPath = join(cwd, 'claude.mjs');
  writeFileSync(binaryPath, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const send = event => console.log(JSON.stringify({ session_id: 'target', ...event }));
const lines = createInterface({ input: process.stdin });
let hook;
lines.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    hook = msg.request.hooks?.UserPromptSubmit[0].hookCallbackIds[0];
    ${JSON.stringify(history)}.forEach(send);
    send({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success' } });
  } else if (msg.type === 'user') {
    appendFileSync('trace', JSON.stringify({ args: process.argv.slice(2), content: msg.message.content }) + '\\n');
    if (${turn}) {
      send(${JSON.stringify(empty)});
      send({ type: 'control_request', request_id: 'submit', request: { subtype: 'hook_callback',
        callback_id: hook, input: { hook_event_name: 'UserPromptSubmit' } } });
    } else output();
  } else if (msg.response.request_id === 'submit') output();
});
function output() {
  if (${events === 'broken'}) return process.stdout.end(JSON.stringify({session_id:'target',type:'result',is_error:true,result:'denied'})+'\\n{\\n');
  if (${events === 'truncated'}) return process.stdout.end('{');
  ${JSON.stringify(events)}.forEach(send);
  if (${close}) process.stdin.destroy();
}
`, { mode: 0o755 });
  const driver = createClaudeDriver({ binaryPath });
  const input = { cwd, operationId: 'op', externalSessionId: 'target', permission: 'readOnly',
    model: 'opus', prompt: 'continue', signal: AbortSignal.timeout(4000) };
  const received = [];
  const sink = { emit: event => received.push(event) };
  return { driver, input, sink, received, compact: () => driver.compact(input, sink) };
}

test('Claude manual compact ends on fresh boundary and zero-turn success without prompt hook', async t => {
  const { compact, input, received } = replay(t, [{ ...empty, uuid: 'old' }, start, boundary, boundary, empty]);
  assert.deepEqual(await compact(), { outcome: 'completed', ...stats });
  const { args, content } = JSON.parse(readFileSync(join(input.cwd, 'trace'), 'utf8'));
  assert.equal(content, '/compact');
  assert.equal(args[args.indexOf('--resume') + 1], 'target');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  const base = { kind: 'compaction', id: 'op', trigger: 'manual', toolName: 'compaction' };
  assert.deepEqual(received, [
    { type: 'activity', activity: { ...base, activityStatus: 'running' } },
    { type: 'activity', activity: { ...base, activityStatus: 'completed', ...stats } },
  ]);
});

for (const [name, events, history] of [
  ['missing boundary', [start, empty]],
  ['automatic boundary', [start, auto, empty]],
  ['missing start', [boundary, empty]],
  ['replayed boundary', [start, boundary, empty], [boundary]],
  ['replayed result', [start, boundary, empty], [empty]],
  ['foreign session', [start, { ...boundary, session_id: 'other' }, empty]],
  ['truncated response', 'truncated'],
  ['disconnect', [start, boundary]],
]) {
  test('Claude manual compact remains unconfirmed on ' + name, async t => {
    const { compact, received } = replay(t, events, { history, close: true });
    assert.deepEqual(await compact(), { outcome: 'unconfirmed' });
    assert.ok(!received.some(e => e.activity?.activityStatus === 'completed'));
  });
}

test('Claude manual compact propagates native errors before success', async t => {
  const { compact, received } = replay(t, [start, boundary,
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['denied'] }, empty]);
  await assert.rejects(compact(), /denied/);
  assert.deepEqual(received.map(e => e.activity.activityStatus), ['running', 'failed']);
});

test('Claude resume ignores replay and reports multiple auto compactions before the real result', async t => {
  const { driver, input, sink, received } = replay(t, [
    start, auto, auto, { ...start, uuid: 'second' }, { ...auto, uuid: 'next' },
    { ...empty, uuid: 'real', num_turns: 1, result: 'finished' },
  ], { turn: true, history: [{ ...auto, uuid: 'historic' }] });
  await driver.startTurn(input, sink).done;
  const rows = received.filter(e => e.type === 'activity').map(e => e.activity);
  assert.deepEqual(rows.map(row => row.activityStatus), ['running', 'completed', 'running', 'completed']);
  assert.deepEqual(rows.map(row => row.trigger), ['unknown', 'auto', 'unknown', 'auto']);
  assert.equal(rows[0].id, rows[1].id);
  assert.equal(rows[2].id, rows[3].id);
  assert.notEqual(rows[0].id, rows[2].id);
  assert.equal(rows[1].beforeTokens, 40000);
  assert.equal(received.at(-1).text, 'finished');
});

for (const timeout of [false, true]) {
  test('Claude distinguishes ' + (timeout ? 'timeout after send' : 'cancellation'), async t => {
    const { input, compact, sink } = replay(t, [start]);
    const controller = new AbortController();
    input.signal = AbortSignal.any([input.signal, controller.signal]);
    sink.emit = ({ activity }) => {
      if (activity.activityStatus === 'running') {
        controller.abort(timeout ? new DOMException('deadline', 'TimeoutError') : undefined);
      }
    };
    if (timeout) assert.deepEqual(await compact(), { outcome: 'unconfirmed' });
    else await assert.rejects(compact(), { name: 'AbortError' });
  });
}

test('Claude waits through historical empty success after compacting', async t => {
  const { compact } = replay(t, [start, { ...empty, uuid: 'old' }, boundary, empty]);
  assert.deepEqual(await compact(), { outcome: 'completed', ...stats });
});

test('Claude preserves current failure after historical empty success', async t => {
  const { compact, received } = replay(t, [start, empty, { type: 'result', is_error: true, result: 'failed' }]);
  await assert.rejects(compact(), /failed/);
  assert.equal(received.at(-1).activity.trigger, 'manual');
});

test('Claude ignores errors during recovery and their duplicate UUID after send', async t => {
  const old = { type: 'result', is_error: true, result: 'past failure', uuid: 'old-error' };
  const { compact } = replay(t, [start, old, boundary, empty], { history: [old] });
  assert.deepEqual(await compact(), { outcome: 'completed', ...stats });
});

test('Claude ignores historical nonempty results before success or failure', async t => {
  const old = { ...empty, uuid: 'old', num_turns: 1, result: 'previous answer' };
  assert.equal((await replay(t, [old, start, boundary, empty]).compact()).outcome, 'completed');
  await assert.rejects(replay(t, [start, old, { type: 'result', is_error: true, result: 'denied' }]).compact(), /denied/);
});

test('Claude preserves errors before malformed lines', async t => {
  await assert.rejects(replay(t, 'broken').compact(), /denied/);
});
