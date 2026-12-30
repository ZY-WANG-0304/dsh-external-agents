import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store';
const Persistence = process.env.DSH_TEST_SQLITE === '1'
  ? await import('@deepseek-ai/dsh-session-persistence-sqlite')
  : await import('@deepseek-ai/dsh-session-persistence-jsonl');
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import Projections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import Hybrid from '../packages/dsh-hybrid-agent-loop/src/index.mjs';
import { createCodexDriver } from '../packages/dsh-external-agent-providers/src/drivers/codex.mjs';
import { executionHost } from '../packages/dsh-hybrid-agent-loop/src/compatibility.mjs';
import { resolveBindingWatermarkSeq } from '../packages/dsh-hybrid-agent-loop/src/binding-store.mjs';
import { readCliBinding, buildHandoffSummary } from '../packages/dsh-hybrid-agent-loop/src/external-driver.mjs';
import { executeSessionHistoryTool } from '../packages/dsh-external-host-bridge/src/session-history-tool.mjs';

const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });

async function probeContext(root, startTurn, steer, capabilities) {
  const ctx = new Context();
  await ctx.plugin(Persistence, { root: join(root, 'sessions') });
  for (const service of [LlmRuntime, SessionStore, SessionData, Projections, SystemPrompt,
    Tools, NativeRegistry, AgentRegistry, Hybrid]) await ctx.plugin(service, {});
  ctx.externalAgents.registerDriver({
    contractVersion: 1,
    id: 'probe',
    provider: { id: 'probe', displayName: 'Probe' },
    ui: { shortLabel: 'Probe', iconKey: 'probe', order: 1 },
    initialModels: [{ id: 'default', name: 'Default' }],
    capabilities: { resume: true, steer, permissions: ['default'], ...capabilities },
    isAvailable: () => true,
    startTurn,
  });
  return ctx;
}

async function harness(t, startTurn, steer = true, capabilities = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hybrid-rc1-'));
  const ctx = await probeContext(root, startTurn, steer, capabilities);
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const handle = await ctx.agents.create({
    sessionId: 'probe-session', agentOptions: { provider: 'probe', model: 'default' }, meta: { cwd: root },
  });
  return { ctx, handle, agent: handle.agent };
}

for (const [label, invalid] of Object.entries({ missing: undefined, empty: {}, scalar: { done: 42 }, async: Promise.resolve({}) })) {
  test(`driver v1: invalid handle (${label}) never confirms delivery`, async t => {
    let signal;
    const { agent } = await harness(t, (input, sink) => {
      signal = input.signal;
      sink.emit({ type: 'session_bound', sessionId: 'S' });
      return invalid;
    });
    agent.followup(user('UNCONFIRMED'));
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
    assert.equal(readCliBinding(agent.session).unconfirmed, true);
    assert.equal(readCliBinding(agent.session).syncedUpToSeq, -1);
    assert.equal(signal.aborted, true);
  });
}

test('driver v1: explicit effort opt-out overrides stale selection in input and binding', async t => {
  let received;
  const { agent } = await harness(t, (input, sink) => {
    received = input;
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    return { done: Promise.resolve() };
  }, false, { reasoningEffort: false });
  agent.model.select({ provider: 'probe', model: 'default', reasoningEffort: 'high' });
  assert.equal(agent.model.current().reasoningEffort, 'high');
  agent.followup(user('CHECK'));
  await agent.whenIdle();
  assert.equal(received.reasoningEffort, undefined);
  assert.equal(readCliBinding(agent.session).reasoning, '');
});

test('driver v1: registration validates capabilities before publishing a route', async t => {
  const { ctx } = await harness(t, () => Promise.resolve());
  const driver = {
    contractVersion: 1, id: 'contract', provider: { id: 'contract', displayName: 'Contract' },
    startTurn: () => Promise.resolve(), initialModels: [{ id: 'example', reasoningEfforts: ['high'] }],
  };
  for (const capabilities of [{ forkAtTurn: true }, { steer: 'false' }, { permissions: ['root'] },
    { inputModalities: ['file'] }, { permissions: [] }, { resume: 1 }]) {
    assert.throws(() => ctx.externalAgents.registerDriver({ ...driver, capabilities }), /capabilities/);
    assert.equal(ctx.externalAgents.isExternalProvider('contract'), false);
  }
  ctx.externalAgents.registerDriver({ ...driver, capabilities: { reasoningEffort: false } });
  assert.equal(ctx.externalAgents.resolveModel('contract', 'example').reasoning, undefined);
});

for (const action of ['cancel', 'continue']) {
  test('turn route: pending provider survives ' + action + ' and reload', async t => {
    const ready = Promise.withResolvers(), done = Promise.withResolvers();
    const calls = [];
    const { ctx, handle, agent } = await harness(t, (input, sink) => {
      calls.push('probe');
      sink.emit({ type: 'text_delta', text: 'answer' });
      ready.resolve();
      return { done: done.promise, steer() { calls.push('live'); return true; } };
    });
    ctx.externalAgents.registerDriver({ contractVersion: 1, id: 'other', provider: { id: 'other', displayName: 'Other' },
      initialModels: [{ id: 'default', name: 'Default' }], startTurn() {
        calls.push('other');
        return { done: Promise.resolve() };
      } });
    agent.followup(user('A'));
    await ready.promise;
    agent.model.select({ provider: 'other', model: 'default' });
    if (action === 'cancel') agent.cancel({ kind: 'user' });
    else agent.steer(user('B'));
    await tick();
    done.resolve();
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, action === 'cancel' ? 'aborted' : 'completed');
    await handle.dispose();
    const restored = await ctx.agents.resume({ resumeSessionId: 'probe-session' });
    restored.agent.followup(user('C'));
    await restored.agent.whenIdle();
    assert.deepEqual(calls, action === 'cancel' ? ['probe', 'other'] : ['probe', 'live', 'other']);
    await restored.dispose();
  });
}

test('turn route: same driver may change model between invocations', async t => {
  const models = [];
  const { agent, ctx } = await harness(t, input => {
    models.push(input.model);
    return { done: Promise.resolve() };
  });
  ctx.on('agent/turn-stopping', () => {
    if (models.length !== 1) return;
    agent.model.select({ provider: 'probe', model: 'second' });
    agent.inject(user('B'));
  });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(models, [undefined, 'second']);
});

test('turn route: unloading a driver during preparation prevents dispatch', async t => {
  const calls = [];
  const { agent, ctx } = await harness(t, () => { calls.push('probe'); });
  const unload = ctx.externalAgents.registerDriver({ contractVersion: 1, id: 'other', provider: { id: 'other', displayName: 'Other' },
    initialModels: [{ id: 'default', name: 'Default' }], startTurn() { calls.push('other'); } });
  ctx.externalAgents.registerTurnContributor({ prepare() { unload(); } });
  agent.model.select({ provider: 'other', model: 'default' });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(calls, []);
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'A');
});

for (const action of ['cancel', 'plan']) {
  test('2F admission publication: ' + action, async t => {
    let plan = false;
    const calls = [];
    const { ctx, agent } = await harness(t, input => {
      calls.push(input.planMode);
      return { done: Promise.resolve() };
    });
    ctx.provide('planMode', { selectedActive: () => plan });
    ctx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'step/start') return;
      if (action === 'cancel') agent.cancel({ kind: 'user' }, { keepInbox: true });
      else plan = true;
    });
    agent.followup(user('A'));
    await agent.whenIdle();
    if (action === 'cancel') {
      assert.deepEqual(calls, []);
      assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'aborted');
    } else {
      agent.followup(user('B'));
      await agent.whenIdle();
      assert.deepEqual(calls, [false, true]);
    }
  });
}

test('2F failure cuts off ACK before abort callbacks', async t => {
  const ready = Promise.withResolvers(), offered = Promise.withResolvers();
  const done = Promise.withResolvers(), ack = Promise.withResolvers();
  const { ctx, agent } = await harness(t, () => {
    ready.resolve();
    return { done: done.promise, steer() { offered.resolve(); return ack.promise; } };
  });
  ctx.externalAgents.registerTurnContributor({ prepare({ signal }) {
    signal.addEventListener('abort', () => ack.resolve(true), { once: true });
  } });
  agent.followup(user('A'));
  await ready.promise;
  agent.steer(user('X'));
  await offered.promise;
  done.reject(new Error('driver exited'));
  await agent.whenIdle();
  assert.deepEqual(agent.inbox.nextStep.map(message => message.content[0].text), ['X']);
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'user/message').length, 1);
});

for (const timing of ['send', 'send-cancel', 'cancel-send', 'cancel-on-insert']) {
  test('2F preparation cleanup wake: ' + timing, async t => {
    const calls = [];
    let attempts = 0;
    const { ctx, agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      return { done: Promise.resolve() };
    });
    const cancel = () => agent.cancel({ kind: 'user' }, { keepInbox: true });
    if (timing === 'cancel-on-insert') ctx.on('agent/inbox/inserted', ({ message }) => {
      if (message.content[0].text === 'B') cancel();
    });
    ctx.externalAgents.registerTurnContributor({ prepare() {
      return () => {
        if (attempts !== 1) return;
        if (timing === 'cancel-send') cancel();
        agent.followup(user('B'));
        if (timing === 'send-cancel') cancel();
      };
    } });
    ctx.externalAgents.registerTurnContributor({ prepare() {
      if (++attempts === 1) throw new Error('prepare failed');
    } });
    agent.followup(user('A'));
    await agent.whenIdle();
    const cancelled = timing === 'send-cancel' || timing === 'cancel-on-insert';
    assert.deepEqual(calls, cancelled ? [] : ['A', 'B']);
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.content[0].text), cancelled ? ['A', 'B'] : []);
  });
}

test('2F invalid rewrite of valid input preserves the original without automatic retry', async t => {
  const calls = [];
  const { ctx, agent } = await harness(t, input => {
    calls.push(input.prompt);
    return { done: Promise.resolve() };
  });
  ctx.on('agent/pre-step', ({ messages }) => ({ kind: 'enter', messages: [
    { ...messages[0], content: [{ type: 'file', attachment: { name: 'missing' } }] },
  ] }));
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(calls, []);
  assert.deepEqual(agent.inbox.nextTurn.map(message => message.content[0].text), ['A']);
});

test('external admission: changed plan queues steer and rejects stale approval', async t => {
  const calls = [];
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  let plan = false;
  const { ctx, agent } = await harness(t, (input, sink) => {
    calls.push([input.prompt, input.planMode]);
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    ready.resolve(sink);
    return { done: done.promise, steer: text => calls.push(text) };
  });
  ctx.provide('planMode', { selectedActive: () => plan });
  ctx.provide('approval', { request: () => 'allowed-once' });
  agent.followup(user('A'));
  const sink = await ready.promise;
  plan = true;
  agent.steer(user('B'));
  await tick();
  const response = await sink.request({ kind: 'approval' });
  done.resolve();
  await agent.whenIdle();
  assert.equal(response.allow, false);
  assert.deepEqual(calls, [['A', false], ['B', true]]);
});

test('external admission: remove, requeue and live ACK settle the same RPC exactly once', async t => {
  const ready = Promise.withResolvers(), done = Promise.withResolvers(), offered = Promise.withResolvers();
  const { ctx, agent } = await harness(t, () => {
    ready.resolve();
    return { done: done.promise, steer() { offered.resolve(); return true; } };
  });
  const view = () => ctx.sessionProjections.stateOf(agent.session, 'admitting').view;
  const message = createUserMessage({ source: { kind: 'user', rpcId: 'rpc-live' },
    content: [{ type: 'text', text: 'live' }] });
  const settlements = () => view().settled.filter(entry => entry.id === message.id);
  agent.followup(user('first'));
  await ready.promise;
  try {
    agent.followup(message);
    agent.inbox.remove(message.id);
    assert.deepEqual(settlements().map(entry => entry.outcome), ['canceled']);
    agent.steer(message);
    assert.deepEqual(settlements(), []);
    await offered.promise;
  } finally {
    done.resolve();
  }
  await agent.whenIdle();
  const event = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === message.id);
  assert.ok(event);
  assert.deepEqual(view().admitting, []);
  assert.deepEqual(settlements(), [{ id: message.id, rpcId: 'rpc-live', outcome: 'committed', seq: event.seq }]);
});

