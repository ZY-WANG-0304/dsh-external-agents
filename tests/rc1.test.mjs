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
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import Projections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import Hybrid from '../packages/dsh-hybrid-agent-loop/src/index.mjs';

const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });

async function harness(t, startTurn, steer = true) {
  const root = mkdtempSync(join(tmpdir(), 'hybrid-rc1-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  await ctx.plugin(Jsonl, { root: join(root, 'sessions') });
  for (const service of [LlmRuntime, SessionStore, SessionData, Projections, SystemPrompt,
    Tools, NativeRegistry, AgentRegistry, Hybrid]) await ctx.plugin(service, {});
  ctx.externalAgents.registerDriver({
    contractVersion: 1,
    id: 'probe',
    provider: { id: 'probe', displayName: 'Probe' },
    ui: { shortLabel: 'Probe', iconKey: 'probe', order: 1 },
    initialModels: [{ id: 'default', name: 'Default' }],
    capabilities: { resume: true, steer, permissions: ['default'] },
    isAvailable: () => true,
    startTurn,
  });
  const handle = await ctx.agents.create({
    sessionId: 'probe-session', agentOptions: { provider: 'probe', model: 'default' }, meta: { cwd: root },
  });
  return { ctx, handle, agent: handle.agent };
}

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
      await ctx.plugin(Jsonl, { root: join(root, 'sessions') });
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
