import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import Commands from '@deepseek-ai/dsh-commands';
import * as OfficialCompact from '@deepseek-ai/dsh-command-compact';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore, { buildForkSeed, SessionLogOffset } from '@deepseek-ai/dsh-session';
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import HybridLoop, { readCliBinding } from '../packages/dsh-hybrid-agent-loop/src/index.mjs';

const route = provider => ({ provider, model: 'default' });
const send = (agent, text) => agent.followup(createUserMessage({
  source: { kind: 'user' }, content: [{ type: 'text', text }],
}));
async function ask(agent, text) {
  send(agent, text);
  await agent.whenIdle();
}

async function harness(t, { officialFirst = false, native } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'compact-test-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(SessionProjections).await();
  await ctx.plugin(Jsonl, { root: join(root, 'sessions') }).await();
  for (const plugin of [LlmRuntime, SystemPrompt, Tools,
    AgentRegistry, Commands]) await ctx.plugin(plugin).await();
  ctx.llm.registerAdapter(['native'], new LlmAdapter());
  if (native) {
    ctx.provide('compaction');
    ctx.set('compaction', { compactNow: native });
  }
  if (officialFirst) await ctx.plugin(OfficialCompact).await();
  await ctx.plugin(HybridLoop, { agents: [] }).await();
  const turns = [], calls = [];
  const fixture = {
    contractVersion: 1, id: 'fourth', provider: { id: 'example', displayName: 'Example' },
    startTurn(input, sink) {
      turns.push(input);
      sink.emit({ type: 'session_bound', sessionId: input.externalSessionId ?? 'original' });
      sink.emit({ type: 'text_delta', text: 'OK' });
      return { done: Promise.resolve() };
    },
    async compact(input) {
      calls.push(input);
      return { outcome: 'completed' };
    },
  };
  const unregister = ctx.externalAgents.registerDriver(fixture);
  ctx.externalAgents.registerDriver({ ...fixture, id: 'other', provider: { id: 'legacy', displayName: 'Legacy' }, compact: undefined });
  const { agent } = await ctx.agents.create({ sessionId: 'parent', meta: { cwd: root }, agentOptions: route('example') });
  const run = async (target = agent, line = '/compact', signal = new AbortController().signal) => {
    const execution = await ctx.commands.execute(target, line, [], signal);
    assert.ok(execution, 'missing /compact command');
    return execution.result;
  };
  return { ctx, root, agent, fixture, run, calls, turns, unregister };
}

test('compact: only the owned thread, no conversation input or binding changes', async t => {
  const { agent, run, calls, turns, root } = await harness(t);
  assert.equal((await run(agent, '/compact extra')).text, 'Usage: /compact (no arguments)');
  assert.match((await run()).text, /owned|绑定/i);
  await ask(agent, 'seed');
  const before = agent.session.snapshotEvents().length;
  const binding = readCliBinding(agent.session);
  assert.equal((await run()).kind, 'success');
  assert.equal(turns.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['cwd', 'env', 'externalSessionId', 'model', 'operationId', 'permission', 'signal']);
  assert.equal(calls[0].cwd, root);
  assert.equal(calls[0].externalSessionId, 'original');
  assert.ok(calls[0].operationId);
  assert.deepEqual(readCliBinding(agent.session), binding);
  assert.deepEqual(agent.session.snapshotEvents().slice(before).map(e => e.type), ['command/run', 'command/done']);
  agent.model.select(route('legacy'));
  assert.match((await run()).text, /support|支持/i);
});

test('compact: command ownership yields to the official plugin in either order', async t => {
  for (const officialFirst of [true, false]) {
    const { ctx, agent } = await harness(t, { officialFirst, native: async () => null });
    if (!officialFirst) {
      assert.ok(ctx.commands.find(agent, 'compact'));
      await ctx.plugin(OfficialCompact).await();
    }
    assert.deepEqual(ctx.commands.list(agent).filter(x => x.name === 'compact').map(x => x.definitionId),
      ['@deepseek-ai/dsh-command-compact']);
  }
});

