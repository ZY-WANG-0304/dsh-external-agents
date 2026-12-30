import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import Official from '@deepseek-ai/dsh-agent-loop';
import Compaction from '@deepseek-ai/dsh-compaction-basic';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import Projections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import Hybrid from '../packages/dsh-hybrid-agent-loop/src/index.mjs';

const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
const textOf = message => message.content.map(block => block.text).join('');
const cancel = (agent, keepInbox) => agent.cancel({ kind: 'user' }, { keepInbox });
const switchModel = agent => agent.model.select({ provider: 'mock-native', model: 'second' });
const snapshot = agent => {
  const { view } = agent.ctx.sessionProjections.stateOf(agent.session, 'admitting');
  return {
    nextTurn: agent.inbox.nextTurn.map(textOf), nextStep: agent.inbox.nextStep.map(textOf),
    admitting: view.admitting.map(textOf),
    settled: view.settled.map(({ outcome, seq }) => [outcome, seq]),
    status: agent.status, selection: agent.model.current(),
  };
};

class Probe extends LlmAdapter {
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 64000 } };
  }

  async *stream(request) {
    this.requests.push({ provider: request.provider, model: request.model, purpose: request.purpose,
      tools: request.tools, messages: request.messages.map(message => [message.role, message.content]) });
    const first = this.requests.length === 1;
    if (first && (this.scenario.retry || this.scenario.fail)) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'retry probe' } } };
      return;
    }
    const block = first && this.scenario.tool
      ? { type: 'tool-call', id: 'probe-call', name: 'ping', arguments: this.scenario.args ?? '{}' }
      : { type: 'text', text: 'reply' };
    yield { type: 'block-start', index: 0, blockType: block.type };
    if (block.type === 'text') yield { type: 'text-delta', index: 0, text: block.text };
    if (first) this.scenario.during?.(this.agent);
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: this.scenario.finish ?? 'stop' } };
  }
}

