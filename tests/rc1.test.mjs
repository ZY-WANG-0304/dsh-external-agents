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

async function harness(t, startTurn) {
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
    capabilities: { resume: true, steer: true, permissions: ['default'] },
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
    const ack = Promise.withResolvers();
    const calls = [];
    const { ctx, handle, agent } = await harness(t, (input, sink) => {
      calls.push(input.prompt);
      sink.emit({ type: 'session_bound', sessionId: 'thread' });
      sink.emit({ type: 'text_delta', text: 'answer' });
      ready.resolve();
      return { done: done.promise, steer: () => ack.promise };
    });
    agent.followup(user('first'));
    await ready.promise;
    agent.steer(user('delayed'));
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
    if (outcome !== 'cancel') assert.equal(messages[0].seq < end.seq, outcome === 'accept');
    assert.deepEqual(calls, outcome === 'accept' ? ['first', 'next']
      : outcome === 'decline' ? ['first', 'next', 'delayed'] : ['first']);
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
  assert.deepEqual(stopped, [2]);
  agent.followup(user('fail'));
  await agent.whenIdle();
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'error');
  assert.deepEqual(stopped, [2]);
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