test('compact: native delegates once, external failures never fall back', async t => {
  const calls = [];
  const { agent, fixture, run } = await harness(t, { native: async (...args) => { calls.push(args); return null; } });
  await ask(agent, 'seed');
  for (const [outcome, kind, match] of [['no_change', 'success', /no compactable/i],
    ['unconfirmed', 'error', /unconfirmed/i], ['invalid', 'error', /invalid/i]]) {
    fixture.compact = async () => ({ outcome });
    const result = await run();
    assert.equal(result.kind, kind);
    assert.match(result.text, match);
  }
  fixture.compact = async () => { throw Error('session expired'); };
  assert.match((await run()).text, /expired/);
  fixture.compact = async () => { throw Error('会话已过期'); };
  assert.deepEqual(await run(), { kind: 'error', text: '会话已过期' });
  agent.model.select(route('native'));
  assert.equal((await run()).text, 'No compactable history yet.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], agent);
  assert.ok(calls[0][2]);
});

test('compact: cancellation holds maintenance through cleanup and drains pending messages in order', async t => {
  const { agent, fixture, run, turns } = await harness(t);
  await ask(agent, 'seed');
  const controller = new AbortController();
  const cleanup = Promise.withResolvers();
  let received;
  fixture.compact = async ({ signal }) => {
    received = signal;
    await cleanup.promise;
    signal.throwIfAborted();
  };
  const pending = run(agent, '/compact', controller.signal);
  try {
    assert.match((await run()).text, /busy|active work/i);
    send(agent, 'first-queue');
    send(agent, 'second-queue');
    controller.abort();
    await assert.rejects(pending, /abort/i);
    assert.ok(received.aborted);
    const warnings = agent.session.snapshotEvents().filter(e =>
      e.type === 'plugin:dsh-external-agents/compaction' && e.data.trigger === 'manual');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].data.status, 'cancelled');
    assert.equal(turns.length, 1);
    assert.match((await run()).text, /busy|active work/i);
  } finally {
    cleanup.resolve();
  }
  await agent.whenIdle();
  const text = turns.slice(1).map(turn => turn.prompt).join('');
  assert.deepEqual(text.match(/\w+-queue/g), ['first-queue', 'second-queue']);
});

test('compact: incremental handoff survives maintenance and fork refuses inherited binding', async t => {
  const { ctx, agent, run, calls, turns } = await harness(t);
  await ask(agent, 'seed');
  const original = readCliBinding(agent.session);
  agent.model.select(route('legacy'));
  await ask(agent, 'marker-B');
  agent.model.select(route('example'));
  assert.equal((await run()).kind, 'success');
  assert.deepEqual(readCliBinding(agent.session, 'fourth'), original);
  await ask(agent, 'return');
  assert.match(turns.at(-1).prompt, /marker-B/);
  await ask(agent, 'again');
  assert.doesNotMatch(turns.at(-1).prompt, /marker-B/);
  const events = agent.session.snapshotEvents();
  const at = events.at(-1).seq;
  const child = await ctx.agents.create({
    sessionId: 'child', seed: buildForkSeed(events, at), inheritedEventCount: SessionLogOffset(at + 1),
    meta: { isSeeded: true }, agentOptions: route('example'),
  });
  assert.match((await run(child.agent)).text, /fork|派生/i);
  assert.equal(calls.length, 1);
});

test('compact: stale external provider with older binding cannot invoke native backend', async t => {
  let nativeCalls = 0;
  const { agent, run, unregister } = await harness(t, { native: async () => { nativeCalls++; return null; } });
  await ask(agent, 'seed');
  agent.model.select(route('legacy'));
  await ask(agent, 'other');
  agent.model.select(route('example'));
  await unregister();
  assert.equal((await run()).kind, 'error');
  assert.equal(nativeCalls, 0);
});

test('compact: busy turn, agent cancellation and five-minute timeout', async t => {
  const { agent, run, fixture, calls } = await harness(t);
  await ask(agent, 'seed');
  send(agent, 'busy');
  assert.equal((await run()).kind, 'error');
  await agent.whenIdle();
  assert.equal(calls.length, 0);
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 300_000);
    return timeout.signal;
  });
  fixture.compact = async ({ signal }) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    signal.throwIfAborted();
  };
  const cancel = run();
  agent.cancel({ kind: 'user' });
  assert.match((await cancel).text, /cancelled/i);
  const pending = run();
  timeout.abort(new DOMException('timeout', 'TimeoutError'));
  assert.match((await pending).text, /unconfirmed/i);
});

test('compact: native cancellation, commit warning and native summary source', async t => {
  let code;
  const { agent, run } = await harness(t, { native: async () => {
    if (code) throw Object.assign(new Error('backend detail'), { name: 'ManualCompactionError', code });
    return { shadowedSeqs: [2], shadowedTokenCount: 10, summarySeq: 4 };
  } });
  agent.model.select(route('native'));
  code = 'cancelled';
  assert.match((await run()).text, /cancelled/i);
  code = 'commit';
  assert.match((await run()).text, /inspect/i);
  code = null;
  assert.equal((await run()).sourceEventSeq, 4);
});