async function observe(loop, scenario) {
  const root = mkdtempSync(join(tmpdir(), 'native-diff-'));
  const ctx = new Context();
  const trace = [];
  const requests = [];
  const ends = [];
  const previousConfig = process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
  try {
    process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = join(root, 'drivers.json');
    if (scenario.disabled) writeFileSync(process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH,
      JSON.stringify({ providers: { hidden: { enabled: false } } }));
    await ctx.plugin(Jsonl, { root });
    for (const service of [LlmRuntime, SessionStore, SessionData, Projections, SystemPrompt,
      Tools, NativeRegistry, AgentRegistry, loop]) await ctx.plugin(service, {});
    if (scenario.compact) {
      await ctx.plugin(TokenMeter, {});
      await ctx.plugin(Compaction, { auto: false });
    }
    const probe = new Probe();
    ctx.llm.registerAdapter(['mock-native'], probe);
    if (scenario.hidden && ctx.get('externalAgents')) ctx.externalAgents.registerDriver({
      contractVersion: 1, id: 'hidden', provider: { id: scenario.hidden, displayName: 'Hidden' },
      ui: { shortLabel: 'Hidden', iconKey: 'hidden', order: 1 }, initialModels: [{ id: 'probe', name: 'Probe' }],
      capabilities: { permissions: ['default'] }, isAvailable: () => false,
      startTurn() { trace.push('unexpected external dispatch'); return { done: Promise.resolve() }; },
    }, { exposeUnavailable: false, discoverOnStart: false });
    assert.ok(ctx.llm.listProviders().some(provider => provider.id === 'mock-native'));
    const handle = await ctx.agents.create({
      sessionId: 'native-diff', agentOptions: { provider: 'mock-native', model: 'probe' }, meta: { cwd: root },
    });
    let { agent } = handle;
    Object.assign(probe, { agent, scenario, requests });
    if (scenario.tool) ctx.tools.register({
      name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      execute: async () => {
        trace.push('ping');
        if (scenario.tool === 'throw') throw new Error('probe tool error');
        if (scenario.tool === 'cancel') cancel(agent, true);
        return 'pong';
      },
    });
    for (const action of ['inserted', 'claimed', 'discarded']) {
      ctx.on(`agent/inbox/${action}`, ({ message }) => trace.push([action, textOf(message)]));
    }
    ctx.on('agent/status', ({ status }) => trace.push(['status', status]));
    ctx.on('agent/error', ({ turn, step, error }) => trace.push(['error', turn, step, error.message]));
    ctx.on('agent/assistant-stream', ({ frame: { time, ...frame } }) => trace.push(['stream', frame]));
    if (scenario.policy) ctx.on('tools/pre-execute', () => ({ kind: scenario.policy, reason: 'policy probe' }));
    if (scenario.context) ctx.on('tools/post-execute', () => ({ kind: 'accept', additionalContexts: [user('tool context')] }));
    if (scenario.conclude) ctx.on('tools/execute', (execution, next) => {
      execution.concludeTurn();
      return next();
    });
    if (scenario.request) ctx.on('agent/request', scenario.request);
    if (scenario.retry) ctx.on('agent/request-finish', ({ turn, step, reason }, next) => {
      if (reason.kind !== 'error') return next();
      trace.push(['retry', turn, step]);
      return { kind: 'retry', beforeResend: () => trace.push('beforeResend') };
    });
    ctx.on('agent/pre-step', async ({ turn, step, messages }, next) => {
      trace.push(['pre', turn, step, messages.map(textOf)]);
      return scenario.pre ? scenario.pre(next, agent) : next();
    });
    let stops = 0;
    ctx.on('agent/turn-stopping', ({ turn }) => {
      trace.push(['stopping', turn]);
      if (++stops === 1) scenario.stopping?.(agent);
    });
    let endError;
    ctx.on('session/event', (session, { type, data }) => {
      if (session !== agent.session) return;
      trace.push([type, data.turn, data.step, data.interrupted, data.message?.content,
        type === 'user/message' ? data.content : undefined, data.target, data.start, data.removedCount]);
      if (type === 'step/end' && data.step === 1 && data.turn === 1 && scenario.microtask) {
        queueMicrotask(() => scenario.microtask(agent));
      }
      if (type === 'turn/end') {
        ends.push(data.reason.kind);
        if (ends.length === 1) {
          try { scenario.end?.(agent); } catch (error) { endError = error; }
        }
      }
    });
    scenario.before?.(agent);
    const maintenance = scenario.maintenance && agent.runMaintenance(async () => { await Promise.resolve(); });
    agent.followup(user(scenario.compact ? 'sample input '.repeat(500) : 'A'));
    if (scenario.queue) agent.followup(user('B'));
    if (scenario.peer) {
      const peer = await ctx.agents.create({ sessionId: 'peer', agentOptions: { provider: 'mock-native', model: 'peer' }, meta: { cwd: root } });
      peer.agent.followup(user('peer'));
      await peer.agent.whenIdle();
      trace.push(['peer', snapshot(peer.agent)]);
      await peer.dispose();
    }
    if (maintenance) await maintenance;
    await agent.whenIdle();
    if (endError) throw endError;
    if (scenario.wake) {
      assert.equal(agent.inbox.hasPending, true);
      agent.wake();
      await agent.whenIdle();
      assert.equal(agent.inbox.hasPending, false);
    }
    if (scenario.compact) {
      const result = await ctx.compaction.compactNow(agent, new AbortController().signal);
      assert.ok(result?.shadowedSeqs.length, 'compaction must replace history');
      agent.followup(user('after compact'));
      await agent.whenIdle();
    }
    if (scenario.resume) {
      await handle.dispose();
      agent = (await ctx.agents.resume({ resumeSessionId: 'native-diff' })).agent;
      probe.agent = agent;
      trace.push(['restored', snapshot(agent)]);
      agent.followup(user('after resume'));
      await agent.whenIdle();
    }
    const recovery = [];
    if (scenario.cuts) {
      const events = agent.session.snapshotEvents();
      for (const [index, event] of events.entries()) {
        if (!['agent/inbox/spliced', 'turn/start', 'step/start', 'user/message', 'assistant/message',
          'tool/call', 'tool/result', 'step/end', 'turn/end'].includes(event.type)) continue;
        const id = `cut-${index}`;
        const seed = events.slice(0, index + 1);
        const data = await ctx.sessionData.create(id, { cwd: root }, { seed });
        await data.flush();
        await data.close();
        const restored = await ctx.agents.resume({ resumeSessionId: id });
        recovery.push([event.type, snapshot(restored.agent), restored.agent.session.snapshotEvents()
          .slice(seed.length).map(entry => [entry.type, entry.data.reason?.kind, entry.data.result?.isError])]);
        await restored.dispose();
      }
    }
    return { ends, ...snapshot(agent), requests, trace: trace.slice(), recovery };
  } finally {
    if (previousConfig === undefined) delete process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
    else process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = previousConfig;
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

const scenarios = {
  'single prompt': {},
  'second native session': { peer: true, calls: 2 },
  'queued followup': { queue: true, calls: 2 },
  'wake behind maintenance': { maintenance: true },
  'replace queued followup': { queue: true, during: agent => agent.inbox.replace(agent.inbox.nextTurn[0].id, user('C')), calls: 2 },
  'remove queued followup': { queue: true, during: agent => agent.inbox.remove(agent.inbox.nextTurn[0].id) },
  'prepend queued followup': { queue: true, during: agent => agent.inbox.prepend('next-turn', user('C')), calls: 3 },
  'simultaneous steer, inject and followup': { queue: true, calls: 3, during(agent) {
    agent.steer(user('X')); agent.inject(user('Y')); agent.steer(user('Z'));
  } },
  'switch native model between turns': { queue: true, during: switchModel, calls: 2 },
  'switch native model between steps': { during(agent) { switchModel(agent); agent.steer(user('B')); }, calls: 2 },
  'unavailable unrelated driver': { hidden: 'other' },
  'unavailable driver sharing native provider': { hidden: 'mock-native' },
  'disabled driver sharing native provider': { hidden: 'mock-native', disabled: true },
  'idle inject before followup': { before: agent => agent.inject(user('context')) },
  'in-flight inject': { during: agent => agent.inject(user('context')), calls: 2 },
  'in-flight steer': { during: agent => agent.steer(user('B')), calls: 2 },
  'steer at turn-stopping': { stopping: agent => agent.steer(user('B')), calls: 2 },
  'inject at turn-stopping': { stopping: agent => agent.inject(user('B')), calls: 2 },
  'followup at turn-stopping': { stopping: agent => agent.followup(user('B')), calls: 2 },
  'steer in step/end microtask': { microtask: agent => agent.steer(user('B')), calls: 2 },
  'cancel in step/end microtask': { microtask: agent => cancel(agent, true), reason: 'aborted' },
  'followup in step/end microtask': { microtask: agent => agent.followup(user('B')), calls: 2 },
  'inject in step/end microtask': { microtask: agent => agent.inject(user('B')), calls: 2 },
  'steer before stopping listener injects': { microtask: agent => agent.steer(user('B')),
    stopping: agent => agent.inject(user('hook')), calls: 2 },
  'cancel after failed step': { fail: true, microtask: agent => cancel(agent, true), reason: 'error' },
  'steer after tool step': { tool: true, microtask: agent => agent.steer(user('B')), calls: 3 },
  'switch model after tool step': { tool: true, microtask: switchModel, calls: 2 },
  'cancel after tool step': { tool: true, microtask: agent => cancel(agent, true), reason: 'aborted' },
  'pre-step exception': { pre() { throw new Error('pre failed'); }, calls: 0, reason: 'error' },
  'cancel before step and retain claim': { pre(next, agent) { cancel(agent, true); return next(); }, calls: 0, reason: 'aborted' },
  'cancel before step and discard claim': { pre(next, agent) { cancel(agent, false); return next(); }, calls: 0, reason: 'aborted' },
  'pre-step reject': { pre: () => ({ kind: 'reject' }), calls: 0, reason: 'blocked' },
  'pre-step rewrite': { pre: async next => ({ ...await next(), messages: [user('replacement')] }) },
  'tool call and continuation': { tool: true, calls: 2 },
  'throwing tool': { tool: 'throw', calls: 2 },
  'malformed tool arguments': { tool: true, args: '{', calls: 2 },
  'tool policy denial': { tool: true, policy: 'deny', calls: 2 },
  'tool approval without approver': { tool: true, policy: 'ask', calls: 2 },
  'tool additional context': { tool: true, context: true, calls: 2 },
  'tool concludes turn': { tool: true, conclude: true },
  'tool concludes with additional context': { tool: true, conclude: true, context: true, calls: 2 },
  'request route change refused': { request: async (event, next) => ({ ...await next(), model: 'invalid' }), reason: 'error', calls: 0 },
  'cancel during tool': { tool: 'cancel', reason: 'aborted' },
  'tool and concurrent steer': { tool: true, during: agent => agent.steer(user('B')), calls: 2 },
  'max tokens': { finish: 'max-tokens', reason: 'max-tokens' },
  'unhandled request failure': { fail: true, reason: 'error' },
  'manual compaction and next prompt': { compact: true, calls: 3 },
  'resume completed session': { resume: true, calls: 2 },
  'resume after tool call': { resume: true, tool: true, calls: 3 },
  'recover native log prefixes': { cuts: true, queue: true, calls: 2 },
  'recover tool log prefixes': { cuts: true, tool: true, calls: 2 },
  'recover interleaved input': { cuts: true, queue: true, during: agent => agent.steer(user('C')), calls: 3 },
  'request error retry': { retry: true, calls: 2 },
  'cancel mid-stream and clear': { queue: true, during: agent => cancel(agent, false), reason: 'aborted' },
  'cancel mid-stream and retain': { queue: true, during: agent => cancel(agent, true), reason: 'aborted' },
  'wake after cancel': { during: agent => { cancel(agent, false); agent.steer(user('fresh')); }, reason: 'aborted', calls: 2 },
  'cancel at turn-stopping and clear': { queue: true, stopping: agent => cancel(agent, false), reason: 'aborted' },
  'cancel at turn-stopping and retain': { queue: true, stopping: agent => cancel(agent, true), reason: 'aborted' },
  'cancel at turn/end and retain': { queue: true, end: agent => cancel(agent, true), calls: 2 },
  'cancel at turn/end without pending input': { end: agent => cancel(agent, true) },
  'cancel in turn/end microtask': { queue: true, end: agent => queueMicrotask(() => cancel(agent, true)) },
  'steer in turn/end microtask': { end: agent => queueMicrotask(() => agent.steer(user('B'))) },
  'wake queued steer after turn end': { end: agent => queueMicrotask(() => agent.steer(user('B'))), wake: true, calls: 2 },
  'queued model switch in step/end microtask': { queue: true, microtask: switchModel, calls: 2 },
  'retry then cancel at turn/end': { retry: true, queue: true, end: agent => cancel(agent, true), calls: 3 },
};

const baseline = readFileSync(new URL('./native-baseline.txt', import.meta.url), 'utf8').trim().split(/\r?\n/);
assert.deepEqual(Object.keys(scenarios).sort(), baseline.sort(), 'Review changes to the native scenario inventory');

for (const [name, scenario] of Object.entries(scenarios)) {
  test(`native parity: ${name}`, async () => {
    const expected = await observe(Official, scenario);
    assert.equal(expected.ends[0], scenario.reason ?? 'completed', 'official turn outcome');
    assert.equal(expected.requests.length, scenario.calls ?? 1, 'official request count');
    if (scenario.retry) assert.equal(expected.trace.filter(item => item === 'beforeResend').length, 1);
    if (scenario.tool) assert.equal(expected.trace.includes('ping'), !scenario.policy);
    if (scenario.context) assert.match(JSON.stringify(expected.requests.at(-1)), /tool context/);
    const actual = await observe(Hybrid, scenario);
    assert.deepEqual(actual, expected);
  });
}
