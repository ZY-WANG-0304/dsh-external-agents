import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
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
import { resolveBindingWatermarkSeq } from '../packages/dsh-hybrid-agent-loop/src/binding-store.mjs';
import { readCliBinding, buildHandoffSummary } from '../packages/dsh-hybrid-agent-loop/src/external-driver.mjs';
import { executeSessionHistoryTool } from '../packages/dsh-external-host-bridge/src/session-history-tool.mjs';

const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });

async function harness(t, startTurn, steer = true, capabilities = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hybrid-rc1-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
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
  const handle = await ctx.agents.create({
    sessionId: 'probe-session', agentOptions: { provider: 'probe', model: 'default' }, meta: { cwd: root },
  });
  return { ctx, handle, agent: handle.agent };
}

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
  assert.deepEqual(calls[1], ['', calls[0][1]]);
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

for (const mode of ['unknown', 'tool', 'approval', 'usage', 'safe']) {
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
    assert.equal(calls.length, mode === 'safe' ? 3 : 2);
    assert.equal(events.at(-1).data.reason.kind, mode === 'safe' ? 'completed' : 'error');
    assert.doesNotMatch(JSON.stringify(events), /stale-output/);
    if (mode === 'safe') assert.equal(calls.at(-1).prompt.match(/BRANCH/g).length, 1);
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
  const reopened = await ctx.sessionData.open(id, { mode: 'write' });
  const restored = await ctx.agents.createFromData(reopened, { mode: 'restore' });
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