test('external admission: ordered attachment references, atomic admission and image-only live input', async t => {
  const calls = [];
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const { ctx, agent } = await harness(t, (input, sink) => {
    calls.push([input.prompt, input.attachments]);
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    ready.resolve();
    return { done: done.promise, steer: (...args) => { calls.push(args); } };
  }, true, { inputModalities: ['text', 'image'] });
  let admitted;
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start') admitted = session.snapshotEvents().some(item => item.type === 'user/message');
  });
  const image = { type: 'image', attachment: { savedPath: '/tmp/image.png' } };
  const msg = content => createUserMessage({ source: { kind: 'user' }, content });
  agent.followup(msg([{ type: 'text', text: '  start' }, image, { type: 'file', attachment: { savedPath: '/tmp/file' } }, { type: 'text', text: 'end  ' }]));
  await ready.promise;
  agent.steer(msg([image]));
  await tick();
  done.resolve();
  await agent.whenIdle();
  assert.equal(admitted, true);
  assert.match(calls[0][0], /^  start\n\n\[Image 1\]\n\n\[File: .*\]\n\nend  $/);
  assert.deepEqual(calls[1].slice(0, 2), ['', calls[0][1]]);
  assert.deepEqual(calls[1][2], [{ kind: 'user', text: '', attachments: calls[0][1] }]);
});

test('legacy binding cannot claim a later turn or a future sequence', () => {
  const session = { snapshotEvents: () => [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1 } },
    { seq: 2, type: 'plugin:dsh-external-agents/cli-binding' },
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'turn/end', data: { turn: 2 } },
  ] };
  const watermark = data => resolveBindingWatermarkSeq(session, { recordSeq: 2, ...data });
  assert.equal(watermark({}), 2);
  assert.equal(watermark({ syncedUpToTurn: 1 }), 1);
  assert.equal(watermark({ syncedUpToSeq: 99 }), -1);
  assert.equal(watermark({ unconfirmed: true }), -1);
});

test('external history: next-step work stays in the same host turn', async t => {
  const { agent } = await harness(t, (input, sink) => {
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    if (input.prompt === 'A') {
      sink.emit({ type: 'activity', kind: 'tool', id: 'one', activityStatus: 'completed' });
      agent.inject(user('SECOND_STEP'));
    }
    sink.emit({ type: 'text_delta', text: 'ok' });
    return { done: Promise.resolve() };
  });
  agent.followup(user('A'));
  await agent.whenIdle();
  const history = executeSessionHistoryTool(agent.session, { toTurn: 1 }).content[0].text;
  assert.match(history, /SECOND_STEP/);
  assert.match(history, /1\/1 turns/);
  assert.match(buildHandoffSummary(agent.session), /User: A[\s\S]*Assistant: ok[\s\S]*User: SECOND_STEP[\s\S]*Assistant: ok/);
});

test('external history: exact seq excludes long earlier output in the same turn', async t => {
  const { agent } = await harness(t, (input, sink) => {
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    if (input.prompt === 'A') agent.inject(user('SECOND_STEP'));
    sink.emit({ type: 'text_delta', text: input.prompt === 'A' ? 'x'.repeat(66000) : 'TAIL' });
    return { done: Promise.resolve() };
  });
  agent.followup(user('A'));
  await agent.whenIdle();
  const { seq } = agent.session.snapshotEvents().find(event =>
    event.type === 'user/message' && event.data.content[0].text === 'SECOND_STEP');
  const history = executeSessionHistoryTool(agent.session, {
    fromSeq: seq, toSeq: seq, maxChars: 64000, includeToolResults: false,
  }).content[0].text;
  assert.ok(history.includes('SECOND_STEP'));
  assert.ok(history.includes(`Turn 1 (seq ${seq}..${seq})`));
  assert.doesNotMatch(history, /xxx|TAIL|truncated/);
});

test('external history: returning to an engine uses its own checkpoint', async t => {
  const calls = [];
  const startTurn = (input, sink) => {
    calls.push(input);
    sink.emit({ type: 'session_bound', sessionId: calls.length === 2 ? 'other-thread' : 'probe-thread' });
    sink.emit({ type: 'text_delta', text: 'ok' });
    return { done: Promise.resolve() };
  };
  const { ctx, agent } = await harness(t, startTurn);
  ctx.externalAgents.registerDriver({ contractVersion: 1, id: 'other', provider: { id: 'other', displayName: 'Other' },
    initialModels: [{ id: 'default', name: 'Default' }], startTurn });
  for (const [provider, text] of [['probe', 'FIRST'], ['other', 'SECOND'], ['probe', 'THIRD']]) {
    agent.model.select({ provider, model: 'default' });
    agent.followup(user(text));
    await agent.whenIdle();
  }
  assert.deepEqual(calls.map(input => input.externalSessionId), [undefined, undefined, 'probe-thread']);
  assert.match(calls[2].prompt, /SECOND/);
  assert.doesNotMatch(calls[2].prompt, /FIRST/);
});

test('external output: one result per ID, failure inference and unfinished tools', async t => {
  const { agent } = await harness(t, (_, sink) => {
    for (const status of ['failed', 'declined', 'interrupted', 'completed', 'completed', 'running']) {
      sink.emit({ type: 'activity', kind: 'tool', id: status, activityStatus: status });
    }
    return { done: Promise.resolve() };
  });
  agent.followup(user('A'));
  await agent.whenIdle();
  const results = agent.session.snapshotEvents().filter(event => event.type === 'tool/result');
  assert.deepEqual(results.map(event => event.data.message.isError), [true, true, true, false, true]);
  assert.doesNotMatch(results.at(-1).data.message.content[0].text, /Completed/);
});

test('external output: interleaved frames settle in their starting step, including replacements and plans', async t => {
  const frames = [];
  const { ctx, agent } = await harness(t, (_, sink) => {
    sink.emit({ type: 'activity', id: 'plan', kind: 'plan', activityStatus: 'reported', detail: 'PLAN_MARKER' });
    sink.emit({ type: 'activity', id: 'tool', kind: 'tool', activityStatus: 'running' });
    sink.emit({ type: 'text_delta', itemId: 'draft', text: 'draft' });
    sink.emit({ type: 'text_delta', itemId: 'draft', text: 'final', replace: true });
    sink.emit({ type: 'activity', id: 'tool', kind: 'tool', activityStatus: 'completed' });
    sink.emit({ type: 'text_delta', text: 'end' });
    return { done: Promise.resolve() };
  });
  ctx.on('agent/assistant-stream', ({ frame }) => frames.push(frame));
  agent.followup(user('A'));
  await agent.whenIdle();
  const events = agent.session.snapshotEvents();
  const messages = events.filter(event => event.type === 'assistant/message');
  const texts = messages.flatMap(event => event.data.message.content.map(block => block.text)).filter(Boolean);
  assert.match(texts.join(''), /PLAN_MARKER/);
  assert.deepEqual(texts.slice(-2), ['final', 'end']);
  assert.equal(events.filter(event => event.type === 'tool/call').length, 1);
  for (const frame of frames.filter(frame => frame.type === 'end')) {
    const start = frames.find(item => item.type === 'start' && item.attemptId === frame.attemptId);
    assert.equal(events[frame.outcome.seq].data.step, start.step);
  }
});

for (const mode of ['parallel', 'split', 'tail', 'usage-only']) {
  test('external output: official token projection ' + mode, async t => {
    const { ctx, agent } = await harness(t, (_, sink) => {
      const activity = (id, activityStatus) => sink.emit({ type: 'activity', kind: 'tool', id, activityStatus });
      const usage = () => sink.emit({ type: 'usage', inputTokens: 12, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 3 });
      if (mode !== 'tail') usage();
      if (mode !== 'usage-only') {
        activity('a', 'running');
        if (mode === 'parallel') activity('b', 'running');
        activity('a', 'completed');
        if (mode === 'parallel') activity('b', 'completed');
      }
      if (mode === 'tail') usage();
      if (mode === 'split') sink.emit({ type: 'text_delta', text: 'end' });
      return { done: Promise.resolve() };
    });
    await ctx.plugin(TokenMeter, {});
    agent.followup(user('A'));
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
    assert.deepEqual(ctx.sessionProjections.stateOf(agent.session, 'tokenUsage').totals, {
      uncachedInputTokens: 12, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 3,
    });
  });
}

test('semantic delivery: repeated switches deliver only the missing suffix for each engine', async t => {
  const calls = [];
  const driver = id => (input, sink) => {
    calls.push({ id, thread: input.externalSessionId, markers: input.prompt.match(/(?:REQ|ANS)\d+/g) });
    sink.emit({ type: 'session_bound', sessionId: `thread-${id}` });
    sink.emit({ type: 'text_delta', text: `ANS${calls.length}` });
    return { done: Promise.resolve() };
  };
  const { ctx, agent } = await harness(t, driver('probe'));
  for (const id of ['second', 'third']) {
    ctx.externalAgents.registerDriver({ contractVersion: 1, id, provider: { id, displayName: id }, startTurn: driver(id) });
  }
  const history = [];
  const offsets = new Map();
  for (const id of ['probe', 'second', 'third', 'second', 'probe', 'third', 'third', 'probe', 'second']) {
    const index = history.length / 2 + 1;
    agent.model.select({ provider: id, model: 'default' });
    agent.followup(user(`REQ${index}`));
    await agent.whenIdle();
    assert.equal(calls.length, index);
    assert.deepEqual(calls.at(-1), { id, thread: offsets.has(id) ? `thread-${id}` : undefined,
      markers: [...history.slice(offsets.get(id) ?? 0), `REQ${index}`] });
    history.push(`REQ${index}`, `ANS${index}`);
    offsets.set(id, history.length);
  }
});