test('compact: each built-in route targets its own binding and reports only confirmed statistics', async t => {
  const { ctx, agent, run } = await harness(t);
  const { createCodexDriver } = await import('../packages/dsh-external-agent-providers/src/drivers/codex.mjs');
  const { createClaudeDriver } = await import('../packages/dsh-external-agent-providers/src/drivers/claude.mjs');
  const { createAntigravityDriver } = await import('../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs');
  const calls = [];
  const drivers = [createCodexDriver(), createClaudeDriver(), createAntigravityDriver()];
  for (const driver of drivers) {
    assert.equal(typeof driver.compact, 'function');
    ctx.externalAgents.registerDriver({
      ...driver, isAvailable: () => true,
      startTurn(input, sink) {
        sink.emit({ type: 'session_bound', sessionId: driver.id + '-thread' });
        sink.emit({ type: 'text_delta', text: 'OK' });
        return { done: Promise.resolve() };
      },
      async compact(input, sink) {
        calls.push([driver.id, input.externalSessionId]);
        sink.emit({ type: 'activity', activity: {
          id: input.operationId, kind: 'compaction', toolName: 'compaction', activityStatus: 'running',
        } });
        return { outcome: 'completed', beforeTokens: 100, afterTokens: 40 };
      },
    }, { discoverOnStart: false });
    agent.model.select(route(driver.provider.id));
    await ask(agent, 'seed ' + driver.id);
  }
  for (const driver of drivers) {
    agent.model.select(route(driver.provider.id));
    const result = await run();
    assert.equal(result.text, '100 → 40 tokens');
  }
  assert.deepEqual(calls, drivers.map(driver => [driver.id, driver.id + '-thread']));
  agent.model.select(route('native'));
  assert.match((await run()).text, /disabled/i);
});

test('compact: explicit driver failure survives a timeout during cleanup', async t => {
  const { agent, run, fixture } = await harness(t);
  await ask(agent, 'seed');
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  fixture.compact = async () => {
    timeout.abort(new DOMException('deadline', 'TimeoutError'));
    throw new Error('native failure');
  };
  assert.match((await run()).text, /native failure/);
});

test('compact: remote cancellation warns that changes may already have taken effect', async t => {
  const { agent, run, fixture } = await harness(t);
  await ask(agent, 'seed');
  fixture.compact = async () => { throw new DOMException('remote stopped', 'AbortError'); };
  const result = await run();
  assert.equal(result.kind, 'error');
  assert.match(result.text, /cancelled.*may already have taken effect/i);
});

test('compact: manual command records one summary with only confirmed statistics', async t => {
  const { agent, ctx, fixture, run } = await harness(t);
  await ask(agent, 'seed');
  for (const [stats, expected] of [
    [{ beforeTokens: 2048, afterTokens: 820, durationMs: 123 }, '2048 → 820 tokens (123 ms)'],
    [{ beforeTokens: 2048 }, 'Context compacted.'],
    [{ durationMs: 0 }, 'Context compacted. (0 ms)'],
  ]) {
    fixture.compact = async () => ({ outcome: 'completed', ...stats });
    assert.equal((await run()).text, expected);
    const done = agent.session.snapshotEvents().at(-1);
    assert.equal(done.type, 'command/done');
    assert.equal(done.data.text, expected);
  }
  assert.equal(ctx.commands.find(agent, 'compact').description, 'Compact older conversation history');
});

test('compact: unloaded selection without binding cannot delegate until a native route is selected', async t => {
  let calls = 0;
  const { agent, run, unregister } = await harness(t, { native: async () => { calls++; return null; } });
  await unregister();
  assert.equal((await run()).kind, 'error');
  assert.equal(calls, 0);
  agent.model.select(route('native'));
  assert.equal((await run()).kind, 'success');
  assert.equal(calls, 1);
});

test('compact: drivers without resume cannot compact a stranded thread', async t => {
  const { fixture, agent, run, calls } = await harness(t);
  fixture.capabilities = { resume: false };
  await ask(agent, 'seed');
  assert.ok(readCliBinding(agent.session, fixture.id));
  assert.match((await run()).text, /resume/i);
  assert.equal(calls.length, 0);
});

test('auto compaction records ignorable progress and continues the same turn', async t => {
  const { agent, fixture, run } = await harness(t);
  fixture.startTurn = (_, sink) => {
    sink.emit({ type: 'session_bound', sessionId: 'original' });
    for (const activityStatus of ['running', 'completed']) {
      sink.emit({ type: 'activity', id: 'abc', kind: 'compaction', activityStatus });
    }
    sink.emit({ type: 'activity', activity: { id: 'file', kind: 'file', toolName: 'read', activityStatus: 'completed' } });
    sink.emit({ type: 'text_delta', text: 'continued' });
    return { done: Promise.resolve() };
  };
  await ask(agent, 'go');
  const events = JSON.parse(JSON.stringify(agent.session.snapshotEvents()));
  const rows = events.filter(e => e.type === 'plugin:dsh-external-agents/compaction');
  assert.deepEqual(rows.map(e => [e.ignorable, e.data.turn, e.data.id, e.data.status]),
    [[true, 1, 'abc', 'running'], [true, 1, 'abc', 'completed']]);
  const rest = JSON.stringify(events.filter(e => e.seq > rows[1].seq));
  assert.match(rest, /read/);
  assert.match(rest, /continued/);
  assert.equal((await run()).kind, 'success');
});

test('compact registration preserves later agent creation guards', async t => {
  const { ctx } = await harness(t);
  ctx.on('agent/created', () => { throw new Error('guard rejected'); });
  await assert.rejects(() => ctx.agents.create({
    sessionId: 'guarded', agentOptions: route('example'),
  }), /guard rejected/);
});
