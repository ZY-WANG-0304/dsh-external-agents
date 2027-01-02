import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexActivity } from '../packages/dsh-external-agent-providers/src/activity.mjs';
import { createCodexDriver } from '../packages/dsh-external-agent-providers/src/drivers/codex.mjs';

async function server() {
  const { createInterface } = await import('node:readline');
  const { appendFileSync } = await import('node:fs');
  const send = value => console.log(JSON.stringify(value));
  const mode = process.env.SCENARIO;
  const item = (stage, threadId = 'target', turnId = 'current', id = 'one', extra = {}) =>
    send({ method: 'item/' + stage, params: { threadId, turnId, item: { type: 'contextCompaction', id, ...extra } } });
  const finish = status => send({ method: 'turn/completed', params: { threadId: 'target', turn: { id: 'current', status } } });
  for await (const line of createInterface({ input: process.stdin })) {
    appendFileSync('calls', line + '\n');
    const { id, method } = JSON.parse(line);
    const reply = result => send({ id, result });
    if (method === 'initialize') reply({});
    if (method === 'thread/resume') {
      reply({ thread: { id: mode === 'wrong' ? 'other' : 'target', turns: [{ id: 'old' }] } });
    }
    if (method !== 'thread/compact/start' && method !== 'turn/start') continue;
    if (mode === 'broken') return process.stdout.end(JSON.stringify({ id, error: { code: -1, message: 'denied' } }) + '\n{\n');
    if (mode === 'reject') {
      send({ id, error: { code: -32601, message: 'unsupported' } });
      continue;
    }
    if (mode === 'early') {
      item('started');
      item('completed');
      reply({});
      continue;
    }
    reply(method === 'turn/start' ? { turn: { id: 'current' } } : {});
    if (mode === 'ack') process.exit(0);
    item('started', 'target', 'old');
    item('completed', 'target', 'old');
    item('started');
    if (mode === 'turnStop') { finish('interrupted'); continue; }
    if (mode === 'itemStop') { item('completed', 'target', 'current', 'one', { status: 'interrupted' }); continue; }
    if (mode === 'auto') {
      item('completed', null, 'current', 'orphan');
      item('completed', 'target', null, 'no-turn');
      item('completed');
      item('completed');
      item('started', 'target', 'current', 'two');
      item('completed', 'target', 'current', 'two', { error: { message: 'failed' } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'target', turnId: 'current', delta: 'continued' } });
      finish('completed');
      continue;
    }
    item('completed', 'other');
    item('completed', 'target', 'other');
    item('completed', 'target', 'current', 'other');
    if (mode === 'disconnect') process.exit(0);
    if (mode === 'cancel' || mode === 'timeout') continue;
    if (mode === 'missing') {
      finish('completed');
      continue;
    }
    if (mode === 'pending') {
      item('completed', 'target', 'current', 'one', { status: 'inProgress' });
      finish('completed');
      continue;
    }
    if (mode === 'itemError') item('completed', 'target', 'current', 'one', { error: { message: 'quota' } });
    if (mode === 'error') send({ method: 'error', params: { threadId: 'target', turnId: 'current', error: { message: 'quota' } } });
    if (mode === 'failed') finish('failed');
    item('completed');
    item('completed');
  }
}

function fixture(t, mode) {
  const cwd = mkdtempSync(join(tmpdir(), 'compact-codex-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binaryPath = join(cwd, 'fake.mjs');
  writeFileSync(binaryPath, '#!/usr/bin/env node\nawait (' + server + ')();', { mode: 0o755 });
  const controller = new AbortController();
  const events = [];
  const input = { operationId: 'op', externalSessionId: 'target', cwd, permission: 'readOnly',
    model: 'test-model', env: { SCENARIO: mode }, signal: controller.signal };
  const sink = { emit(event) {
    events.push(event);
    if (mode === 'cancel') controller.abort();
    if (mode === 'timeout') controller.abort(new DOMException('Deadline', 'TimeoutError'));
  } };
  const driver = createCodexDriver({ binaryPath });
  return { events, compact: () => driver.compact(input, sink),
    turn: () => driver.startTurn({ ...input, prompt: 'test' }, sink).done,
    calls: () => readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

for (const mode of ['success', 'early', 'ack', 'disconnect', 'missing', 'wrong', 'reject', 'pending', 'itemError', 'error', 'failed', 'timeout', 'cancel']) {
  test('Codex manual compaction ' + mode, { timeout: 5000 }, async t => {
    const { compact, events, calls } = fixture(t, mode);
    const error = { wrong: /thread/i, reject: /unsupported/, itemError: /quota/, error: /quota/, failed: /failed/, cancel: { name: 'AbortError' } }[mode];
    const success = ['success', 'early'].includes(mode);
    if (error) await assert.rejects(compact(), error);
    else assert.equal((await compact()).outcome, success ? 'completed' : 'unconfirmed');
    const requests = calls();
    assert.deepEqual(requests.map(r => r.method), ['initialize', 'initialized', 'thread/resume',
      ...mode === 'wrong' ? [] : ['thread/compact/start']]);
    assert.equal(requests[2].params.sandbox, 'read-only');
    assert.equal(requests[2].params.model, 'test-model');
    assert.equal(requests[2].params.threadId, 'target');
    if (mode !== 'wrong') assert.deepEqual(requests[3].params, { threadId: 'target' });
    for (const event of events) {
      assert.equal(event.type, 'activity');
      assert.equal(event.activity.kind, 'compaction');
      assert.equal(event.activity.id, 'op');
      assert.equal(event.activity.trigger, 'manual');
    }
    assert.equal(events.filter(e => e.activity.activityStatus === 'completed').length, success ? 1 : 0);
    if (success) assert.deepEqual(events.map(e => e.activity.activityStatus), ['running', 'completed']);
  });
}

test('Codex auto compaction deduplicates terminals and retains the business turn', { timeout: 5000 }, async t => {
  const { turn, events } = fixture(t, 'auto');
  await turn();
  for (const { activity } of events) {
    if (activity?.kind === 'compaction') assert.equal(activity.trigger, 'auto');
  }
  assert.ok(events.some(e => e.type === 'text_delta' && e.text === 'continued'));
  assert.deepEqual(events.filter(e => e.activity).map(({ activity }) => [activity.id, activity.activityStatus]),
    [['one', 'running'], ['one', 'completed'], ['two', 'running'], ['two', 'failed']]);
});

test('Codex compaction without an owning operation has unknown trigger', () => {
  const activity = codexActivity('item/started', { item: { type: 'contextCompaction', id: 'one' } });
  assert.equal(activity.trigger, 'unknown');
});

test('Codex preserves RPC errors before malformed lines', async t => {
  await assert.rejects(fixture(t, 'broken').compact(), /denied/);
});

for (const mode of ['turnStop', 'itemStop']) {
  test('Codex manual interruption ' + mode, { timeout: 5000 }, async t => {
    const { compact, events } = fixture(t, mode);
    await assert.rejects(compact(), { name: 'AbortError' });
    assert.deepEqual(events.map(e => e.activity.activityStatus), ['running', 'interrupted']);
  });
}

test('Codex automatic interruption preserves explicit errors', () => {
  const status = error => codexActivity('item/completed', {
    item: { type: 'contextCompaction', id: 'x', status: 'interrupted', error },
  }).activityStatus;
  assert.equal(status(), 'interrupted');
  assert.equal(status({ message: 'quota' }), 'failed');
});