for (const fault of ['exit', 'invalid-json', 'timeout']) {
  test(`fault recovery: Codex ${fault} then reopen persisted session`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'hybrid-recovery-'));
    const binaryPath = join(root, 'cli.mjs');
    const record = join(root, 'requests');
    writeFileSync(binaryPath, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = msg => console.log(JSON.stringify(msg));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync('requests', line + '\\n');
  if (method !== 'turn/start') return send({ id, result: { thread: { id: 'original' } } });
  const index = readFileSync('requests', 'utf8').trim().split('\\n').map(JSON.parse)
    .filter(request => request.method === 'turn/start').length;
  if (index === 2 && '${fault}' === 'timeout') return writeFileSync('stalled', '');
  send({ id, result: { turn: { id: 'turn-' + index } } });
  if (index === 2) {
    if ('${fault}' === 'invalid-json') return console.log('bad-json');
    send({ method: 'item/agentMessage/delta', params: { delta: 'PARTIAL71', itemId: 'reply' } });
    process.exitCode = 7;
    return process.stdin.destroy();
  }
  send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
});`, { mode: 0o755 });
    const driver = createCodexDriver({ binaryPath });
    const start = (input, sink) => driver.startTurn(input, sink);
    let ctx = await probeContext(root, start, false, {});
    t.after(async () => {
      await ctx.fiber.dispose();
      rmSync(root, { recursive: true, force: true });
    });
    const requests = method => readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(request => request.method === method).map(request => request.params);
    const sessionId = 'recovery';
    const handle = await ctx.agents.create({ sessionId, agentOptions: { provider: 'probe', model: 'default' }, meta: { cwd: root } });
    const { agent } = handle;
    agent.followup(user('BASE70'));
    await agent.whenIdle();
    const watermark = readCliBinding(agent.session).syncedUpToSeq;
    if (fault === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    agent.followup(user('WORK71'));
    if (fault === 'timeout') {
      const stalled = join(root, 'stalled');
      for (let retry = 0; retry < 400 && !existsSync(stalled); retry++) await delay(10);
      assert.ok(existsSync(stalled));
      t.mock.timers.tick(30_000);
    }
    await agent.whenIdle();
    if (fault === 'timeout') t.mock.timers.reset();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
    assert.equal(requests('turn/start').length, 2);
    const failed = readCliBinding(agent.session);
    assert.equal(failed.unconfirmed, true);
    assert.equal(failed.syncedUpToSeq, watermark);
    await handle.dispose();
    await ctx.fiber.dispose();
    ctx = await probeContext(root, start, false, {});
    const restored = await ctx.agents.resume({ resumeSessionId: sessionId });
    await restored.agent.whenIdle();
    assert.deepEqual(readCliBinding(restored.agent.session), failed);
    assert.equal(restored.agent.inbox.hasPending, false);
    assert.equal(requests('turn/start').length, 2);
    restored.agent.followup(user('INSPECT72'));
    await restored.agent.whenIdle();
    assert.equal(requests('thread/start').length, 1);
    assert.deepEqual(requests('thread/resume').map(params => params.threadId), ['original', 'original']);
    const turns = requests('turn/start');
    assert.equal(turns.length, 3);
    const inputTexts = turns[2].input.filter(block => block.type === 'text').map(block => block.text);
    const combinedPrompt = inputTexts.join('\n\n');
    assert.deepEqual(combinedPrompt.match(/BASE70|WORK71|INSPECT72/g), ['WORK71', 'INSPECT72']);
    if (fault === 'exit') assert.match(combinedPrompt, /PARTIAL71/);
    assert.equal(inputTexts.at(-1), 'INSPECT72');
    const confirmed = readCliBinding(restored.agent.session);
    assert.ok(!confirmed.unconfirmed && confirmed.syncedUpToSeq > watermark);
    assert.equal(confirmed.externalTurnId, 'turn-3');
    await restored.dispose();
  });
}

test('fault recovery: interrupted host log after dispatch never requeues the started request', async t => {
  const ready = Promise.withResolvers();
  const calls = [];
  const start = (input, sink) => {
    calls.push(input);
    sink.emit({ type: 'session_bound', sessionId: 'original' });
    if (calls.length !== 2) return { done: Promise.resolve() };
    sink.emit({ type: 'turn_bound', turnId: 'in-flight' });
    sink.emit({ type: 'activity', id: 'saved', toolName: 'save_file', activityStatus: 'completed', detail: 'SAVED71' });
    ready.resolve();
    return { done: new Promise(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true })) };
  };
  const { agent } = await harness(t, start);
  agent.followup(user('BASE70'));
  await agent.whenIdle();
  const watermark = readCliBinding(agent.session).syncedUpToSeq;
  agent.followup(user('WORK71'));
  await ready.promise;
  const seed = agent.session.snapshotEvents();
  agent.cancel({ kind: 'user' });
  await agent.whenIdle();
  const root = mkdtempSync(join(tmpdir(), 'hybrid-interrupted-'));
  const ctx = await probeContext(root, start, false, {});
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const data = await ctx.sessionData.create(agent.session.id, { cwd: root }, { seed });
  await data.flush();
  await data.close();
  const restored = await ctx.agents.resume({ resumeSessionId: agent.session.id });
  const binding = readCliBinding(restored.agent.session);
  assert.equal(binding.unconfirmed, true);
  assert.equal(binding.syncedUpToSeq, watermark);
  assert.equal(restored.agent.inbox.hasPending, false);
  assert.equal(calls.length, 2);
  restored.agent.followup(user('INSPECT72'));
  await restored.agent.whenIdle();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].externalSessionId, 'original');
  assert.deepEqual(calls[2].prompt.match(/BASE70|WORK71|SAVED71|INSPECT72/g), ['WORK71', 'SAVED71', 'INSPECT72']);
  assert.match(calls[2].prompt, /Current user request:\nINSPECT72$/);
  await restored.dispose();
});

for (const outcome of ['cancel', 'failure']) {
  test(`semantic delivery: ${outcome} after partial work preserves evidence without replay`, async t => {
    const ready = Promise.withResolvers();
    const calls = [];
    const { ctx, agent, handle } = await harness(t, (input, sink) => {
      calls.push(input);
      sink.emit({ type: 'session_bound', sessionId: 'original' });
      if (calls.length !== 2) return { done: Promise.resolve() };
      sink.emit({ type: 'activity', id: 'saved', toolName: 'save_file', activityStatus: 'completed', detail: 'SAVED71' });
      sink.emit({ type: 'activity', id: 'pending', toolName: 'verify_file', activityStatus: 'running' });
      ready.resolve();
      return { done: outcome === 'failure' ? Promise.reject(new Error('disconnect')) : new Promise(resolve => {
        input.signal.addEventListener('abort', () => resolve(), { once: true });
      }) };
    });
    agent.followup(user('BASE70'));
    await agent.whenIdle();
    const watermark = readCliBinding(agent.session).syncedUpToSeq;
    agent.followup(user('WORK71'));
    await ready.promise;
    if (outcome === 'cancel') agent.cancel({ kind: 'user' });
    await agent.whenIdle();
    assert.equal(calls.length, 2);
    assert.equal(readCliBinding(agent.session).syncedUpToSeq, watermark);
    await handle.dispose();
    const restored = await ctx.agents.resume({ resumeSessionId: 'probe-session' });
    restored.agent.followup(user('INSPECT72'));
    await restored.agent.whenIdle();
    assert.equal(calls.length, 3);
    const { prompt } = calls[2];
    assert.deepEqual(prompt.match(/BASE70|WORK71|SAVED71|INSPECT72/g), ['WORK71', 'SAVED71', 'INSPECT72']);
    assert.match(prompt, /verify_file \((?:unknown|error|incomplete)\)/);
    assert.match(prompt, /Current user request:\nINSPECT72$/);
    await restored.dispose();
  });
}

test('external history: preserve sequences, failed tool identity and unconfirmed input on reload', async t => {
  const inputs = [];
  const { ctx, agent, handle } = await harness(t, (input, sink) => {
    inputs.push(input);
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    if (inputs.length === 2) throw new Error('not accepted');
    sink.emit({ type: 'turn_bound', turnId: 'T' });
    sink.emit({ type: 'activity', id: 'task', toolName: 'check', activityStatus: 'failed', isError: true, detail: 'bad' });
    return { done: Promise.resolve() };
  });
  agent.followup(user('FIRST'));
  await agent.whenIdle();
  const seq = agent.session.snapshotEvents().find(event => event.type === 'user/message').seq;
  const text = executeSessionHistoryTool(agent.session, { fromSeq: seq }).content[0].text;
  assert.match(text, /ToolResult \(ext_1_1_task, error\)/);
  assert.match(buildHandoffSummary(agent.session), /check \(error\)/);
  const watermark = readCliBinding(agent.session).syncedUpToSeq;
  agent.followup(user('UNCONFIRMED'));
  await agent.whenIdle();
  assert.equal(readCliBinding(agent.session).syncedUpToSeq, watermark);
  await handle.dispose();
  const restored = await ctx.agents.resume({ resumeSessionId: 'probe-session' });
  restored.agent.followup(user('NEXT'));
  await restored.agent.whenIdle();
  assert.match(inputs.at(-1).prompt, /UNCONFIRMED/);
  assert.doesNotMatch(inputs.at(-1).prompt, /FIRST/);
  assert.equal(inputs.at(-1).externalSessionId, 'S');
  await restored.dispose();
});

test('external history: checkpoints never pair a new session with a previous turn', async t => {
  const checkpoints = [];
  const { agent } = await harness(t, (_, sink) => {
    for (const event of [{ type: 'turn_bound', turnId: 'T1' }, { type: 'session_bound', sessionId: 'S1' },
      { type: 'session_bound', sessionId: 'S2' }, { type: 'turn_bound', turnId: 'T2' }]) {
      sink.emit(event);
      checkpoints.push(readCliBinding(agent.session)?.externalTurnId);
    }
    return { done: Promise.resolve() };
  });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(checkpoints, [undefined, 'T1', undefined, 'T2']);
});

test('external history: a resumed turn can bind before a replacement session', async t => {
  const { agent } = await harness(t, (input, sink) => {
    if (input.externalSessionId) {
      sink.emit({ type: 'turn_bound', turnId: 'T2' });
      assert.notEqual(readCliBinding(agent.session).externalTurnId, 'T2');
      sink.emit({ type: 'session_bound', sessionId: 'S2' });
    } else sink.emit({ type: 'session_bound', sessionId: 'S1', turnId: 'T1' });
    return { done: Promise.resolve() };
  });
  for (const text of ['A', 'B']) {
    agent.followup(user(text));
    await agent.whenIdle();
  }
  const binding = readCliBinding(agent.session);
  assert.deepEqual([binding.externalSessionId, binding.externalTurnId], ['S2', 'T2']);
});

for (const binding of ['parent', 'child-thread']) {
  test('2F fork identity on failure: ' + binding, async t => {
    const calls = [];
    const { ctx, agent } = await harness(t, (input, sink) => {
      calls.push(input);
      if (calls.length === 1) sink.emit({ type: 'session_bound', sessionId: 'parent', turnId: 'T' });
      if (calls.length === 2) {
        sink.emit({ type: 'session_bound', sessionId: binding });
        if (binding === 'parent') sink.emit({ type: 'text_delta', text: 'partial' });
        return { done: Promise.reject(new Error('disconnected')) };
      }
      return { done: Promise.resolve() };
    }, true, { fork: true, forkAtTurn: true });
    agent.followup(user('A'));
    await agent.whenIdle();
    const data = await agent.session.readonlyView().fork('child', { at: agent.session.snapshotEvents().at(-1).seq });
    const child = await ctx.agents.createFromData(data, { mode: 'create', agentOptions: { provider: 'probe', model: 'default' } });
    child.agent.followup(user('B'));
    await child.agent.whenIdle();
    assert.equal(calls[1].forkFromSessionId, 'parent');
    await child.dispose();
    const restored = await ctx.agents.resume({ resumeSessionId: 'child' });
    restored.agent.followup(user('C'));
    await restored.agent.whenIdle();
    assert.equal(calls[2].externalSessionId, binding === 'parent' ? undefined : binding);
    assert.match(calls[2].prompt, /User: B/);
    assert.doesNotMatch(calls[2].prompt, /User: A/);
    await restored.dispose();
  });
}

test('external history: failed fork after output retains the child thread', async t => {
  const calls = [];
  const { ctx, agent } = await harness(t, (input, sink) => {
    calls.push(input);
    if (calls.length === 1) sink.emit({ type: 'session_bound', sessionId: 'parent', turnId: 'T' });
    else sink.emit({ type: 'session_bound', sessionId: 'child-thread' });
    sink.emit({ type: 'text_delta', text: 'partial' });
    return { done: calls.length === 2 ? Promise.reject(new Error('failed')) : Promise.resolve() };
  }, true, { fork: true, forkAtTurn: true });
  agent.followup(user('A'));
  await agent.whenIdle();
  const data = await agent.session.readonlyView().fork('child', { at: agent.session.snapshotEvents().at(-1).seq });
  const { agent: child } = await ctx.agents.createFromData(data, { mode: 'create', agentOptions: { provider: 'probe', model: 'default' } });
  child.followup(user('B'));
  await child.whenIdle();
  assert.equal(calls[1].forkFromSessionId, 'parent');
  assert.equal(readCliBinding(child.session).unconfirmed, true);
  child.followup(user('C'));
  await child.whenIdle();
  assert.equal(calls[2].externalSessionId, 'child-thread');
  assert.equal(calls[2].forkFromSessionId, undefined);
  assert.match(calls[2].prompt, /User: B/);
  assert.doesNotMatch(calls[2].prompt, /User: A/);
});

test('external attempt: close sink before draining live ACK', async t => {
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const offered = Promise.withResolvers();
  const { ctx, agent } = await harness(t, (_, sink) => {
    ready.resolve(sink);
    return { done: done.promise, steer() { offered.resolve(); return ack.promise; } };
  });
  ctx.provide('approval', { request: () => 'allowed-once' });
  agent.followup(user('A'));
  const sink = await ready.promise;
  agent.steer(user('B'));
  await offered.promise;
  done.resolve();
  await tick();
  sink.emit({ type: 'text_delta', text: 'late-output' });
  const approval = await sink.request({ kind: 'approval' });
  ack.resolve(true);
  await agent.whenIdle();
  assert.equal(approval.allow, false);
  assert.doesNotMatch(JSON.stringify(agent.session.snapshotEvents()), /late-output/);
  assert.equal(agent.inbox.hasPending, false);
});

for (const failure of ['missing', 'unknown', 'started', 'wrong-code', 'bound', 'preparation', 'retry', 'identified']) {
  test('semantic continuity: resume failure ' + failure, async t => {
    const calls = [];
    const { ctx, agent } = await harness(t, (input, sink) => {
      calls.push(input);
      if (calls.length === 2) {
        if (failure === 'retry') sink.emit({ type: 'notice', text: 'API retry' });
        if (['preparation', 'started', 'identified'].includes(failure)) {
          sink.emit({ type: 'notice', phase: 'preparation', text: 'Unsupported capability',
            ...(failure === 'identified' ? { turnId: 'active' } : {}) });
        }
        if (failure === 'started') sink.emit({ type: 'text_delta', text: 'partial' });
        if (failure === 'bound') sink.emit({ type: 'session_bound', sessionId: 'old' });
        const error = new Error('missing thread');
        if (failure !== 'unknown') error.code = failure === 'wrong-code' ? 'EXTERNAL_FORK_UNAVAILABLE' : 'EXTERNAL_RESUME_UNAVAILABLE';
        return { done: Promise.reject(error) };
      }
      sink.emit({ type: 'session_bound', sessionId: calls.length === 1 ? 'old' : 'replacement' });
      sink.emit({ type: 'text_delta', text: calls.length === 1 ? 'Artifact Z86' : 'ok' });
      return { done: Promise.resolve() };
    });
    ctx.externalAgents.registerDriver({ contractVersion: 1, id: 'other', provider: { id: 'other', displayName: 'Other' },
      startTurn(input, sink) {
        sink.emit({ type: 'text_delta', text: 'Use Rust instead' });
        return { done: Promise.resolve() };
      } });
    for (const [provider, text] of [['probe', 'Alpha71 Python'], ['other', 'Rename to Beta39'], ['probe', 'Implement Q24']]) {
      agent.model.select({ provider, model: 'default' });
      agent.followup(user(text));
      await agent.whenIdle();
    }
    assert.equal(calls[1].externalSessionId, 'old');
    const facts = input => input.prompt.match(/Alpha71|Python|Z86|Beta39|Rust|Q24/g);
    assert.deepEqual(facts(calls[1]), ['Beta39', 'Rust', 'Q24']);
    if (failure !== 'missing' && failure !== 'preparation') {
      assert.equal(calls.length, 2);
      assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
      return;
    }
    assert.equal(calls.length, 3);
    assert.equal(calls[2].externalSessionId, undefined);
    assert.deepEqual(facts(calls[2]), ['Alpha71', 'Python', 'Z86', 'Beta39', 'Rust', 'Q24']);
    assert.equal(agent.session.deriveMessages().filter(message => message.content[0]?.text === 'Implement Q24').length, 1);
    agent.followup(user('Continue'));
    await agent.whenIdle();
    assert.equal(calls[3].externalSessionId, 'replacement');
    assert.equal(facts(calls[3]), null);
  });
}

for (const mode of ['unknown', 'tool', 'approval', 'usage', 'safe', 'preparation']) {
  test('external attempt: fork failure ' + mode, async t => {
    let stale;
    const calls = [];
    const { ctx, agent } = await harness(t, (input, sink) => {
      calls.push(input);
      if (input.forkFromSessionId) {
        stale = sink;
        if (mode === 'tool') sink.emit({ type: 'activity', id: 'one', kind: 'tool', activityStatus: 'completed' });
        if (mode === 'approval') void sink.request({ kind: 'approval' });
        if (mode === 'usage') sink.emit({ type: 'usage', inputTokens: 99 });
        if (mode === 'preparation' || mode === 'usage') sink.emit({ type: 'notice', phase: 'preparation', text: 'Setup' });
        const error = new Error('fork failed');
        if (mode !== 'unknown') error.code = 'EXTERNAL_FORK_UNAVAILABLE';
        return { done: Promise.reject(error) };
      }
      stale?.emit({ type: 'text_delta', text: 'stale-output' });
      sink.emit({ type: 'session_bound', sessionId: stale ? 'child' : 'parent', turnId: 'T' });
      sink.emit({ type: 'text_delta', text: 'ok' });
      return { done: Promise.resolve() };
    }, true, { fork: true, forkAtTurn: true });
    agent.followup(user('A'));
    await agent.whenIdle();
    const data = await agent.session.readonlyView().fork('child', { at: agent.session.snapshotEvents().at(-1).seq });
    const child = await ctx.agents.createFromData(data, { mode: 'create', agentOptions: { provider: 'probe', model: 'default' } });
    child.agent.followup(user('BRANCH'));
    await child.agent.whenIdle();
    const events = child.agent.session.snapshotEvents();
    const safe = mode === 'safe' || mode === 'preparation';
    assert.equal(calls.length, safe ? 3 : 2);
    assert.equal(events.at(-1).data.reason.kind, safe ? 'completed' : 'error');
    assert.doesNotMatch(JSON.stringify(events), /stale-output/);
    if (safe) assert.equal(calls.at(-1).prompt.match(/BRANCH/g).length, 1);
    await child.dispose();
  });
}

test('external attempt: failed preparation restores unstarted input without a retry loop', async t => {
  const calls = [];
  const { ctx, agent } = await harness(t, () => { throw new Error('unexpected dispatch'); });
  for (const id of [1, 2, 3]) ctx.externalAgents.registerTurnContributor({ prepare() {
    calls.push(id);
    if (id === 3) throw new Error('prepare failed');
    return () => calls.push(-id);
  } });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(calls, [1, 2, 3, -2, -1]);
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'A');
});

test('live admission: standalone execution does not require the Loop route', async () => {
  const message = user('standalone');
  const acknowledged = [];
  const { live } = executionHost({
    turn: 1,
    selection: { provider: 'probe', model: 'default' },
    agent: {
      phase: { step: 1 },
      inbox: { nextStep: [message], acknowledgeLive: (...args) => acknowledged.push(args) },
    },
    dispatch: { waterfall: (_name, _input, next) => next() },
  });
  assert.equal(await live.admit(message, new AbortController().signal, () => true), true);
  live.acknowledge(message);
  assert.deepEqual(acknowledged, [[message, 1]]);
});

for (const mode of ['pass', 'switch', 'reject', 'policy', 'decline', 'edit', 'finish', 'series', 'error']) {
  test('live admission: ' + mode, async t => {
    const calls = [], offers = [], selections = [];
    const ready = Promise.withResolvers(), done = Promise.withResolvers(), gate = Promise.withResolvers();
    let plan = false;
    const { ctx, agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      ready.resolve();
      return { done: done.promise, steer(text) { offers.push(text); return mode !== 'decline'; } };
    });
    ctx.provide('planMode', { selectedActive: () => plan });
    ctx.externalAgents.registerDriver({ contractVersion: 1, id: 'other', provider: { id: 'other', displayName: 'Other' },
      initialModels: [{ id: 'default', name: 'Default' }], startTurn() { assert.fail('pending engine ran'); } });
    ctx.on('agent/pre-step', async ({ messages, modelSelection }, next) => {
      if (messages[0]?.content[0].text === 'B') {
        selections.push(modelSelection.provider);
        await gate.promise;
        if (mode === 'reject') return { kind: 'reject' };
        if (mode === 'error') throw new Error('admission failed');
        if (mode === 'series') return { kind: 'enter', messages, startsRequestSeries: true };
      }
      return next();
    });
    agent.followup(user('A'));
    await ready.promise;
    if (mode === 'switch') agent.model.select({ provider: 'other', model: 'default' });
    const pending = user('B');
    agent.followup(pending);
    agent.inbox.remove(pending.id);
    agent.steer(pending);
    await tick();
    const before = [...selections];
    assert.deepEqual(offers, []);
    if (mode === 'policy') plan = true;
    if (mode === 'edit') agent.inbox.replace(pending.id, { ...user('C'), id: pending.id });
    if (mode === 'finish') { done.resolve(); await tick(); }
    gate.resolve();
    await tick();
    done.resolve();
    await agent.whenIdle();
    assert.deepEqual(before, ['probe']);
    if (mode !== 'policy' && mode !== 'finish') assert.deepEqual(selections, ['probe']);
    if (mode === 'error') {
      assert.deepEqual(offers, []);
      assert.deepEqual(calls, ['A']);
      assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
      assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [pending.id]);
      return;
    }
    const live = mode === 'pass' || mode === 'switch';
    assert.deepEqual(offers, live || mode === 'decline' ? ['B'] : []);
    assert.deepEqual(calls, live || mode === 'reject' ? ['A'] : ['A', mode === 'edit' ? 'C' : 'B']);
    const events = agent.session.snapshotEvents();
    assert.equal(events.at(-1).data.reason.kind, mode === 'reject' ? 'blocked' : 'completed');
    assert.equal(events.filter(event => event.type === 'agent/inbox/spliced' && event.data.live).length, Number(live));
    assert.equal(events.filter(event => event.type === 'user/message' && event.data.id === pending.id).length, Number(mode !== 'reject'));
  });
}

test('external admission: pre-step owns live edits', async t => {
  const seen = [];
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const { ctx, agent } = await harness(t, (input, sink) => {
    seen.push(input.prompt);
    sink.emit({ type: 'session_bound', sessionId: 'thread' });
    ready.resolve();
    return { done: done.promise, steer: text => seen.push(text) };
  });
  let edits = 0;
  ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.content[0].text === 'B' && ++edits === 1
    ? { kind: 'enter', messages: [user('  edited  ')] } : next());
  agent.followup(user('A'));
  await ready.promise;
  agent.steer(user('B'));
  await tick();
  done.resolve();
  await agent.whenIdle();
  assert.deepEqual(seen, ['A', '  edited  ']);
  assert.equal(edits, 1);
});

test('external admission: policy change during preparation precedes admission', async t => {
  let plan = false;
  const calls = [];
  const { ctx, agent } = await harness(t, input => {
    calls.push([input.prompt, input.planMode]);
    return { done: Promise.resolve() };
  });
  ctx.provide('planMode', { selectedActive: () => plan });
  ctx.externalAgents.registerTurnContributor({ prepare() { plan = true; } });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(calls, [['A', true]]);
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'user/message').length, 1);
});

test('external admission: unresolved and unsupported images never silently dispatch', async t => {
  const calls = [];
  const { agent } = await harness(t, input => { calls.push(input); return { done: Promise.resolve() }; });
  for (const attachment of [{ name: 'missing.png' }, { savedPath: '/tmp/image.png' }]) {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment }] });
    agent.followup(message);
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
    assert.equal(agent.inbox.hasPending, false);
  }
  assert.equal(calls.length, 0);
  agent.followup(user('valid'));
  await agent.whenIdle();
  assert.deepEqual(calls.map(input => input.prompt), ['valid']);
});

async function mixedAttachmentAdmission(t, rewrite) {
  const calls = [];
  const { ctx, agent } = await harness(t, (input, sink) => {
    sink.emit({ type: 'session_bound', sessionId: 'thread' });
    calls.push(input.prompt);
    if (calls.length === 1) {
      agent.inject(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'file', attachment: { name: 'missing' } }] }));
      agent.inject(user('valid'));
      agent.followup(user('later'));
    }
    return { done: Promise.resolve() };
  });
  if (rewrite) ctx.on('agent/pre-step', ({ messages }, next) => messages[0]?.content[0].type === 'file'
    ? { kind: 'enter', messages: [createUserMessage({ source: { kind: 'user' }, content: messages[0].content }), ...messages.slice(1)] }
    : next());
  agent.followup(user('first'));
  await agent.whenIdle();
  assert.deepEqual(calls, ['first', 'valid', 'later']);
  assert.equal(agent.inbox.hasPending, false);
}

for (const rewrite of [false, true]) {
  test('external admission: one bad attachment does not discard other queued messages, rewrite=' + rewrite,
    t => mixedAttachmentAdmission(t, rewrite));
}

test('external admission: second policy drift wakes a new send during scope abort', async t => {
  let count = 0;
  const calls = [];
  const { ctx, agent } = await harness(t, (input, sink) => {
    calls.push(input.prompt);
    sink.emit({ type: 'session_bound', sessionId: 'S' });
    return { done: Promise.resolve() };
  });
  ctx.provide('planMode', { selectedActive: () => count === 1 });
  ctx.externalAgents.registerTurnContributor({ prepare({ signal }) {
    if (++count === 2) signal.addEventListener('abort', () => agent.followup(user('B')), { once: true });
  } });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.deepEqual(calls, ['A', 'B']);
  assert.equal(agent.inbox.hasPending, false);
});

test('external admission: unstable policy stops after one reprepare without consuming input', async t => {
  let count = 0;
  const { ctx, agent } = await harness(t, () => { throw new Error('unexpected dispatch'); });
  ctx.provide('planMode', { selectedActive: () => count % 2 === 1 });
  ctx.externalAgents.registerTurnContributor({ prepare() { count++; } });
  agent.followup(user('A'));
  await agent.whenIdle();
  assert.equal(count, 2);
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'A');
  assert.equal(agent.session.snapshotEvents().some(event => event.type === 'step/start'), false);
});

for (const outcome of ['accept', 'decline', 'cancel']) {
  test('late steer acknowledgement after driver completion: ' + outcome, async t => {
    const done = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const ack = Promise.withResolvers(), offered = Promise.withResolvers();
    const calls = [];
    const { ctx, handle, agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'answer' });
      ready.resolve();
      return { done: done.promise, steer() { offered.resolve(); return ack.promise; } };
    });
    agent.followup(user('first'));
    await ready.promise;
    agent.steer(user('delayed'));
    await offered.promise;
    if (outcome !== 'cancel') agent.followup(user('next'));
    done.resolve();
    await tick();
    assert.equal(calls.length, 1);
    if (outcome === 'cancel') {
      agent.cancel({ kind: 'user' });
      await agent.whenIdle();
    }
    ack.resolve(outcome !== 'decline');
    await agent.whenIdle();
    await tick();
    const log = agent.session.snapshotEvents();
    const messages = log.filter(e => e.type === 'user/message' && e.data.content[0].text === 'delayed');
    assert.equal(messages.length, outcome === 'cancel' ? 0 : 1);
    const end = log.find(e => e.type === 'turn/end');
    assert.equal(end.data.reason.kind, outcome === 'cancel' ? 'aborted' : 'completed');
    if (outcome !== 'cancel') {
      assert.ok(messages[0].seq < end.seq);
      const steps = log.filter(e => e.type === 'step/start' && e.data.turn === 1);
      assert.equal(steps.length, outcome === 'accept' ? 1 : 2);
    }
    assert.deepEqual(calls, outcome === 'accept' ? ['first', 'next']
      : outcome === 'decline' ? ['first', 'delayed', 'next'] : ['first']);
    await handle.dispose();
    const restored = await ctx.agents.resume({ resumeSessionId: 'probe-session' });
    assert.equal(restored.agent.inbox.hasPending, false);
    await restored.dispose();
  });
}

test('turn-stopping injection runs once and drains the inbox', async t => {
  const calls = [];
  const { ctx, agent } = await harness(t, (input, sink) => {
    calls.push(input.prompt);
    sink.emit({ type: 'session_bound', sessionId: 'thread' });
    sink.emit({ type: 'text_delta', text: 'answer' });
    return { done: Promise.resolve() };
  });
  let stops = 0;
  ctx.on('agent/turn-stopping', () => {
    if (++stops === 1) agent.inject(user('injected'));
  });
  agent.followup(user('first'));
  await agent.whenIdle();
  assert.deepEqual(calls, ['first', 'injected']);
  assert.equal(stops, 2);
  assert.equal(agent.inbox.hasPending, false);
});

test('restore recovers a claim interrupted before step/start exactly once', async t => {
  const { ctx } = await harness(t, () => { throw new Error('unexpected dispatch'); });
  const id = 'interrupted-claim';
  const data = await ctx.sessionData.create(id);
  const session = Session.fromData(data, { mode: 'create' });
  const message = user('recover once');
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] });
  session.append('turn/start', { turn: 1 });
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  await data.flush();
  await data.close();
  const resumed = await ctx.agents.resume({ resumeSessionId: id });
  assert.deepEqual(resumed.agent.inbox.nextTurn.map(m => m.id), [message.id]);
  resumed.agent.inbox.remove(message.id);
  await resumed.dispose();
  const restored = await ctx.agents.resume({ resumeSessionId: id });
  assert.equal(restored.agent.inbox.hasPending, false);
  await restored.dispose();
});

test('external turn-stopping skips failed turns and defers to queued next-step input', async t => {
  const stopped = [];
  const { ctx, agent } = await harness(t, (input, sink) => {
    if (input.prompt === 'fail') throw new Error('driver failed');
    if (input.prompt === 'first') agent.inject(user('second'));
    sink.emit({ type: 'session_bound', sessionId: 'thread' });
    sink.emit({ type: 'text_delta', text: 'answer' });
    return { done: Promise.resolve() };
  });
  ctx.on('agent/turn-stopping', ({ turn }) => { stopped.push(turn); });
  agent.followup(user('first'));
  await agent.whenIdle();
  assert.deepEqual(stopped, [1]);
  agent.followup(user('fail'));
  await agent.whenIdle();
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
  assert.deepEqual(stopped, [1]);
});

test('keepInbox cancellation and a crash before step/start both restore the claim once', async t => {
  const claimed = Promise.withResolvers();
  const { ctx, handle, agent } = await harness(t, () => assert.fail('unexpected CLI call'));
  ctx.on('agent/pre-step', async ({ signal }, next) => {
    claimed.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return next();
  });
  const message = user('recover me');
  agent.followup(message);
  await claimed.promise;
  // Capture the exact log at the crash boundary. A normal disposal of a ready
  // agent intentionally clears its inbox and is not equivalent to a crash.
  const seed = agent.session.snapshotEvents();
  agent.cancel({ kind: 'user' }, { keepInbox: true });
  await agent.whenIdle();
  assert.deepEqual(agent.inbox.nextTurn.map(m => m.id), [message.id]);
  await handle.dispose();
  const data = await ctx.sessionData.create('crashed-session', { cwd: process.cwd() }, { seed });
  await data.flush();
  await data.close();
  const restored = await ctx.agents.resume({ resumeSessionId: 'crashed-session' });
  assert.deepEqual(restored.agent.inbox.nextTurn.map(m => m.id), [message.id]);
  await restored.dispose();
});

for (const mode of ['failure', 'keep', 'clear']) {
  test('pending steer stays in the native inbox on ' + mode, async t => {
    const done = Promise.withResolvers();
    const ack = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { agent } = await harness(t, () => {
      started.resolve();
      return { done: done.promise, steer() { ready.resolve(); return ack.promise; } };
    });
    agent.followup(user('first'));
    await started.promise;
    agent.steer(user('second'));
    await ready.promise;
    if (mode === 'failure') done.reject(new Error('driver failed'));
    else {
      agent.cancel({ kind: 'user' }, { keepInbox: mode === 'keep' });
      done.resolve();
    }
    await agent.whenIdle();
    ack.resolve(false);
    await tick();
    assert.deepEqual(agent.inbox.nextStep.map(m => m.content[0].text), mode === 'clear' ? [] : ['second']);
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, mode === 'failure' ? 'error' : 'aborted');
  });
}

for (const queued of [false, true]) {
  test('driver resolves after cancellation, pending input ' + queued, async t => {
    const done = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { ctx, agent } = await harness(t, () => { started.resolve(); return { done: done.promise }; });
    let stops = 0;
    ctx.on('agent/turn-stopping', () => { stops++; });
    agent.followup(user('first'));
    await started.promise;
    if (queued) agent.inject(user('pending'));
    agent.cancel({ kind: 'user' }, { keepInbox: true });
    done.resolve();
    await agent.whenIdle();
    assert.equal(stops, 0);
    assert.equal(agent.inbox.nextStep.length, Number(queued));
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'aborted');
  });
}

for (const stage of ['startTurn', 'done', 'both']) {
  test(`driver cancellation: shared 15s grace for ${stage}`, async t => {
    const ready = Promise.withResolvers(), start = Promise.withResolvers(), done = Promise.withResolvers();
    let stops = 0, starts = 0, cleanups = 0;
    const handle = { done: done.promise, abort() { stops++; } };
    const { ctx, agent } = await harness(t, (input, sink) => {
      starts++;
      sink.emit({ type: 'session_bound', sessionId: 'old' });
      ready.resolve(sink);
      return stage === 'done' ? handle : start.promise;
    });
    ctx.externalAgents.registerTurnContributor({ prepare() { return () => { cleanups++; }; } });
    agent.followup(user('A'));
    const sink = await ready.promise;
    const timers = t.mock.timers;
    timers.enable({ apis: ['setTimeout'] });
    let idle = false;
    const finished = agent.whenIdle().then(() => { idle = true; });
    try {
      timers.tick(60_000);
      await tick();
      assert.equal(idle, false);
      agent.cancel({ kind: 'user' });
      timers.tick(10_000);
      if (stage === 'both') start.resolve(handle);
      await tick();
      timers.tick(4999);
      await tick();
      assert.equal(idle, false);
      assert.equal(stops, stage === 'startTurn' ? 0 : 1);
      timers.tick(1);
      await tick();
      assert.equal(cleanups, 1);
      timers.reset();
      await finished;
      assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'aborted');
      assert.equal(readCliBinding(agent.session).unconfirmed, true);
      ctx.externalAgents.registerDriver({ contractVersion: 1, id: 'next', provider: { id: 'next', displayName: 'Next' },
        startTurn(input, nextSink) {
          nextSink.emit({ type: 'session_bound', sessionId: 'new' });
          nextSink.emit({ type: 'text_delta', text: 'NEW-ANSWER' });
          return { done: Promise.resolve() };
        },
      });
      agent.model.select({ provider: 'next', model: 'default' });
      agent.followup(user('B'));
      await agent.whenIdle();
      start.resolve(handle);
      await tick();
      done.reject(new Error('late rejection'));
      sink.emit({ type: 'session_bound', sessionId: 'late' });
      sink.emit({ type: 'text_delta', text: 'OLD-ANSWER' });
      assert.equal((await sink.request({ kind: 'approval', toolName: 'probe' })).allow, false);
      await tick();
      assert.equal(starts, 1);
      assert.equal(stops, 1);
      assert.equal(cleanups, 2);
      assert.equal(readCliBinding(agent.session).externalSessionId, 'new');
      const history = JSON.stringify(agent.session.deriveMessages());
      assert.match(history, /NEW-ANSWER/);
      assert.doesNotMatch(history, /OLD-ANSWER/);
    } finally {
      timers.reset();
      start.resolve(handle);
      done.resolve();
      await finished;
    }
  });
}

test('driver cancellation: late ACK cannot consume input while a peer session completes', async t => {
  const started = Promise.withResolvers(), offered = Promise.withResolvers();
  const done = Promise.withResolvers(), ack = Promise.withResolvers();
  const { ctx, agent } = await harness(t, (input, sink) => {
    if (input.prompt === 'PEER') {
      sink.emit({ type: 'text_delta', text: 'peer answer' });
      return { done: Promise.resolve() };
    }
    started.resolve();
    return { done: done.promise, steer() { offered.resolve(); return ack.promise; } };
  });
  const peer = await ctx.agents.create({ sessionId: 'peer', agentOptions: { provider: 'probe', model: 'default' } });
  agent.followup(user('A'));
  await started.promise;
  const queued = user('X');
  agent.steer(queued);
  await offered.promise;
  agent.cancel({ kind: 'user' }, { keepInbox: true });
  try {
    peer.agent.followup(user('PEER'));
    await peer.agent.whenIdle();
    assert.equal(peer.agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
    ack.resolve(true);
    await tick();
  } finally {
    done.resolve();
    await agent.whenIdle();
    await peer.dispose();
  }
  assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [queued.id]);
});

test('host grace: cancellation denies a stalled approval and shares the cleanup deadline', async t => {
  const answer = Promise.withResolvers(), ready = Promise.withResolvers(), cleanup = Promise.withResolvers();
  let response, decision, released = false;
  const { ctx, agent } = await harness(t, (input, sink) => {
    response = sink.request({ kind: 'approval', toolName: 'test' }).then(result => { decision = result; });
    ready.resolve();
    return { done: response };
  });
  ctx.provide('approval', { request: () => answer.promise });
  ctx.externalAgents.registerTurnContributor({ prepare() { return () => { released = true; }; } });
  ctx.externalAgents.registerTurnContributor({ prepare() { return () => cleanup.promise; } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    agent.followup(user('A'));
    await ready.promise;
    agent.cancel({ kind: 'user' });
    await tick();
    assert.equal(decision?.allow, false);
    t.mock.timers.tick(15_000);
    await tick();
    assert.equal(released, true);
  } finally {
    t.mock.timers.reset();
    answer.resolve('allowed-once');
    cleanup.reject(new Error('late cleanup failure'));
    await agent.whenIdle();
    await tick();
  }
  assert.equal(decision.allow, false);
  assert.equal(ctx.externalAgents.unfinishedHostWork.size, 0);
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'aborted');
});

for (const stage of ['prepare', 'track', 'cleanup']) {
  test(`host grace: ${stage} is bounded, isolated and released once`, async t => {
    const ready = Promise.withResolvers(), blocked = Promise.withResolvers();
    const cleanups = [];
    const requests = [];
    let context, starts = 0;
    const { ctx, agent } = await harness(t, (input, sink) => {
      starts++;
      requests.push(input.prompt.split('Current user request:\n').at(-1));
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'answer' });
      return { done: Promise.resolve() };
    });
    ctx.externalAgents.registerTurnContributor({ prepare() { return () => cleanups.push('first'); } });
    const unregister = ctx.externalAgents.registerTurnContributor({ async prepare(current) {
      context = current;
      if (stage === 'prepare') {
        ready.resolve();
        await blocked.promise;
      }
      if (stage === 'track') {
        current.track(blocked.promise);
        current.signal.addEventListener('abort', ready.resolve, { once: true });
      }
      return async () => {
        cleanups.push('second');
        if (stage === 'cleanup') {
          ready.resolve();
          await blocked.promise;
        }
      };
    } });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      agent.followup(user('A'));
      await ready.promise;
      if (stage === 'prepare') agent.cancel({ kind: 'user' }, { keepInbox: true });
      await tick();
      t.mock.timers.tick(14_999);
      await tick();
      assert.ok(!cleanups.includes('first'));
      t.mock.timers.tick(1);
      await tick();
      assert.ok(cleanups.includes('first'));
      t.mock.timers.reset();
      await agent.whenIdle();
      assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind,
        stage === 'prepare' ? 'aborted' : stage === 'track' ? 'error' : 'completed');
      assert.equal(starts, stage === 'prepare' ? 0 : 1);
      assert.equal(context.signal.aborted, true);
      assert.throws(() => context.beforeTool(), /ended/);
      context.onToolBatch({ additionalContexts: [user('STALE')] });
      if (stage === 'track') {
        assert.equal(readCliBinding(agent.session).unconfirmed, true);
        agent.followup(user('B'));
        await agent.whenIdle();
        assert.equal(starts, 1);
        assert.match(agent.session.snapshotEvents().at(-1).data.reason.error.message, /host operation/);
        assert.deepEqual(agent.inbox.nextTurn.map(message => message.content[0].text), ['B']);
      }
    } finally {
      t.mock.timers.reset();
      blocked.resolve();
      await agent.whenIdle();
      await tick();
      unregister();
    }
    assert.deepEqual(cleanups, stage === 'prepare' ? ['first', 'second'] : ['second', 'first']);
    agent.followup(user('C'));
    await agent.whenIdle();
    assert.deepEqual(requests, stage === 'track' ? ['A', 'B', 'C'] : ['A', 'C']);
    assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /STALE/);
  });
}

if (process.env.DSH_PROBE_LIFECYCLE === '1') {
  for (const stage of ['startTurn', 'done', 'track', 'prepare', 'cleanup']) {
    test(`lifecycle probe: cancel during ${stage}`, async t => {
      const observationMs = 16_500;
      const ready = Promise.withResolvers();
      const release = Promise.withResolvers();
      let driverSink, starts = 0, cleanups = 0, stops = 0;
      const { ctx, agent } = await harness(t, (input, sink) => {
        starts++;
        driverSink = sink;
        sink.emit({ type: 'session_bound', sessionId: 'probe-thread' });
        if (stage !== 'cleanup') ready.resolve();
        const handle = {
          done: stage === 'done' ? release.promise : Promise.resolve(),
          abort() { stops++; },
        };
        return stage === 'startTurn' ? release.promise.then(() => handle) : handle;
      });
      ctx.externalAgents.registerTurnContributor({ async prepare(context) {
        if (stage === 'prepare') {
          ready.resolve();
          await release.promise;
        }
        if (stage === 'track') context.track(release.promise);
        return async () => {
          cleanups++;
          if (stage === 'cleanup') {
            ready.resolve();
            await release.promise;
          }
        };
      } });
      agent.followup(user('CANCEL-PROBE'));
      await ready.promise;
      const before = readCliBinding(agent.session);
      t.diagnostic(`${stage}: confirmed before cancel=${Boolean(before && !before.unconfirmed)}`);
      const cancelledAt = performance.now();
      agent.cancel({ kind: 'user' });
      const idle = agent.whenIdle();
      let timer;
      try {
        const settled = await Promise.race([idle.then(() => true), new Promise(resolve => {
          timer = setTimeout(() => resolve(false), observationMs);
        })]);
        const elapsed = Math.round(performance.now() - cancelledAt);
        t.diagnostic(`${stage}: ${settled ? 'idle' : 'BLOCKED'} at ${elapsed}ms, stops=${stops}, cleanups=${cleanups}`);
        assert.ok(settled && elapsed >= 14_900);
        driverSink?.emit({ type: 'text_delta', text: 'LATE-PROBE' });
      } finally {
        clearTimeout(timer);
        release.resolve();
      }
      await idle;
      await tick();
      const reason = agent.session.snapshotEvents().at(-1).data.reason.kind;
      const binding = readCliBinding(agent.session);
      t.diagnostic(`${stage}: after release reason=${reason}, confirmed=${Boolean(binding && !binding.unconfirmed)}`);
      assert.equal(starts, stage === 'prepare' ? 0 : 1);
      assert.equal(cleanups, 1);
      assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()), /LATE-PROBE/);
      assert.equal(reason, 'aborted');
      if (stage === 'cleanup') assert.deepEqual(binding, before);
      else assert.ok(!binding || binding.unconfirmed);
    });
  }
}

test('cancel during preparation returns the claim without starting a driver', async t => {
  let starts = 0, cleanups = 0;
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const { ctx, agent } = await harness(t, () => { starts++; return { done: Promise.resolve() }; });
  ctx.externalAgents.registerTurnContributor({ async prepare() {
    ready.resolve();
    await release.promise;
    return () => { cleanups++; };
  } });
  agent.followup(user('first'));
  await ready.promise;
  agent.cancel({ kind: 'user' }, { keepInbox: true });
  release.resolve();
  await agent.whenIdle();
  assert.equal(starts, 0);
  assert.equal(cleanups, 1);
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'first');
  assert.ok(!agent.session.snapshotEvents().some(e => ['step/start', 'user/message'].includes(e.type)));
});

async function replayLegacyAdmission(t, count) {
  const { ctx, agent } = await harness(t, () => ({ done: Promise.resolve() }));
  const inputs = Array.from({ length: count }, (_, i) => createUserMessage({
    source: { kind: 'user', rpcId: 'legacy-' + i }, content: [{ type: 'text', text: 'legacy ' + i }],
  }));
  agent.inbox.splice('next-step', 0, 0, inputs.slice(0, -1));
  agent.followup(inputs.at(-1));
  await agent.whenIdle();
  // Recreate the 0.4.0 external opening batch, preserving the session sequence.
  const events = agent.session.snapshotEvents();
  const context = events.findIndex(e => e.type === 'request/context');
  const system = events.findIndex(e => e.type === 'system/message');
  const userIndex = events.findIndex(e => e.type === 'user/message' && e.data.id === inputs[0].id);
  assert.ok(system >= 0 && system < userIndex && userIndex < context);
  const legacy = [...events];
  legacy.splice(system, 0, ...legacy.splice(context, 1));
  const seed = legacy.map((event, i) => ({ ...event, seq: events[i].seq }));
  const id = 'legacy-external';
  const data = await ctx.sessionData.create(id, { cwd: process.cwd() }, { seed });
  await data.flush();
  await data.close();
  const restored = await ctx.agents.resume({ resumeSessionId: id });
  try {
    const { view } = ctx.sessionProjections.stateOf(restored.agent.session, 'admitting');
    assert.deepEqual(view.admitting, []);
    const committed = seed.filter(e => e.type === 'user/message');
    assert.equal(committed.length, count);
    assert.deepEqual(view.settled, committed.slice(-16).map(({ data, seq }) => ({
      id: data.id, rpcId: data.source.rpcId, outcome: 'committed', seq,
    })));
    assert.equal(restored.agent.inbox.hasPending, false);
  } finally {
    await restored.dispose();
  }
}

for (const count of [1, 18]) {
  test('legacy external admission: replay context before ' + count + ' messages', t => replayLegacyAdmission(t, count));
}

test('live ACK settles just the queued occurrence and survives replay of each log prefix', async t => {
  const done = Promise.withResolvers(), ready = Promise.withResolvers();
  const ack = Promise.withResolvers(), offered = Promise.withResolvers();
  const claimed = [], sent = [];
  const settled = Promise.withResolvers();
  const { ctx, agent } = await harness(t, () => {
    ready.resolve();
    return { done: done.promise, steer(text) {
      sent.push(text);
      offered.resolve();
      return text === 'old' ? ack.promise : true;
    } };
  });
  ctx.on('agent/inbox/claimed', ({ message }) => {
    claimed.push(message.content[0].text);
    if (message.content[0].text === 'current') settled.resolve();
  });
  agent.followup(user('start'));
  await ready.promise;
  agent.steer(user('old'));
  await offered.promise;
  agent.inbox.clear();
  const current = user('current');
  agent.steer(current);
  ack.resolve(true);
  await settled.promise;
  const events = agent.session.snapshotEvents();
  done.resolve();
  await agent.whenIdle();
  assert.deepEqual(sent, ['old', 'current']);
  assert.deepEqual(claimed, ['start', 'current']);
  assert.equal(events.at(-1).type, 'user/message');
  assert.equal(events.at(-1).data.id, current.id);
  for (const cut of [2, 1, 0]) {
    const id = 'prefix-' + cut;
    const seed = events.slice(0, events.length - cut);
    const data = await ctx.sessionData.create(id, { cwd: process.cwd() }, { seed });
    await data.flush();
    await data.close();
    const restored = await ctx.agents.resume({ resumeSessionId: id });
    const inbox = restored.agent.inbox;
    assert.deepEqual([...inbox.nextStep, ...inbox.nextTurn].map(m => m.id), cut ? [current.id] : []);
    const { view } = ctx.sessionProjections.stateOf(restored.agent.session, 'admitting');
    assert.deepEqual(view.admitting, []);
    assert.deepEqual(view.settled.filter(entry => entry.id === current.id),
      cut ? [] : [{ id: current.id, outcome: 'committed', seq: events.at(-1).seq }]);
    await restored.dispose();
  }
});

for (const mode of ['unsupported', 'timeout', 'edited']) {
  test('native next-step owns steering when ' + mode, async t => {
    const done = Promise.withResolvers(), ready = Promise.withResolvers(), ack = Promise.withResolvers();
    const calls = [];
    let offers = 0;
    const { agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'answer' });
      ready.resolve();
      return { done: done.promise, steer() { offers++; return ack.promise; } };
    }, mode !== 'unsupported');
    agent.followup(user('first'));
    await ready.promise;
    const pending = user('second');
    agent.steer(pending);
    await tick();
    if (mode === 'edited') {
      agent.inbox.replace(pending.id, { ...user('edited'), id: pending.id });
      ack.resolve(true);
    }
    agent.followup(user('last'));
    done.resolve();
    await agent.whenIdle();
    ack.resolve(true);
    await tick();
    assert.equal(offers, mode === 'unsupported' ? 0 : 1);
    assert.deepEqual(calls, ['first', mode === 'edited' ? 'edited' : 'second', 'last']);
    assert.deepEqual(agent.session.snapshotEvents().filter(e => e.type === 'turn/end').map(e => e.data.reason.kind),
      ['completed', 'completed']);
    assert.equal(agent.inbox.hasPending, false);
  });
}

test('optional stop callback runs once, with approval and output closed after abort', async t => {
  const done = Promise.withResolvers(), started = Promise.withResolvers();
  let aborts = 0;
  const { agent } = await harness(t, (input, sink) => {
    started.resolve(sink);
    return { done: done.promise, abort() { aborts++; done.resolve(); } };
  });
  agent.followup(user('first'));
  const sink = await started.promise;
  agent.cancel({ kind: 'user' });
  sink.emit({ type: 'text_delta', text: 'late' });
  assert.equal((await sink.request({ kind: 'approval', toolName: 'probe' })).allow, false);
  await agent.whenIdle();
  assert.equal(aborts, 1);
  assert.ok(!agent.session.snapshotEvents().some(e => e.type === 'assistant/message'));
});

for (const mode of ['edit', 'done', 'prefix', 'prepend', 'normal', 'inject', 'unblock']) {
  test('live FIFO uses only the native queue: ' + mode, async t => {
    const ready = Promise.withResolvers(), ack = Promise.withResolvers(), done = Promise.withResolvers();
    const sent = [], calls = [];
    const drained = Promise.withResolvers();
    const { ctx, agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'ok' });
      ready.resolve();
      return { done: done.promise, steer(text) {
        sent.push(text);
        return text === 'X' ? ack.promise : true;
      } };
    });
    ctx.on('agent/inbox/claimed', ({ message }) => {
      if (message.content[0].text === 'Z') drained.resolve();
    });
    agent.followup(user('A'));
    await ready.promise;
    const y = user('Y');
    agent.steer(user('X'));
    if (mode === 'inject') agent.inject(user('context'));
    agent.steer(y);
    agent.steer(user('Z'));
    await tick();
    assert.deepEqual(sent, ['X']);
    if (mode === 'prepend') agent.inbox.prepend('next-step', user('P'));
    if (mode === 'edit' || mode === 'unblock') agent.inbox.replace(y.id, { ...user('E'), id: y.id });
    if (mode === 'done') { done.resolve(); await tick(); }
    ack.resolve(true);
    if (mode === 'unblock') {
      await tick();
      assert.deepEqual(sent, ['X']);
      agent.inbox.remove(y.id);
      await tick();
    }
    if (mode === 'normal') await drained.promise;
    await tick();
    const events = agent.session.snapshotEvents();
    done.resolve();
    await agent.whenIdle();
    if (mode === 'prefix' || mode === 'prepend') {
      const cut = events.findIndex(e => e.type === 'user/message' && e.data.content[0].text === 'X');
      assert.equal(events[cut - 1].type, 'agent/inbox/spliced');
      const data = await ctx.sessionData.create('cut', { cwd: process.cwd() }, { seed: events.slice(0, cut) });
      await data.flush();
      await data.close();
      calls.length = 0;
      const restored = await ctx.agents.resume({ resumeSessionId: 'cut' });
      try {
        restored.agent.followup(user('B'));
        await restored.agent.whenIdle();
        const expected = mode === 'prepend' ? ['P','X','Y','Z','B'] : ['X','Y','Z','B'];
        assert.deepEqual(calls.map(p => p.split('Current user request:\n').at(-1).split('\n\n')), [expected]);
      } finally { await restored.dispose(); }
    } else if (mode === 'unblock') {
      assert.deepEqual(sent, ['X', 'Z']);
      assert.deepEqual(calls, ['A']);
    } else if (mode === 'normal') {
      assert.deepEqual(sent, ['X','Y','Z']);
      assert.deepEqual(calls, ['A']);
    } else {
      assert.deepEqual(sent, ['X']);
      assert.deepEqual(calls, ['A', mode === 'edit' ? 'E\n\nZ' : mode === 'inject' ? 'context\n\nY\n\nZ' : 'Y\n\nZ']);
    }
  });
}

test('synchronous stop on turn/end leaves followup queued', async t => {
  const calls = [];
  const { ctx, agent } = await harness(t, (input, sink) => {
    calls.push(input.prompt);
    sink.emit({ type: 'text_delta', text: 'ok' });
    return { done: Promise.resolve() };
  });
  ctx.on('session/event', (_, e) => {
    if (e.type === 'turn/end') agent.cancel({ kind: 'user' }, { keepInbox: true });
  });
  agent.followup(user('A'));
  agent.followup(user('B'));
  await agent.whenIdle();
  assert.deepEqual(calls, ['A']);
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'B');
});

for (const timing of ['same stack', 'ACK microtask']) {
  test('no new live delivery after done resolves: ' + timing, async t => {
    const ready = Promise.withResolvers(), done = Promise.withResolvers();
    const ack = Promise.withResolvers(), offered = Promise.withResolvers();
    const calls = [], sent = [];
    let ended = false;
    const end = () => { ended = true; done.resolve(); };
    const { agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'ok' });
      ready.resolve();
      return { done: done.promise, steer(text) {
        sent.push({ text, ended });
        offered.resolve();
        return ended ? true : ack.promise;
      } };
    });
    agent.followup(user('A'));
    await ready.promise;
    agent.steer(user('X'));
    if (timing === 'same stack') {
      end();
    } else {
      agent.steer(user('Y'));
      await offered.promise;
      ack.resolve(true);
      queueMicrotask(() => queueMicrotask(end));
    }
    await agent.whenIdle();
    assert.deepEqual(sent, timing === 'same stack' ? [] : [{ text: 'X', ended: false }]);
    assert.deepEqual(calls, ['A', timing === 'same stack' ? 'X' : 'Y']);
    assert.deepEqual(agent.session.snapshotEvents().filter(e => e.type === 'user/message')
      .map(e => e.data.content[0].text), timing === 'same stack' ? ['A','X'] : ['A','X','Y']);
  });
}

for (const mode of ['failure', 'keep', 'clear', 'edited']) {
  test('same-stack successful steer ACK on ' + mode, async t => {
    const done = Promise.withResolvers(), ack = Promise.withResolvers();
    const ready = Promise.withResolvers(), offered = Promise.withResolvers();
    const calls = [];
    const { agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt.split('Current user request:\n').at(-1));
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'answer' });
      ready.resolve();
      if (calls.length > 1) return { done: Promise.resolve() };
      return { done: done.promise, steer() { offered.resolve(); return ack.promise; } };
    });
    agent.followup(user('A'));
    await ready.promise;
    const pending = user('X');
    agent.steer(pending);
    await offered.promise;
    if (mode === 'edited') agent.inbox.replace(pending.id, { ...user('E'), id: pending.id });
    if (mode === 'failure') done.reject(new Error('driver failed'));
    else {
      agent.cancel({ kind: 'user' }, { keepInbox: mode !== 'clear' });
      done.resolve();
    }
    ack.resolve(true);
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, mode === 'failure' ? 'error' : 'aborted');
    agent.followup(user('B'));
    await agent.whenIdle();
    assert.deepEqual(calls, ['A', mode === 'edited' ? 'E\n\nB' : 'B']);
    const history = agent.session.snapshotEvents().filter(e => e.type === 'user/message')
      .map(e => e.data.content[0].text);
    assert.deepEqual(history, mode === 'clear' ? ['A', 'B'] : ['A', mode === 'edited' ? 'E' : 'X', 'B']);
  });
}

for (const timing of ['direct', 'wrapped', 'late', 'pending', 'next tick', 'no wake', 'cancel late', 'cancel waiting']) {
  test('steer cutoff and independent wake: ' + timing, async t => {
    const done = Promise.withResolvers(), ack = Promise.withResolvers();
    const ready = Promise.withResolvers(), offered = Promise.withResolvers();
    const calls = [];
    const { agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt.split('Current user request:\n').at(-1));
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'answer' });
      ready.resolve();
      if (calls.length > 1) return { done: Promise.resolve() };
      return { done: done.promise, steer() {
        offered.resolve();
        return timing === 'wrapped' ? ack.promise.then(value => value) : ack.promise;
      } };
    });
    agent.followup(user('A'));
    await ready.promise;
    agent.steer(user('X'));
    await offered.promise;
    const cancel = () => agent.cancel({ kind: 'user' }, { keepInbox: true });
    if (timing === 'cancel waiting') {
      done.resolve();
      await tick();
      cancel();
    } else if (timing === 'cancel late') {
      cancel();
      done.resolve();
    } else {
      done.reject(new Error('driver failed'));
    }
    const accepted = timing === 'direct' || timing === 'next tick';
    if (accepted || timing === 'wrapped') ack.resolve(true);
    // Enqueue after the host observes done, before asynchronous cleanup finishes.
    if (timing === 'next tick') await tick();
    else await Promise.resolve();
    if (timing === 'late' || timing.startsWith('cancel')) ack.resolve(true);
    if (timing === 'no wake' || timing.startsWith('cancel')) {
      await agent.whenIdle();
      assert.deepEqual(calls, ['A']);
      assert.deepEqual(agent.inbox.nextStep.map(m => m.content[0].text), ['X']);
    }
    agent.followup(user('B'));
    await agent.whenIdle();
    assert.deepEqual(calls, ['A', accepted ? 'B' : 'X\n\nB']);
    assert.equal(agent.inbox.hasPending, false);
    assert.deepEqual(agent.session.snapshotEvents().filter(e => e.type === 'user/message')
      .map(e => e.data.content[0].text), ['A', 'X', 'B']);
  });
}

test('deprecated agents config is accepted and warns only when non-empty', async t => {
  for (const [label, agents, expectWarn] of [
    ['empty array', [], false],
    ['falsy null', null, false],
    ['non-empty array', [{ id: 'legacy' }], true],
    ['truthy object', { legacy: true }, true],
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'hybrid-rc2-config-'));
    const ctx = new Context();
    const warnings = [];
    ctx.logger = {
      ...ctx.logger,
      warn: (...args) => warnings.push(args.join(' ')),
    };
    try {
      await ctx.plugin(Persistence, { root: join(root, 'sessions') });
      for (const service of [LlmRuntime, SessionStore, SessionData, Projections, SystemPrompt,
        Tools, NativeRegistry, AgentRegistry]) await ctx.plugin(service, {});
      await ctx.plugin(Hybrid, { agents });
      assert.equal(warnings.length, expectWarn ? 1 : 0, `unexpected warning count for ${label}`);
      if (expectWarn) {
        assert.match(warnings[0], /agent-loop\.agents is deprecated and ignored/);
      }
    } finally {
      await ctx.fiber.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('TurnInputItem integration: pre-step context, empty retry, context-only wakeup, and live steer with accompanying context', async t => {
  const startInputs = [];
  const steerCalls = [];
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  let turnIndex = 0;

  const { ctx, agent } = await harness(t, (input, sink) => {
    turnIndex += 1;
    startInputs.push({ prompt: input.prompt, items: input.items, attachments: input.attachments });
    sink.emit({ type: 'session_bound', sessionId: 'S-items' });
    if (turnIndex === 1) {
      ready.resolve();
      return {
        done: done.promise,
        steer(text, attachments, items) {
          steerCalls.push({ text, attachments, items });
          return true;
        },
      };
    }
    return { done: Promise.resolve() };
  });

  ctx.on('agent/pre-step', async ({ messages }, next) => {
    const decision = await next();
    if (decision.kind !== 'enter') return decision;
    const first = messages[0];
    // Turn 1: attach time-context + plan-mode
    if (first?.content?.[0]?.text === 'HELLO') {
      return {
        ...decision,
        messages: [
          ...decision.messages,
          createUserMessage({
            source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: 'T=1' }] },
            content: [{ type: 'text', text: 'T=1' }],
          }),
          createUserMessage({
            source: { kind: 'plan-mode', form: 'notice', summary: 'Plan' },
            content: [{ type: 'text', text: 'PLAN_SKIPPED' }],
          }),
        ],
      };
    }
    // Live steer: rewrite original user message keeping its id, plus append recall context
    if (first?.content?.[0]?.text === 'STEER_RAW') {
      const rewritten = { ...first, content: [{ type: 'text', text: 'STEER_REWRITTEN' }] };
      const recall = createUserMessage({
        source: { kind: 'session-reference', form: 'recall', references: [{ label: 'PrevSession' }] },
        content: [{ type: 'text', text: 'RECALL_BODY' }],
      });
      return { ...decision, messages: [rewritten, recall] };
    }
    return decision;
  });

  // 1. Turn 1 with pre-step context + live steer with rewritten message & accompanying context
  agent.followup(user('HELLO'));
  await ready.promise;
  const steerMsg = user('STEER_RAW');
  agent.steer(steerMsg);
  await tick();
  done.resolve();
  await agent.whenIdle();

  assert.equal(startInputs.length, 1);
  assert.equal(Object.isFrozen(startInputs[0].items), true);
  assert.deepEqual(
    startInputs[0].items.map(i => (i.kind === 'context' ? `${i.kind}:${i.source}` : i.kind)),
    ['user', 'context:time-context'],
  );
  assert.doesNotMatch(startInputs[0].prompt, /PLAN_SKIPPED/);
  assert.match(startInputs[0].prompt, /<dsh-context source="time-context" form="snapshot">\nT=1\n<\/dsh-context>\n\nCurrent user request:\nHELLO$/);
  // Protocol filtering only affects driver delivery; durable session log still preserves plan-mode
  assert.equal(
    agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.kind === 'plan-mode'),
    true,
  );

  assert.equal(steerCalls.length, 1);
  assert.deepEqual(
    steerCalls[0].items.map(i => (i.kind === 'context' ? `${i.kind}:${i.source}:${i.label}` : `${i.kind}:${i.text}`)),
    ['user:STEER_REWRITTEN', 'context:session-reference:PrevSession'],
  );

  // Verify atomic session log commit for live steer: spliced + rewritten user/message + recall user/message
  const events = agent.session.snapshotEvents();
  const spliceIdx = events.findIndex(e => e.type === 'agent/inbox/spliced' && e.data.live === true);
  assert.ok(spliceIdx >= 0);
  assert.equal(events[spliceIdx + 1].type, 'user/message');
  assert.equal(events[spliceIdx + 1].data.id, steerMsg.id);
  assert.equal(events[spliceIdx + 1].data.content[0].text, 'STEER_REWRITTEN');
  assert.equal(events[spliceIdx + 2].type, 'user/message');
  assert.equal(events[spliceIdx + 2].data.source.kind, 'session-reference');

  // 2. Empty retry message succeeds instead of throwing CliInputError
  agent.followup(createUserMessage({ source: { kind: 'retry' }, content: [] }));
  await agent.whenIdle();
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
  assert.equal(startInputs.at(-1).prompt, 'Continue.');
  assert.deepEqual(startInputs.at(-1).items, [{ kind: 'retry' }]);

  // 3. Pure context wakeup (e.g. schedule) succeeds without Current user request:
  agent.followup(createUserMessage({
    source: { kind: 'schedule', form: 'notice', summary: 'Cron tick' },
    content: [{ type: 'text', text: 'Run scheduled report' }],
  }));
  await agent.whenIdle();
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
  assert.doesNotMatch(startInputs.at(-1).prompt, /Current user request:/);
  assert.deepEqual(startInputs.at(-1).items, [{
    kind: 'context',
    source: 'schedule',
    form: 'notice',
    summary: 'Cron tick',
    text: 'Run scheduled report',
  }]);
});

test('buildDshHostEnvironmentBlock injects $DSH_HOME/AGENTS.md only when globalInstructions is enabled', async () => {
  const { buildDshHostEnvironmentBlock } = await import('../packages/dsh-external-host-bridge/src/host-context.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dsh-global-inst-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), 'GLOBAL_DSH_RULE_42: Always verify before handoff.\n');
    const hostCtx = {
      get(key) {
        if (key === 'profileContext') return { home: root, name: 'web' };
        return undefined;
      },
    };
    const baseParams = {
      hostCtx,
      parentAgent: { session: {} },
      turnContext: { agentPresetId: 'standard', permission: 'default', planMode: false, cwd: root },
      toolStep: null,
      bridgedTools: [],
      mcpToDsh: new Map(),
      dshToMcp: new Map(),
      mcpServerName: 'dsh_host',
      mcpBridged: false,
    };
    const offBlock = await buildDshHostEnvironmentBlock(baseParams);
    assert.doesNotMatch(offBlock, /GLOBAL_DSH_RULE_42/);
    const onBlock = await buildDshHostEnvironmentBlock({ ...baseParams, globalInstructions: true });
    assert.match(onBlock, /DSH global instructions/);
    assert.match(onBlock, /GLOBAL_DSH_RULE_42/);

    // Minimal preset never injects globalInstructions
    const minimalBlock = await buildDshHostEnvironmentBlock({
      ...baseParams,
      turnContext: { ...baseParams.turnContext, agentPresetId: 'minimal' },
      globalInstructions: true,
    });
    assert.equal(minimalBlock, '');

    // Oversized AGENTS.md is safely truncated
    writeFileSync(join(root, 'AGENTS.md'), 'X'.repeat(5000));
    const truncatedBlock = await buildDshHostEnvironmentBlock({ ...baseParams, globalInstructions: true });
    assert.match(truncatedBlock, /\.\.\.\(truncated\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('background: native job stop targets the bound driver and one terminal callback wakes the idle agent', async t => {
  const { default: LocalJobs } = await import('@deepseek-ai/dsh-jobs-local');
  const { ctx, agent } = await harness(t, () => assert.fail('unexpected route'));
  await ctx.plugin(LocalJobs, {});
  ctx.jobs.attachController("test");
  let emit, calls = 0;
  const stops = [];
  ctx.externalAgents.registerDriver({
    contractVersion: 1, id: 'worker', provider: { id: 'worker', displayName: 'Worker' },
    capabilities: { backgroundEvents: true, resume: true },
    subscribeBackgroundEvents(id, callback) { emit = callback; },
    cancelBackgroundTask(id, taskId) { stops.push([id, taskId]); return true; },
    startTurn(input, sink) {
      sink.emit({ type: 'session_bound', sessionId: 'external' });
      if (++calls === 1) sink.emit({ type: 'task_started', taskId: 'one', description: 'worker' });
      else sink.emit({ type: 'task_updated', taskId: 'one', status: 'running' });
      sink.emit({ type: 'text_delta', text: 'ok' });
      return { done: Promise.resolve() };
    },
  });
  agent.model.select({ provider: 'worker', model: 'default' });
  agent.followup(user('go'));
  await agent.whenIdle();
  const [job] = ctx.jobs.list(agent.id);
  assert.ok(job);
  ctx.jobs.kill(job.id, agent.id);
  assert.deepEqual(stops, [['external', 'one']]);
  assert.equal(ctx.jobs.get(job.id, agent.id).status, 'stopping');
  const event = { type: 'task_notification', taskId: 'one', status: 'killed' };
  assert.equal(emit(event), true);
  assert.equal(emit(event), false);
  await agent.whenIdle();
  assert.equal(calls, 2);
  assert.equal(ctx.jobs.get(job.id, agent.id).status, 'killed');
  assert.equal(ctx.jobs.list(agent.id).length, 1);
});

for (const mode of ['archive', 'rebind', 'decline']) {
  test(`background: native jobs survive ${mode} without false delivery`, async t => {
    const { default: LocalJobs } = await import('@deepseek-ai/dsh-jobs-local');
    const { ctx, agent } = await harness(t, () => assert.fail('unexpected route'));
    await ctx.plugin(LocalJobs, {});
    ctx.jobs.attachController('test');
    const archivedSessionIds = [];
    ctx.provide('workspaceRegistry', { archivedSessionIds });
    const callbacks = new Map();
    let calls = 0;
    ctx.externalAgents.registerDriver({
      contractVersion: 1, id: 'worker', provider: { id: 'worker', displayName: 'Worker' },
      capabilities: { backgroundEvents: true, resume: true },
      subscribeBackgroundEvents(id, callback) { callbacks.set(id, callback); },
      cancelBackgroundTask() { return mode !== 'decline'; },
      startTurn(input, sink) {
        sink.emit({ type: 'session_bound', sessionId: ++calls === 1 ? 'A' : 'B' });
        sink.emit({ type: 'task_started', taskId: 'one', description: 'worker' });
        sink.emit({ type: 'text_delta', text: 'ok' });
        return { done: Promise.resolve() };
      },
    });
    agent.model.select({ provider: 'worker', model: 'default' });
    agent.followup(user('go'));
    await agent.whenIdle();
    const [job] = ctx.jobs.list(agent.id);
    const status = () => ctx.jobs.get(job.id, agent.id).status;
    const terminal = { type: 'task_notification', taskId: 'one', status: 'killed' };
    if (mode === 'rebind') {
      agent.followup(user('switch'));
      await agent.whenIdle();
      assert.equal(callbacks.get('A')(terminal), false);
      await tick();
      assert.equal(status(), 'failed');
      assert.equal(ctx.jobs.list(agent.id).filter(j => j.status === 'running').length, 1);
      archivedSessionIds.push(agent.id);
      callbacks.get('B')(terminal);
      await tick();
      assert.equal(ctx.jobs.list(agent.id).filter(j => j.status === 'killed').length, 1);
      assert.equal(calls, 2);
    } else {
      if (mode === 'decline') {
        for (const reason of [undefined, 'owner disposed', 'jobs service disposed']) {
          assert.throws(() => ctx.jobs.kill(job.id, agent.id, reason), /declined/);
        }
        assert.equal(status(), 'running');
      }
      archivedSessionIds.push(agent.id);
      if (mode === 'archive') {
        await ctx.parallel('workspace/session-stop', { sessionIds: [agent.id] });
        assert.equal(status(), 'stopping');
      }
      assert.equal(callbacks.get('A')(terminal), false);
      await tick();
      assert.equal(status(), 'killed');
      assert.equal(calls, 1);
    }
  });
}

for (const mode of ['abort', 'unload', 'early', 'invalid', 'refused', 'unresponsive', 'service', 'collision']) {
  test('background lifecycle ' + mode, { timeout: 8000 }, async t => {
    const { default: LocalJobs } = await import('@deepseek-ai/dsh-jobs-local');
    const { collectActiveBackgroundTasks } = await import('../packages/dsh-hybrid-agent-loop/src/history.mjs');
    const { ctx, agent, handle } = await harness(t, () => assert.fail('unexpected route'));
    const jobsFiber = ctx.plugin(LocalJobs, {});
    await jobsFiber.await();
    ctx.jobs.attachController('test');
    let emit;
    const started = Promise.withResolvers();
    const unregister = ctx.externalAgents.registerDriver({
      contractVersion: 1, id: 'worker', provider: { id: 'worker', displayName: 'Worker' },
      capabilities: { backgroundEvents: true, resume: true },
      subscribeBackgroundEvents(id, callback) { emit = callback; },
      cancelBackgroundTask() { return mode === 'unresponsive' ? new Promise(() => {}) : Promise.resolve(false); },
      startTurn(input, sink) {
        const start = { type: 'task_started', taskId: 'X', description: 'probe' };
        if (mode === 'early') sink.emit(start);
        sink.emit({ type: 'session_bound', sessionId: 'A' });
        if (mode !== 'early') sink.emit(start);
        if (mode === 'invalid') sink.emit({ type: 'task_updated', taskId: 'X', status: 'completed' });
        started.resolve();
        return { done: mode === 'abort' ? new Promise(resolve => input.signal.addEventListener('abort', resolve)) : Promise.resolve() };
      },
    });
    agent.model.select({ provider: 'worker', model: 'default' });
    agent.followup(user('go'));
    await started.promise;
    if (mode === 'abort') agent.cancel({ kind: 'user' });
    await agent.whenIdle();
    const [job] = ctx.jobs.list(agent.id);
    if (mode === 'service') {
      await jobsFiber.dispose();
      assert.equal(ctx.externalAgents.hostJobsMirror.activeCount, 0);
      return;
    }
    if (mode === 'collision') {
      ctx.jobs.kill(job.id, agent.id, 'jobs service disposed');
      await tick();
      assert.equal(ctx.jobs.get(job.id, agent.id).status, 'stopping');
    }
    if (mode === 'refused' || mode === 'unresponsive') {
      ctx.jobs.kill(job.id, agent.id);
      assert.equal(ctx.jobs.get(job.id, agent.id).status, 'stopping');
      await handle.dispose();
      assert.equal(ctx.externalAgents.hostJobsMirror.activeCount, 0);
      assert.equal(collectActiveBackgroundTasks(agent.session).length, 0);
      return;
    }
    if (mode === 'unload') unregister();
    const completed = mode === 'invalid' || mode === 'early' || mode === 'collision';
    if (completed) {
      assert.equal(emit({ type: 'task_updated', taskId: 'X', status: 'completed' }), false);
      ctx.provide('workspaceRegistry', { archivedSessionIds: [agent.id] });
      emit({ type: 'task_notification', taskId: 'X', status: 'completed' });
    }
    await tick();
    assert.equal(collectActiveBackgroundTasks(agent.session).length, 0);
    assert.deepEqual(ctx.jobs.list(agent.id).map(j => j.status), [completed ? 'completed' : 'failed']);
  });
}

for (const bound of [false, true]) {
  test(`background: unregister during turn before late task (bound=${bound})`, async t => {
    const { default: LocalJobs } = await import('@deepseek-ai/dsh-jobs-local');
    const { collectActiveBackgroundTasks } = await import('../packages/dsh-hybrid-agent-loop/src/history.mjs');
    const { ctx, agent } = await harness(t, () => assert.fail('unexpected route'));
    await ctx.plugin(LocalJobs, {});
    ctx.jobs.attachController('test');
    const ready = Promise.withResolvers();
    const turn = Promise.withResolvers();
    const driver = {
      contractVersion: 1, id: 'worker', provider: { id: 'worker', displayName: 'Worker' },
      capabilities: { backgroundEvents: true, resume: true },
      subscribeBackgroundEvents() {},
      startTurn(input, sink) {
        if (bound) sink.emit({ type: 'session_bound', sessionId: 'A' });
        ready.resolve(sink);
        return { done: turn.promise };
      },
    };
    const unregister = ctx.externalAgents.registerDriver(driver);
    agent.model.select({ provider: 'worker', model: 'default' });
    agent.followup(user('go'));
    const sink = await ready.promise;
    await tick();
    unregister();
    if (bound) ctx.externalAgents.registerDriver(driver);
    sink.emit({ type: 'session_bound', sessionId: 'A' });
    sink.emit({ type: 'task_started', taskId: 'X', description: 'stale' });
    turn.resolve();
    await agent.whenIdle();
    assert.equal(ctx.externalAgents.backgroundEvents.activeCount, 0);
    assert.equal(collectActiveBackgroundTasks(agent.session).length, 0);
    assert.equal(ctx.jobs.list(agent.id).length, 0);
  });
}
