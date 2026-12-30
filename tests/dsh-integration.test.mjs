/**
 * Full DSH 0.4.1-alpha.1 Cordis runtime integration & Session Format V4 persistence tests.
 *
 * Boots real DSH core services (`sessions`, `sessionProjections`, `sessionPersistence`
 * JSONL backend, `llm`, `tools`, `systemPrompt`, `agents`, `sandboxPolicy`, `approval`)
 * alongside the plugin suite:
 *   - `dsh-external-agent-providers`
 *   - `dsh-hybrid-agent-loop`
 *   - `dsh-turn-rollback`
 *   - `dsh-external-host-bridge`
 *
 * Verifies:
 *   1. Native `ctx.llm.listModels()` and `resolveModel()` expose external CLI providers & efforts.
 *   2. External CLI turn emits streaming frames, tool calls, tool results, approvals, and usage.
 *   3. Persisted JSONL session reloads cleanly through DSH's strict fail-closed V4 validator.
 *   4. Mid-session switching: `local-codex` -> native LLM -> back to `local-codex` (resumes thread
 *      with incremental handoff) -> `local-claude` (full handoff) works on the SAME DSH Session.
 *   5. Same-provider resume reuses durable `plugin:dsh-external-agents/cli-binding` without redundant handoff.
 *   6. Aborted external CLI turn closes pending tool calls cleanly (`ToolCallRecovery`) and survives V4 reload.
 *   7. Per-turn Git checkpointing records snapshots and safely rolls back workspace changes.
 */

import assert from 'node:assert/strict';
import { checkDriverTurn } from '../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import SessionStore, { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { SessionId } from '@deepseek-ai/dsh-session';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPromptRegistry from '@deepseek-ai/dsh-system-prompt';
import ToolRegistry from '@deepseek-ai/dsh-tools';
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import ApprovalService from '@deepseek-ai/dsh-user-approval';
import * as AntigravityDriverPlugin from '../packages/dsh-external-agent-providers/src/antigravity-plugin.mjs';
import * as ClaudeDriverPlugin from '../packages/dsh-external-agent-providers/src/claude-plugin.mjs';
import * as CodexDriverPlugin from '../packages/dsh-external-agent-providers/src/codex-plugin.mjs';
import * as ExternalAgentUiPlugin from '../packages/dsh-external-agent-providers/src/index.mjs';
import ExternalHostBridgeService from '../packages/dsh-external-host-bridge/src/index.mjs';
import HybridAgentLoop, {
  CLI_BINDING_RECORD_TYPE,
  readCliBinding,
} from '../packages/dsh-hybrid-agent-loop/src/index.mjs';
const TurnRollbackService = process.env.DSH_ROLLBACK_MODULE
  ? (await import(process.env.DSH_ROLLBACK_MODULE)).default : null;

class MockNativeLlmAdapter extends LlmAdapter {
  constructor() {
    super();
    this.requests = [];
  }
  providerInfo(provider) {
    return { id: provider, name: 'Mock Native LLM' };
  }
  async listModels(provider) {
    return [{ provider, id: 'mock-native-1', name: 'Mock Native 1' }];
  }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 64000 } };
  }
  async *stream(options) {
    this.requests.push(options);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'Native reply from mock LLM.' };
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: 'Native reply from mock LLM.' },
    };
    yield { type: 'usage', usage: { inputTokens: 42, outputTokens: 12 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

function userTextMessage(text) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  });
}

function createMockDriver({
  id,
  providerId,
  displayName,
  shortLabel = displayName,
  iconKey = id,
  order = 10,
  capabilities = {},
  initialModels = [{ id: 'default', name: `${displayName} Default`, reasoningEfforts: ['low', 'medium', 'high'] }],
  onTurn,
}) {
  return {
    contractVersion: 1,
    id,
    provider: { id: providerId, displayName },
    ui: { shortLabel, iconKey, order },
    capabilities: {
      resume: true,
      steer: false,
      mcpServers: true,
      reasoningEffort: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text'],
      ...capabilities,
    },
    initialModels,
    isAvailable: () => true,
    startTurn(input, sink) {
      let steerFn = null;
      const done = Promise.resolve(
        onTurn({
          engine: id,
          cwd: input.cwd,
          text: input.prompt,
          model: input.model,
          reasoning: input.reasoningEffort,
          permission: input.permission,
          session: input.externalSessionId,
          mcpServers: input.mcpServers,
          skills: input.skills,
          env: input.env,
          signal: input.signal,
          sink,
          bind: (sessionId) => sink.emit({ type: 'session_bound', sessionId }),
          onSteer: (fn) => { steerFn = fn; },
          output: (role, text, info) => {
            if (role === 'reasoning') {
              sink.emit({ type: 'reasoning_delta', text, ...(info?.id ? { itemId: info.id } : {}) });
              return;
            }
            sink.emit({
              type: 'text_delta',
              text,
              ...(info?.id ? { itemId: info.id } : {}),
              ...(info?.replace ? { replace: true } : {}),
            });
          },
          activity: (activity) => sink.emit({ type: 'activity', activity }),
          usage: (usage) => sink.emit({ type: 'usage', usage }),
          approve: async (req) => {
            const res = await sink.request({
              kind: 'approval',
              toolName: req.toolName,
              reason: req.reason,
              detail: req.detail,
              rawInput: req.rawInput,
            });
            return Boolean(res?.allow);
          },
        }),
      ).then(() => undefined);
      return {
        done,
        steer: async (steerText, imagePaths) => {
          if (!steerFn) return false;
          await steerFn(steerText, imagePaths);
          return true;
        },
      };
    },
  };
}

function registerMockBuiltinDrivers(ctx, onTurn) {
  const disposers = [
    ctx.externalAgents.registerDriver(
      createMockDriver({
        id: 'codex',
        providerId: 'local-codex',
        displayName: 'Codex',
        shortLabel: 'Codex',
        iconKey: 'codex',
        order: 10,
        capabilities: { steer: true },
        onTurn,
      }),
      { discoverOnStart: false, exposeUnavailable: true },
    ),
    ctx.externalAgents.registerDriver(
      createMockDriver({
        id: 'claude',
        providerId: 'local-claude',
        displayName: 'Claude Code',
        shortLabel: 'Claude',
        iconKey: 'claude',
        order: 20,
        initialModels: [
          { id: 'sonnet', name: 'Claude Sonnet', reasoningEfforts: ['low', 'medium', 'high'] },
          { id: 'opus', name: 'Claude Opus', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
        ],
        onTurn,
      }),
      { discoverOnStart: false, exposeUnavailable: true },
    ),
    ctx.externalAgents.registerDriver(
      createMockDriver({
        id: 'antigravity',
        providerId: 'local-antigravity',
        displayName: 'Antigravity',
        shortLabel: 'Antigravity',
        iconKey: 'antigravity',
        order: 30,
        capabilities: { permissions: ['default', 'full'] },
        onTurn,
      }),
      { discoverOnStart: false, exposeUnavailable: true },
    ),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

async function bootTestHarness(workspaceDir, sessionsDir, { withRegistry = true, nativeLoop = false, loadBuiltinSubpathPlugins = false } = {}) {
  const ctx = new Context();
  const fibers = [
    ctx.plugin(SessionStore),
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(JsonlPersistence, { root: sessionsDir }),
    ctx.plugin(LlmRuntime),
    ctx.plugin(SystemPromptRegistry, { personaPrefix: 'Test Harness' }),
    ctx.plugin(ToolRegistry),
    ...(withRegistry ? [ctx.plugin(NativeRegistry)] : []),
    ctx.plugin(PersistedSessionData),
    ctx.plugin(AgentRegistry),
    ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }),
    ctx.plugin(ApprovalService, { policy: 'ask' }),
    ctx.plugin(ExternalHostBridgeService, { enabled: true }),
    nativeLoop ? ctx.plugin((await import("../upstream/dsh-agent-loop/index.js")).default, {}) : ctx.plugin(HybridAgentLoop, { agents: [] }),
    ...(!nativeLoop ? [ctx.plugin(ExternalAgentUiPlugin)] : []),
    ...(TurnRollbackService ? [ctx.plugin(TurnRollbackService, { enabled: true })] : []),
  ];
  if (loadBuiltinSubpathPlugins) {
    fibers.push(
      ctx.plugin(CodexDriverPlugin, { discoverOnStart: false, exposeUnavailable: true }),
      ctx.plugin(ClaudeDriverPlugin, { discoverOnStart: false, exposeUnavailable: true }),
      ctx.plugin(AntigravityDriverPlugin, { discoverOnStart: false, exposeUnavailable: true }),
    );
  }

  for (const fiber of fibers) {
    await fiber.await();
  }
  const mockNative = new MockNativeLlmAdapter();
  ctx.llm.registerAdapter(['mock-native'], mockNative);

  return { ctx, mockNative };
}

const routeSelection = provider => ({ provider, model: provider === 'mock-native' ? 'mock-native-1' : 'default' });

for (const live of process.env.DSH_SEMANTIC_LIVE === '1' ? [false, true] : [false]) {
  test(`semantic continuity: switch, reload, fork and isolation (${live ? 'real Codex and Claude' : 'recorded prompts'})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'semantic-'));
    const { ctx, mockNative } = await bootTestHarness(root, join(root, 'sessions'));
    t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
    const calls = [];
    const codex = live && (await import('../packages/dsh-external-agent-providers/src/drivers/codex.mjs')).createCodexDriver();
    const claude = live && (await import('../packages/dsh-external-agent-providers/src/drivers/claude.mjs')).createClaudeDriver();
    const runLive = (driver, input, sink) => driver.startTurn({ ...input, cwd: root, permission: 'readOnly',
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(90000)]) },
    { emit: sink.emit, request: async () => ({ kind: 'approval', allow: false }) });
    let secondPrompt;
    ctx.externalAgents.registerDriver({
      contractVersion: 1, id: 'second', provider: { id: 'second', displayName: 'Second' },
      startTurn(input, sink) {
        secondPrompt = input.prompt;
        if (live) return runLive(claude, input, sink);
        sink.emit({ type: 'text_delta', text: 'Python' });
        return { done: Promise.resolve() };
      },
    });
    let simulateMissing = false;
    ctx.externalAgents.registerDriver({
      contractVersion: 1, id: 'semantic', provider: { id: 'semantic', displayName: 'Semantic' },
      capabilities: { fork: true, forkAtTurn: true, permissions: ['default', 'readOnly'] },
      startTurn(input, sink) {
        calls.push(input);
        if (live) return runLive(codex, { ...input,
          externalSessionId: simulateMissing && input.externalSessionId ? crypto.randomUUID() : input.externalSessionId,
        }, sink);
        sink.emit({ type: 'session_bound', sessionId: input.externalSessionId ?? (input.forkFromSessionId ? 'child' : 'parent'), turnId: `T${calls.length}` });
        sink.emit({ type: 'text_delta', text: 'OK' });
        return { done: Promise.resolve() };
      },
    }, { discoverOnStart: false });
    const ask = async (agent, provider, text) => {
      agent.model.select(routeSelection(provider));
      agent.followup(userTextMessage(text));
      await agent.whenIdle();
      const reason = agent.session.snapshotEvents().at(-1).data.reason;
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      return agent.session.deriveMessages().filter(message => message.role === 'assistant').at(-1).content
        .filter(block => block.type === 'text').map(block => block.text).join('').trim();
    };
    const parent = await ctx.agents.create({ sessionId: 'semantic-parent', meta: { cwd: root }, agentOptions: routeSelection('semantic') });
    await ask(parent.agent, 'semantic', 'No tools. Project Alpha71 uses Python. Keep code LIME82. Reply OK only.');
    const original = readCliBinding(parent.agent.session);
    const recalled = await ask(parent.agent, 'second', 'No tools. Rename project to Beta39. Replace language with Rust. Output only the original programming language.');
    assert.match(secondPrompt, /Alpha71.*Python.*LIME82.*Beta39.*Rust/s);
    if (!live) assert.equal(recalled, 'Python');
    await ask(parent.agent, 'mock-native', 'No dependencies.');
    const boundary = parent.agent.session.snapshotEvents().at(-1).seq;
    await parent.dispose();
    const restored = await ctx.agents.resume({ resumeSessionId: 'semantic-parent' });
    const query = 'No tools. Output only current project|language|code|dependencies (none if forbidden), no spaces.';
    const resumed = await ask(restored.agent, 'semantic', query);
    await ask(restored.agent, 'semantic', 'No tools. Rename project to Future55. Reply OK only.');
    const data = await restored.agent.session.readonlyView().fork('semantic-child', { at: boundary });
    const child = await ctx.agents.createFromData(data, { mode: 'create', agentOptions: routeSelection('semantic') });
    const branch = await ask(child.agent, 'semantic', query);
    await ask(child.agent, 'semantic', 'No tools. Rename project to Child44. Reply OK only.');
    const final = await ask(restored.agent, 'semantic', query);
    assert.match(JSON.stringify(mockNative.requests[0].messages), /Alpha71.*LIME82.*Beta39/s);
    assert.doesNotMatch(JSON.stringify(child.agent.session.deriveMessages()), /Future55/);
    assert.doesNotMatch(JSON.stringify(restored.agent.session.deriveMessages()), /Child44/);
    assert.equal(calls[1].externalSessionId, original.externalSessionId);
    assert.equal(calls[3].forkFromSessionId, original.externalSessionId);
    assert.equal(calls[3].forkAtTurnId, original.externalTurnId);
    assert.notEqual(calls[4].externalSessionId, original.externalSessionId);
    assert.equal(calls[5].externalSessionId, original.externalSessionId);
    for (const { prompt } of [calls[1], calls[3]]) {
      if (live) {
        assert.match(prompt, /Beta39.*Rust.*No dependencies.*current project/s);
        if (recalled) assert.ok(prompt.includes(`Assistant: ${recalled}`));
      } else {
        assert.deepEqual(prompt.match(/Alpha71|LIME82|Beta39|Rust|Python|No dependencies|Future55|current project/g), ['Beta39', 'Rust', 'Python', 'No dependencies', 'current project']);
      }
    }
    assert.doesNotMatch(calls[5].prompt, /Child44|Beta39|Alpha71|Future55/);
    if (live) {
      simulateMissing = true;
      const rebuilt = await ask(restored.agent, 'semantic', query);
      assert.equal(calls.length, 8);
      assert.equal(calls[7].externalSessionId, undefined);
      assert.match(calls[7].prompt, /Alpha71.*LIME82.*Beta39.*Rust.*Future55/s);
      assert.doesNotMatch(calls[7].prompt, /Child44/);
      assert.notEqual(readCliBinding(restored.agent.session).externalSessionId, original.externalSessionId);
      t.diagnostic(JSON.stringify({ recalled, resumed, branch, final, rebuilt }));
    }
    await child.dispose();
    await restored.dispose();
  });
}

for (const [first, next] of [['alpha', 'beta'], ['alpha', 'mock-native'], ['mock-native', 'alpha']]) {
  for (const method of ['inject', 'steer']) {
    test(`turn route: ${first} to ${next} with ${method}`, async t => {
      const root = mkdtempSync(join(tmpdir(), 'turn-route-'));
      const { ctx, mockNative } = await bootTestHarness(root, join(root, 'sessions'));
      t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
      const calls = [], contexts = [], selections = [];
      ctx.on('agent/pre-step', ({ modelSelection }, nextStep) => {
        selections.push(modelSelection.provider);
        return nextStep();
      });
      for (const id of ['alpha', 'beta']) {
        ctx.externalAgents.registerDriver(createMockDriver({ id, providerId: id, displayName: id,
          onTurn({ output }) { calls.push(id); output('assistant', 'OK'); },
        }));
      }
      ctx.externalAgents.registerTurnContributor({ id: 'route-observer', prepare(info) {
        contexts.push(info.modelSelection?.provider);
      } });
      const { agent } = await ctx.agents.create({ sessionId: 'route', meta: { cwd: root }, agentOptions: routeSelection(first) });
      const inputs = ['A', 'B', 'C'].map(text => userTextMessage(text));
      let switched = false;
      ctx.on('agent/turn-stopping', () => {
        if (switched) return;
        switched = true;
        agent.model.select(routeSelection(next));
        agent[method](inputs[1]);
        agent.followup(inputs[2]);
      });
      agent.followup(inputs[0]);
      await agent.whenIdle();
      const events = agent.session.snapshotEvents();
      const expected = [first, first, next];
      assert.deepEqual(events.filter(event => event.type === 'step/start').map(event => event.data.turn), [1, 1, 2]);
      assert.deepEqual(selections, expected);
      assert.deepEqual(events.filter(event => event.type === 'request/context').map(event => event.data.provider), [first, next]);
      assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['completed', 'completed']);
      const { view } = ctx.sessionProjections.stateOf(agent.session, 'admitting');
      assert.deepEqual(view.admitting, []);
      for (const { id } of inputs) {
        const message = events.find(event => event.type === 'user/message' && event.data.id === id);
        assert.ok(message);
        assert.deepEqual(view.settled.filter(entry => entry.id === id).map(({ outcome, seq }) => [outcome, seq]),
          [['committed', message.seq]]);
      }
      assert.deepEqual(calls, expected.filter(provider => provider !== 'mock-native'));
      assert.deepEqual(contexts, calls);
      assert.equal(mockNative.requests.length, 3 - calls.length);
      assert.equal(agent.model.current().provider, next);
    });
  }
}

if (process.env.YI_DRIVER_DIR) test('independent Yi v1: register, run, resume and unload', async t => {
  const dir = process.env.YI_DRIVER_DIR;
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'dsh-external-agent-yi');
  const plugin = await import(pathToFileURL(join(dir, manifest.main)));
  const root = mkdtempSync(join(tmpdir(), 'yi-integration-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  const binaryPath = join(root, 'yi-agent');
  const modelsPath = join(root, 'models.json');
  writeFileSync(modelsPath, JSON.stringify({ models: [{ name: 'probe' }] }));
  writeFileSync(binaryPath, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
let route;
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'thread/start') route = 'fresh';
  if (method === 'thread/resume') route = 'resume:' + params.threadId;
  send({ id, result: { thread_id: 'yi-thread' } });
  if (method === 'turn/start') {
    require('node:fs').appendFileSync(${JSON.stringify(join(root, 'yi-inputs.jsonl'))}, JSON.stringify(params.input) + '\\n');
    send({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'reply', text: route } } });
    send({ method: 'turn/completed', params: { status: 'completed' } });
  }
});
`, { mode: 0o755 });
  const load = () => ctx.plugin(plugin, { binaryPath, modelsPath, discoverOnStart: false });
  const fiber = load();
  await fiber.await();
  const provider = 'local-yi-agent';
  const driver = ctx.externalAgents.getDriverByProvider(provider);
  assert.equal(driver.contractVersion, 1);
  assert.equal(driver.getBinaryPath(), binaryPath);
  assert.equal(driver.capabilities.mcpServers, false);
  assert.equal(ctx.externalAgents.resolveModel(provider, 'probe').id, 'probe');
  const events = await checkDriverTurn(driver, {
    cwd: root, model: 'probe', prompt: 'check', permission: 'default', planMode: false,
    attachments: [], env: {}, mcpServers: {}, signal: new AbortController().signal,
  }, { emit() {}, request: async () => ({ kind: 'approval', allow: false }) });
  assert.ok(events.some(event => event.type === 'text_delta' && event.text === 'fresh'));
  const { agent } = await ctx.agents.create({ sessionId: 'yi-probe', meta: { cwd: root }, agentOptions: { provider, model: 'probe' } });
  for (const text of ['A', 'B']) {
    agent.followup(userTextMessage(text));
    await agent.whenIdle();
    assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
  }
  const replies = agent.session.deriveMessages().filter(message => message.role === 'assistant');
  assert.deepEqual(replies.map(message => message.content[0].text), ['fresh', 'resume:yi-thread']);
  agent.model.select(routeSelection('mock-native'));
  agent.followup(userTextMessage(`BEGIN83${'x'.repeat(60000)}END83`));
  await agent.whenIdle();
  agent.model.select({ provider, model: 'probe' });
  agent.followup(userTextMessage('CHECK84'));
  await agent.whenIdle();
  const inputs = readFileSync(join(root, 'yi-inputs.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(inputs.length, 4);
  const prompt = inputs.at(-1)[0].text;
  assert.match(prompt, /BEGIN83.*truncated.*END83.*CHECK84/s);
  assert.doesNotMatch(prompt, /dsh_session_history|User: A\b|User: B\b/);
  await fiber.dispose();
  assert.equal(ctx.externalAgents.isExternalProvider(provider), false);
  await load().await();
  assert.equal(ctx.externalAgents.isExternalProvider(provider), true);
});

test('DSH full Cordis runtime: external CLI turn, approval, V4 JSONL reload, provider switch, and optional turn rollback', async () => {
  assert.equal(CLI_BINDING_RECORD_TYPE, 'plugin:dsh-external-agents/cli-binding');
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-it-'));
  const workspaceDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  try {
    execFileSync('git', ['init', '-b', 'main', workspaceDir]);
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspaceDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspaceDir });
    writeFileSync(join(workspaceDir, 'app.txt'), 'initial\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: workspaceDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir });

    const { ctx, mockNative } = await bootTestHarness(workspaceDir, sessionsDir);

    try {
      const approvalsAsked = [];
      ctx.on('approval/request', async (req) => {
        approvalsAsked.push({ toolName: req.toolName, reason: req.reason });
        return 'allowed-once';
      });

      const cliCalls = [];
      registerMockBuiltinDrivers(ctx, async (run) => {
        cliCalls.push({
          engine: run.engine,
          text: run.text,
          model: run.model,
          reasoning: run.reasoning,
          permission: run.permission,
          session: run.session,
        });
        run.bind(`${run.engine}-thread-42`);
        run.output('reasoning', 'Inspecting repository...');
        run.activity?.({
          id: 'cmd-1',
          kind: 'command',
          toolName: `${run.engine}_command`,
          arguments: { command: 'echo updating' },
          text: 'echo updating',
          activityStatus: 'running',
        });
        const approved = await run.approve({
          toolName: `${run.engine}_command`,
          reason: 'Execute workspace edit',
          detail: 'echo updating',
        });
        assert.equal(approved, true);
        if (run.engine === 'codex' && !run.session) {
          writeFileSync(join(workspaceDir, 'app.txt'), 'modified-by-codex\n');
        } else if (run.engine === 'claude') {
          writeFileSync(join(workspaceDir, 'app.txt'), 'modified-by-claude\n');
        }
        run.activity?.({
          id: 'cmd-1',
          activityStatus: 'completed',
          detail: 'updating done',
          isError: false,
        });
        run.usage?.({ inputTokens: 120, outputTokens: 30, contextWindow: 200000 });
        run.output('assistant', `Done via ${run.engine} (${run.session ? 'resumed' : 'fresh'})`);
      });

      const providers = ctx.llm.listProviders().map((p) => p.id);
      assert.ok(providers.includes('local-codex'));
      assert.ok(providers.includes('local-claude'));
      assert.ok(providers.includes('local-antigravity'));

      const codexModels = await ctx.llm.listModels('local-codex');
      assert.ok(codexModels.length >= 1);
      const resolvedClaude = await ctx.llm.resolveModelInfo('local-claude', 'sonnet');
      assert.ok(resolvedClaude.reasoning?.efforts?.some((e) => e.id === 'high'));

      const sessionId = SessionId('external-agents-e2e-1');
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspaceDir },
        agentOptions: {
          provider: 'local-codex',
          model: 'default',
          reasoningEffort: 'high',
        },
      });
      const { agent } = handle;

      const streamFrames = [];
      ctx.on('agent/assistant-stream', (payload) => {
        if (payload.agent === agent) streamFrames.push(payload.frame.type);
      });

      agent.followup(userTextMessage('Update app.txt using codex'));
      await agent.whenIdle();

      assert.equal(cliCalls.length, 1);
      assert.equal(cliCalls[0].engine, 'codex');
      assert.equal(cliCalls[0].permission, 'default');
      assert.equal(cliCalls[0].session, undefined);
      assert.equal(approvalsAsked.length, 1);
      assert.ok(streamFrames.includes('start'));
      assert.ok(streamFrames.includes('chunk'));
      assert.ok(streamFrames.includes('end'));
      assert.equal(readFileSync(join(workspaceDir, 'app.txt'), 'utf8'), 'modified-by-codex\n');

      const binding = readCliBinding(agent.session);
      assert.equal(binding?.externalSessionId, 'codex-thread-42');

      // Turn 2 on SAME provider/config resumes `codex-thread-42` without redundant handoff
      agent.followup(userTextMessage('Followup on same codex thread'));
      await agent.whenIdle();
      assert.equal(cliCalls.length, 2);
      assert.equal(cliCalls[1].session, 'codex-thread-42');
      assert.equal(cliCalls[1].text, 'Followup on same codex thread');
      assert.doesNotMatch(cliCalls[1].text, /<conversation-handoff>/);
      const bindingAfterTurn2 = readCliBinding(agent.session);
      assert.equal(bindingAfterTurn2?.syncedUpToTurn, 2);

      // Turn 3 switches mid-session to NATIVE DSH LLM
      agent.model.select({ provider: 'mock-native', model: 'mock-native-1' });
      agent.followup(userTextMessage('Now summarize with native DSH model'));
      await agent.whenIdle();
      assert.equal(mockNative.requests.length, 1);

      // Turn 4 switches BACK to local-codex (same model/reasoning/permission):
      // resumes `codex-thread-42` AND prepends incremental handoff containing ONLY Turn 3
      agent.model.select({
        provider: 'local-codex',
        model: 'default',
        reasoningEffort: 'high',
      });
      agent.followup(userTextMessage('Continue coding after native summary'));
      await agent.whenIdle();
      assert.equal(cliCalls.length, 3);
      assert.equal(cliCalls[2].engine, 'codex');
      assert.equal(cliCalls[2].session, 'codex-thread-42');
      assert.match(cliCalls[2].text, /<conversation-handoff>/);
      assert.match(cliCalls[2].text, /Now summarize with native DSH model/);
      assert.match(cliCalls[2].text, /Native reply from mock LLM\./);
      assert.doesNotMatch(cliCalls[2].text, /Update app\.txt using codex/);
      assert.doesNotMatch(cliCalls[2].text, /Followup on same codex thread/);
      assert.match(cliCalls[2].text, /Current user request:\nContinue coding after native summary$/);

      // Turn 5 stays on local-codex: watermark advanced after Turn 4, so NO duplicate handoff
      agent.followup(userTextMessage('Second consecutive turn after returning to codex'));
      await agent.whenIdle();
      assert.equal(cliCalls.length, 4);
      assert.equal(cliCalls[3].session, 'codex-thread-42');
      assert.equal(cliCalls[3].text, 'Second consecutive turn after returning to codex');
      assert.doesNotMatch(cliCalls[3].text, /<conversation-handoff>/);

      // Turn 6 switches mid-session to local-claude with full handoff summary + read-only mode
      setSandboxMode(agent.session, 'read-only');
      agent.model.select({ provider: 'local-claude', model: 'sonnet', reasoningEffort: 'medium' });
      agent.followup(userTextMessage('Review changes with Claude'));
      await agent.whenIdle();
      assert.equal(cliCalls.length, 5);
      assert.equal(cliCalls[4].engine, 'claude');
      assert.equal(cliCalls[4].permission, 'readOnly');
      assert.equal(cliCalls[4].session, undefined);
      assert.match(cliCalls[4].text, /<conversation-handoff>/);
      assert.match(cliCalls[4].text, /Done via codex/);

      if (TurnRollbackService) {
        // Test restoring workspace back to end of Turn 1 (`modified-by-codex\n`) from Turn 6 (`modified-by-claude\n`)
        const checkpoints = await ctx.turnRollback.listCheckpoints(sessionId);
        assert.equal(checkpoints[0].turn, 1);
        assert.equal(checkpoints[0].canRollback, true);
        assert.equal(checkpoints[5].turn, 6);
        assert.equal(checkpoints[5].canRollback, false);
        await ctx.turnRollback.rollbackTurn(sessionId, 1);
        assert.equal(readFileSync(join(workspaceDir, 'app.txt'), 'utf8'), 'modified-by-codex\n');
      }

      // Dispose live agent and RESUME from JSONL persistence — proves 100% V4 compliance
      await handle.dispose();
      const resumedHandle = await ctx.agents.resume({ resumeSessionId: sessionId });
      const resumedBinding = readCliBinding(resumedHandle.agent.session);
      assert.equal(resumedBinding?.engine, 'claude');
      assert.equal(resumedBinding?.externalSessionId, 'claude-thread-42');
      assert.equal(resumedBinding?.dshSessionId, sessionId);
      assert.equal(resumedBinding?.inheritedFromFork, false);
      assert.equal(resumedBinding?.syncedUpToTurn, 6);
      assert.equal(ctx.agents.turnBoundaryOf(resumedHandle.agent.session).lastTurn, 6);
      await resumedHandle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('External CLI turn dispatches agent/pre-step waterfall: honors reject and syncs decoupled plugins before file edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-prestep-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'doc.txt'), 'v0\n');

    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      let rejectNext = true;
      const seenPreSteps = [];
      ctx.on('agent/pre-step', async (payload, next) => {
        seenPreSteps.push({ turn: payload.turn, step: payload.step, provider: payload.modelSelection?.provider });
        if (rejectNext) {
          rejectNext = false;
          return { kind: 'reject' };
        }
        return next();
      });

      let runnerCalls = 0;
      let sawTurn1AfterCheckpointInRunner = false;
      registerMockBuiltinDrivers(ctx, async (run) => {
        runnerCalls += 1;
        // Verify TurnRollbackService already flushed Turn 1's `after` checkpoint
        // before Turn 2's CLI runner starts, purely via `agent/pre-step` without
        // any direct coupling in external-driver.mjs.
        const checkpoints = ctx.sessions.get(sessionId).snapshotEvents().some(
          (ev) =>
            ev.type === 'plugin:dsh-turn-rollback/checkpoint' &&
            ev.data?.phase === 'after' &&
            ev.data?.turn === 1,
        );
        sawTurn1AfterCheckpointInRunner = checkpoints;
        writeFileSync(join(workspaceDir, 'doc.txt'), 'v1-external\n');
        run.bind('codex-prestep-1');
        run.output('assistant', 'Edited doc.txt to v1-external.');
      });

      const sessionId = SessionId('external-agents-prestep-1');
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-codex', model: 'default' },
      });
      const { agent } = handle;

      // Turn 1: rejected by agent/pre-step -> external CLI must NOT run, turn ends with `blocked`
      agent.followup(userTextMessage('Blocked turn'));
      await agent.whenIdle();
      assert.equal(runnerCalls, 0);
      const turn1End = agent.session.snapshotEvents().findLast((ev) => ev.type === 'turn/end' && ev.data?.turn === 1);
      assert.equal(turn1End?.data?.reason?.kind, 'blocked');

      // Turn 2: allowed by agent/pre-step -> TurnRollbackService captured `v0\n` before CLI mutated doc.txt
      agent.followup(userTextMessage('Allowed turn'));
      await agent.whenIdle();
      assert.equal(runnerCalls, 1);
      if (TurnRollbackService) assert.equal(sawTurn1AfterCheckpointInRunner, true);
      assert.equal(readFileSync(join(workspaceDir, 'doc.txt'), 'utf8'), 'v1-external\n');
      assert.equal(seenPreSteps.length, 2);
      assert.deepEqual(seenPreSteps[0], { turn: 1, step: 1, provider: 'local-codex' });
      assert.deepEqual(seenPreSteps[1], { turn: 2, step: 1, provider: 'local-codex' });

      if (TurnRollbackService) {
        // Turn 1 (blocked, no file edit) recorded `before = v0\n` & `after = v0\n`; Turn 2 recorded `after = v1-external\n`.
        // Restoring to after Turn 1 proves pre-step/checkpoint synchronization preserved `v0\n` cleanly.
        const checkpoints = await ctx.turnRollback.listCheckpoints(sessionId);
        assert.equal(checkpoints[0].canRollback, true);
        assert.equal(checkpoints[1].canRollback, false);
        await ctx.turnRollback.rollbackTurn(sessionId, 1);
        assert.equal(readFileSync(join(workspaceDir, 'doc.txt'), 'utf8'), 'v0\n');
      }

      await handle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Forked/rewound session never reuses parent externalSessionId and starts a fresh CLI thread with truncated handoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-fork-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    execFileSync('mkdir', ['-p', workspaceDir]);
    writeFileSync(join(workspaceDir, 'note.txt'), 'v0\n');
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      const cliCalls = [];
      let threadCounter = 0;
      registerMockBuiltinDrivers(ctx, async (run) => {
        cliCalls.push({
          engine: run.engine,
          session: run.session,
          text: run.text,
        });
        const activeThread = run.session || `codex-thread-${++threadCounter}`;
        run.bind?.(activeThread);
        run.output('assistant', `Reply on ${activeThread} for: ${run.text.split('\n').pop()}`);
        return { sessionId: activeThread, finalText: `Reply on ${activeThread}` };
      });

      const parentId = SessionId('external-agents-fork-parent');
      const parentHandle = await ctx.agents.create({
        sessionId: parentId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-codex', model: 'default' },
      });

      // Parent Turn 1
      parentHandle.agent.followup(userTextMessage('Turn 1 kept message'));
      await parentHandle.agent.whenIdle();
      // Parent Turn 2 (will be rewound/excluded by fork)
      parentHandle.agent.followup(userTextMessage('Turn 2 secret rolled-back message'));
      await parentHandle.agent.whenIdle();

      assert.equal(cliCalls.length, 2);
      assert.equal(cliCalls[0].session, undefined);
      assert.equal(cliCalls[1].session, 'codex-thread-1');

      const at = parentHandle.agent.session.snapshotEvents().find(e => e.type === 'turn/end').seq;
      const childId = SessionId('external-agents-fork-child');
      const data = await parentHandle.agent.session.readonlyView().fork(childId, { at });
      const childHandle = await ctx.agents.createFromData(data, {
        mode: 'create',
        agentOptions: { provider: 'local-codex', model: 'default' },
      });

      // Inherited binding must be marked as inheritedFromFork
      const inherited = readCliBinding(childHandle.agent.session);
      assert.equal(inherited?.externalSessionId, 'codex-thread-1');
      assert.equal(inherited?.inheritedFromFork, true);

      // Child's first turn on the SAME provider/model MUST NOT resume `codex-thread-1`!
      childHandle.agent.followup(userTextMessage('New branch question after rewind'));
      await childHandle.agent.whenIdle();

      assert.equal(cliCalls.length, 3);
      assert.equal(cliCalls[2].session, undefined);
      assert.match(cliCalls[2].text, /<conversation-handoff>/);
      assert.match(cliCalls[2].text, /Turn 1 kept message/);
      assert.doesNotMatch(cliCalls[2].text, /Turn 2 secret rolled-back message/);
      assert.match(cliCalls[2].text, /Current user request:\nNew branch question after rewind$/);

      // Child's second turn now owns `codex-thread-2` and resumes it cleanly without handoff
      const childBinding = readCliBinding(childHandle.agent.session);
      assert.equal(childBinding?.externalSessionId, 'codex-thread-2');
      assert.equal(childBinding?.dshSessionId, childId);
      assert.equal(childBinding?.inheritedFromFork, false);

      childHandle.agent.followup(userTextMessage('Follow-up on forked branch'));
      await childHandle.agent.whenIdle();
      assert.equal(cliCalls.length, 4);
      assert.equal(cliCalls[3].session, 'codex-thread-2');
      assert.equal(cliCalls[3].text, 'Follow-up on forked branch');

      await childHandle.dispose();
      await parentHandle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH V4 persistence safety: cancelling mid-tool-call recovers pending tool and survives reload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-abort-'));
  const workspaceDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  try {
    execFileSync('git', ['init', '-b', 'main', workspaceDir]);
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      const toolStarted = new Promise((resolve) => {
        registerMockBuiltinDrivers(ctx, async (run) => {
          run.output('assistant', 'Starting long command...');
          run.activity?.({
            id: 'hang-1',
            kind: 'command',
            toolName: 'codex_command',
            arguments: { command: 'sleep 999' },
            text: 'sleep 999',
            activityStatus: 'running',
          });
          resolve();
          await new Promise((_, reject) => {
            run.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          });
        });
      });

      const sessionId = SessionId('external-agents-abort-1');
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-codex', model: 'default' },
      });
      handle.agent.followup(userTextMessage('Run long command'));
      await toolStarted;
      handle.agent.cancel({ kind: 'user' });
      await handle.agent.whenIdle();
      await handle.dispose();

      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId });
      const events = resumed.agent.session.snapshotEvents();
      const toolCalls = events.filter((e) => e.type === 'tool/call');
      const toolResults = events.filter((e) => e.type === 'tool/result');
      assert.equal(toolCalls.length, 1);
      assert.equal(toolResults.length, 1);
      assert.equal(toolResults[0].data.message.isError, true);
      await resumed.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('Third-party zero-@deepseek-ai driver plugin + TurnContributor LIFO cleanup + Cordis unload isolation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-3p-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir, {
      loadBuiltinSubpathPlugins: true,
    });
    try {
      const contributorOrder = [];
      const turnInputs = [];
      const observedTurnContexts = [];
      const driverEvents = [];
      let discoveryStopped = false;
      let unknownRequestResult = null;

      // Verify contract metadata exposed by ctx.externalAgents
      assert.equal(ctx.externalAgents.contractVersion, 1);
      assert.deepEqual([...ctx.externalAgents.supportedContractVersions], [1]);

      ctx.on('external-agent/driver-changed', (payload) => {
        driverEvents.push(payload);
      });

      // 1. Third-party driver plugin with ZERO @deepseek-ai/* imports (only `inject = ['externalAgents']`)
      const ThirdPartyOpencodePlugin = {
        name: 'third-party-opencode-driver',
        inject: ['externalAgents'],
        apply(pluginCtx) {
          pluginCtx.externalAgents.registerDriver(
            {
              contractVersion: 1,
              id: 'opencode',
              provider: { id: 'local-opencode', displayName: 'OpenCode CLI' },
              ui: {
                shortLabel: 'OpenCode',
                iconSvg: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="currentColor"/></svg>',
                iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                order: 40,
              },
              capabilities: {
                resume: true,
                steer: true,
                mcpServers: true,
                reasoningEffort: true,
                permissions: ['default', 'full'],
                inputModalities: ['text'],
              },
              initialModels: [
                { id: 'opencode-pro', name: 'OpenCode Pro', reasoningEfforts: ['medium', 'high'], contextWindow: 128000 },
              ],
              discoverModels({ onUpdate }) {
                onUpdate([
                  { id: 'opencode-pro', name: 'OpenCode Pro', reasoningEfforts: ['medium', 'high'], contextWindow: 128000 },
                  { id: 'opencode-fast', name: 'OpenCode Fast', reasoningEfforts: ['low'], contextWindow: 64000 },
                ]);
                return () => {
                  discoveryStopped = true;
                };
              },
              startTurn(input, sink) {
                turnInputs.push(input);
                const done = (async () => {
                  // Forward-compatibility checks: unknown event ignored, unknown request returns { supported: false }
                  sink.emit({ type: 'future_event_v2', foo: 'bar' });
                  unknownRequestResult = await sink.request({ kind: 'future_prompt_v2', question: '?' });
                  // Verify backward/alias support for `externalSessionId` in `session_bound`
                  sink.emit({ type: 'session_bound', externalSessionId: 'opencode-sess-1' });
                  sink.emit({ type: 'text_delta', text: `OpenCode ran with env=${input.env.CUSTOM_FLAG}` });
                  sink.emit({ type: 'usage', usage: { inputTokens: 15, outputTokens: 5, contextWindow: 128000 } });
                })();
                return { done };
              },
            },
            { exposeUnavailable: true, discoverOnStart: true },
          );
        },
      };

      // 2. Third-party TurnContributor plugin
      const ExtraContributorPlugin = {
        name: 'extra-contributor',
        inject: ['externalAgents'],
        apply(pluginCtx) {
          pluginCtx.externalAgents.registerTurnContributor({
            id: 'extra-1',
            prepare(turnContext) {
              observedTurnContexts.push(turnContext);
              contributorOrder.push('prepare:extra-1');
              turnContext.addEnv('CUSTOM_FLAG', 'ok-42');
              turnContext.prependPrompt('[Injected Policy: Be concise]');
              turnContext.addMcpServer('custom_mcp', { command: 'node', args: ['server.mjs'], env: { K: 'V' } });
              return () => {
                contributorOrder.push('cleanup:extra-1');
              };
            },
          });
        },
      };

      const driverFiber = ctx.plugin(ThirdPartyOpencodePlugin);
      const contributorFiber = ctx.plugin(ExtraContributorPlugin);
      await Promise.all([driverFiber.await(), contributorFiber.await()]);

      // Verify dynamic LLM registration, models, reasoning, and driver metadata
      assert.ok(ctx.llm.listProviders().some((p) => p.id === 'local-opencode'));
      const models = await ctx.llm.listModels('local-opencode');
      assert.deepEqual(models.map((m) => m.id), ['opencode-pro', 'opencode-fast']);
      const resolved = await ctx.llm.resolveModelInfo('local-opencode', 'opencode-pro');
      assert.equal(resolved.context?.contextWindow, 128000);
      const driverMeta = ctx.externalAgents.listDrivers().find((d) => d.id === 'opencode');
      assert.equal(driverMeta?.shortLabel, 'OpenCode');
      assert.match(driverMeta?.iconSvg || '', /^<svg/);
      assert.match(driverMeta?.iconUrl || '', /^data:image\/png;base64,/);
      assert.equal(typeof ctx.externalAgents.runtimeKit?.findBinaryExecutable, 'function');
      assert.equal(typeof ctx.externalAgents.runtimeKit?.spawnJsonLineProcess, 'function');
      assert.equal(typeof ctx.externalAgents.runtimeKit?.stopProcess, 'function');
      assert.equal(typeof ctx.externalAgents.runtimeKit?.searchPaths, 'function');

      const sessionId = SessionId('external-agents-3p-session');
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-opencode', model: 'opencode-pro', reasoningEffort: 'high' },
      });
      handle.agent.followup(userTextMessage('Hello third-party driver'));
      await handle.agent.whenIdle();

      assert.equal(turnInputs.length, 1);
      assert.equal(turnInputs[0].env.CUSTOM_FLAG, 'ok-42');
      assert.ok(turnInputs[0].mcpServers.custom_mcp);
      assert.match(turnInputs[0].prompt, /\[Injected Policy: Be concise\]/);
      assert.match(turnInputs[0].prompt, /Hello third-party driver$/);
      assert.deepEqual(contributorOrder, ['prepare:extra-1', 'cleanup:extra-1']);
      assert.deepEqual(unknownRequestResult, { supported: false });
      assert.equal(readCliBinding(handle.agent.session)?.externalSessionId, 'opencode-sess-1');

      // Verify TurnContributor turnContext is strictly purified (no live agent/session/driver internals)
      assert.equal(observedTurnContexts.length, 1);
      const tc = observedTurnContexts[0];
      assert.equal(tc.agent, undefined);
      assert.equal(tc.session, undefined);
      assert.equal(tc.driver, undefined);
      assert.equal(tc.sessionId, sessionId);
      assert.equal(tc.cwd, workspaceDir);
      assert.equal(tc.permission, 'default');
      assert.equal(tc.driverId, 'opencode');
      assert.equal(tc.providerId, 'local-opencode');
      assert.equal(Object.isFrozen(tc), true);
      assert.equal(Object.isFrozen(tc.capabilities), true);
      assert.equal(Object.isFrozen(tc.capabilities.permissions), true);
      assert.deepEqual(tc.capabilities.permissions, ['default', 'full']);

      // Verify unsupported permission mode (`readOnly` not in opencode capabilities.permissions) is rejected cleanly
      setSandboxMode(handle.agent.session, 'read-only');
      let permissionError = null;
      ctx.on('agent/error', ({ error }) => {
        permissionError = error;
      });
      handle.agent.followup(userTextMessage('Try in read-only'));
      await handle.agent.whenIdle();
      assert.match(String(permissionError?.message || ''), /does not support permission mode "readOnly"/);

      // Verify contributor partial-failure LIFO rollback: if 2nd contributor throws, 1st cleanup STILL runs!
      setSandboxMode(handle.agent.session, 'workspace-write');
      contributorOrder.length = 0;
      const failingDisposer = ctx.externalAgents.registerTurnContributor({
        id: 'failing-2',
        prepare() {
          contributorOrder.push('prepare:failing-2');
          throw new Error('contributor boom');
        },
      });
      let contributorError = null;
      const stopErr = ctx.on('agent/error', ({ error }) => {
        contributorError = error;
      });
      handle.agent.followup(userTextMessage('Trigger contributor failure'));
      await handle.agent.whenIdle();
      stopErr();
      failingDisposer();
      assert.match(String(contributorError?.message || ''), /contributor boom/);
      assert.deepEqual(contributorOrder, ['prepare:extra-1', 'prepare:failing-2', 'cleanup:extra-1']);

      // Unloading the third-party driver plugin must automatically stop discovery & remove its LLM route
      // without tearing down built-in drivers or core services!
      await driverFiber.dispose();
      assert.equal(discoveryStopped, true);
      assert.equal(ctx.externalAgents.isExternalProvider('local-opencode'), false);
      assert.equal(ctx.llm.listProviders().some((p) => p.id === 'local-opencode'), false);
      assert.ok(ctx.llm.listProviders().some((p) => p.id === 'local-codex'));
      assert.deepEqual(driverEvents, [
        { action: 'registered', driverId: 'opencode', providerId: 'local-opencode' },
        { action: 'models-updated', changed: true, driverId: 'opencode', providerId: 'local-opencode' },
        { action: 'unregistered', driverId: 'opencode', providerId: 'local-opencode' },
      ]);

      // Sending on a session still pointing at the unloaded driver yields a clear diagnostic
      let unloadedError = null;
      ctx.on('agent/error', ({ error }) => {
        unloadedError = error;
      });
      handle.agent.followup(userTextMessage('Send after driver unloaded'));
      await handle.agent.whenIdle();
      assert.match(String(unloadedError?.message || ''), /not installed or enabled/);

      await contributorFiber.dispose();
      await handle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Built-in subpath driver plugins (codex/claude/antigravity) load and unload independently with driver-changed events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-subpaths-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      const events = [];
      ctx.on('external-agent/driver-changed', (payload) => events.push(payload));

      const codexFiber = ctx.plugin(CodexDriverPlugin, { discoverOnStart: false, exposeUnavailable: true });
      const claudeFiber = ctx.plugin(ClaudeDriverPlugin, { discoverOnStart: false, exposeUnavailable: true });
      const agyFiber = ctx.plugin(AntigravityDriverPlugin, { discoverOnStart: false, exposeUnavailable: true });
      await Promise.all([codexFiber.await(), claudeFiber.await(), agyFiber.await()]);

      assert.deepEqual(
        ctx.externalAgents.listDrivers().map((d) => d.id),
        ['codex', 'claude', 'antigravity'],
      );
      assert.equal(ctx.llm.listProviders().some((p) => p.id === 'local-claude'), true);

      // Disable only Claude: Codex & Antigravity stay intact
      await claudeFiber.dispose();
      assert.deepEqual(
        ctx.externalAgents.listDrivers().map((d) => d.id),
        ['codex', 'antigravity'],
      );
      assert.equal(ctx.llm.listProviders().some((p) => p.id === 'local-claude'), false);
      assert.equal(ctx.llm.listProviders().some((p) => p.id === 'local-codex'), true);
      assert.equal(ctx.llm.listProviders().some((p) => p.id === 'local-antigravity'), true);

      assert.deepEqual(events, [
        { action: 'registered', driverId: 'codex', providerId: 'local-codex' },
        { action: 'registered', driverId: 'claude', providerId: 'local-claude' },
        { action: 'registered', driverId: 'antigravity', providerId: 'local-antigravity' },
        { action: 'unregistered', driverId: 'claude', providerId: 'local-claude' },
      ]);

      await codexFiber.dispose();
      await agyFiber.dispose();
      assert.deepEqual(ctx.externalAgents.listDrivers(), []);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('registerDriver rolls back on LLM conflict, sanitizes model metadata, and steer decline falls back without duplicate user/message', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-steer-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      // 1. Duplicate LLM provider conflict rolls back driversById / driversByProvider cleanly
      assert.throws(() => {
        ctx.externalAgents.registerDriver(
          {
            contractVersion: 1,
            id: 'conflict-driver',
            provider: { id: 'mock-native', displayName: 'Conflicting Provider' },
            capabilities: { permissions: ['default'] },
            isAvailable: () => true,
            initialModels: [{ id: 'm1', name: 'M1' }],
            startTurn: () => ({ done: Promise.resolve() }),
          },
          { discoverOnStart: false },
        );
      });
      assert.equal(ctx.externalAgents.getDriver('conflict-driver'), undefined);
      assert.equal(ctx.externalAgents.isExternalProvider('mock-native'), false);

      // 2. Duplicate reasoningEfforts & float contextWindow are normalized so DSH resolveModelInfo succeeds
      let steerDeclinedCount = 0;
      const promptsSeen = [];
      let releaseFirstTurn;
      const firstTurnStarted = Promise.withResolvers();
      const disposeDriver = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'steer-test',
          provider: { id: 'local-steer-test', displayName: 'Steer Test CLI' },
          capabilities: {
            resume: true,
            steer: true,
            mcpServers: false,
            reasoningEffort: true,
            permissions: ['default', 'full'],
          },
          defaultContextWindow: 64000.9,
          defaultReasoningEfforts: ['low', 'low', ''],
          initialModels: [
            {
              id: 'st-1',
              name: 'ST 1',
              reasoningEfforts: ['high', 'high', 'medium'],
              defaultReasoningEffort: 'high',
              contextWindow: 128000.7,
            },
          ],
          isAvailable: () => true,
          startTurn(input, sink) {
            promptsSeen.push(input.prompt);
            if (promptsSeen.length === 1) {
              const gate = Promise.withResolvers();
              releaseFirstTurn = gate.resolve;
              firstTurnStarted.resolve();
              return {
                done: (async () => {
                  await gate.promise;
                  sink.emit({ type: 'session_bound', sessionId: 'steer-ext-1' });
                  sink.emit({ type: 'text_delta', text: 'First turn done.' });
                })(),
                steer: async () => {
                  steerDeclinedCount += 1;
                  return false;
                },
              };
            }
            sink.emit({ type: 'text_delta', text: 'Fallback second turn done.' });
            return { done: Promise.resolve() };
          },
        },
        { discoverOnStart: false },
      );

      const resolved = await ctx.llm.resolveModelInfo('local-steer-test', 'st-1');
      assert.equal(resolved.context?.contextWindow, 128000);
      assert.deepEqual(
        resolved.reasoning?.efforts.map((e) => e.id),
        ['high', 'medium'],
      );
      const fallbackResolved = await ctx.llm.resolveModelInfo('local-steer-test', 'default');
      assert.equal(fallbackResolved.context?.contextWindow, 64000);
      assert.deepEqual(
        fallbackResolved.reasoning?.efforts.map((e) => e.id),
        ['low'],
      );

      // 3. Steer declined during active turn must NOT duplicate user/message in V4 session log
      const sessionId = SessionId('external-agents-steer-fallback');
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-steer-test', model: 'st-1' },
      });

      handle.agent.followup(userTextMessage('Turn 1 prompt'));
      await firstTurnStarted.promise;
      handle.agent.steer(userTextMessage('Steer fallback message'));
      await new Promise((r) => setTimeout(r, 30));
      releaseFirstTurn();
      await handle.agent.whenIdle();

      assert.equal(steerDeclinedCount, 1);
      assert.equal(promptsSeen.length, 2);
      assert.match(promptsSeen[1], /Steer fallback message/);
      const userMessages = handle.agent.session
        .snapshotEvents()
        .filter((e) => e.type === 'user/message')
        .map((e) => e.data?.content?.[0]?.text);
      assert.deepEqual(userMessages, ['Turn 1 prompt', 'Steer fallback message']);

      disposeDriver();
      await handle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function queryMcpStdio(serverConfig, call) {
  const child = spawn(serverConfig.command, serverConfig.args, {
    env: { ...process.env, ...serverConfig.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const lines = createInterface({ input: child.stdout });
    const pending = [];
    const responses = [];
    lines.on('line', (line) => {
      const parsed = JSON.parse(line);
      if (pending.length > 0) pending.shift()(parsed);
      else responses.push(parsed);
    });
    const nextResponse = () =>
      responses.length > 0
        ? Promise.resolve(responses.shift())
        : new Promise((resolve) => pending.push(resolve));

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await nextResponse();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listRes = await nextResponse();
    let callRes = null;
    if (call) {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: call.name, arguments: call.args ?? {} },
        }) + '\n',
      );
      callRes = await nextResponse();
    }
    lines.close();
    return {
      tools: listRes.result?.tools || [],
      callResult: callRes?.result ?? null,
    };
  } finally {
    child.kill();
  }
}

async function bridgeFixture(t, activate) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-policy-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  const registry = ctx.externalAgents;
  registry.configFilePath = join(root, 'external-agents.json');
  for (const id of ['alpha', 'beta']) {
    registry.registerDriver(createMockDriver({ id, providerId: `local-${id}`, displayName: id }));
  }
  const register = name => ctx.tools.register({ name, description: name, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: async () => { if (name === 'skill') activate?.(); return 'ok'; } });
  for (const name of ['bash', 'web_fetch', 'team_task_future', 'probe', 'skill', 'mcp__demo__ping']) register(name);
  return { ctx, registry, root, register, bridge: ctx.externalHostBridge };
}

test('MR-01: skill preparation allows a safe fresh retry without reactivation', async t => {
  let activations = 0;
  const { ctx, registry, bridge, root } = await bridgeFixture(t, () => activations++);
  ctx.provide('skills', { list: () => [{ name: 'guide' }], get: name => ({ name, content: 'guide' }) });
  const attempts = [];
  registry.registerDriver(createMockDriver({ id: 'recover', providerId: 'recover', displayName: 'Recover',
    capabilities: { skills: true }, async onTurn({ session, output, bind, skills }) {
      attempts.push([session, skills.length]);
      if (session) throw Object.assign(new Error('gone'), { code: 'EXTERNAL_RESUME_UNAVAILABLE' });
      bind('thread');
      output('assistant', 'ok');
    } }));
  const sessionId = 'recover';
  const { agent } = await ctx.agents.create({ sessionId, meta: { cwd: root }, agentOptions: routeSelection('recover') });
  for (const skills of [false, true]) {
    await bridge.updateSessionBridgeState(sessionId, { classOverrides: { skills } });
    agent.followup(userTextMessage('run'));
    await agent.whenIdle();
  }
  assert.deepEqual(attempts, [[undefined, 0], ['thread', 1], [undefined, 1]]);
  assert.equal(activations, 1);
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
});

test('M3: native skills and managed servers reach the driver once, respecting session policy and credential boundaries', async t => {
  let activations = 0;
  const { ctx, registry, bridge, root } = await bridgeFixture(t, () => activations++);
  const reads = [], runs = [];
  ctx.provide('skills', {
    list: () => [{ name: 'guide' }, { name: 'off' }, { name: 'private', invocation: { modelInvocable: false } }],
    get(name, lookup) { reads.push(name); assert.equal(lookup.cwd, root); return { name, content: 'native-body' }; },
  });
  ctx.provide('mcpManager', { entries: () => ({
    demo: { transport: 'stdio', command: 'demo', args: ['--local'], cwd: root },
    remote: { transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Region: 'local' } },
    managed: { transport: 'streamable-http', url: 'https://example.test', headers: { Key: '${secret}' } },
    stopped: { transport: 'stdio', command: 'stopped', enabled: false },
    dsh_host: { transport: 'stdio', command: 'reserved' },
  }) });
  registry.registerDriver(createMockDriver({ id: 'native-delivery', providerId: 'native-delivery', displayName: 'Delivery',
    capabilities: { skills: true }, async onTurn({ skills, mcpServers, output }) {
      const { tools } = await queryMcpStdio(mcpServers.dsh_host);
      runs.push({ skills, mcpServers, names: tools.map(tool => tool.name) });
      output('assistant', 'ok');
    } }));
  const sessionId = 'native-delivery';
  const { agent } = await ctx.agents.create({ sessionId, meta: { cwd: root }, agentOptions: routeSelection('native-delivery') });
  await bridge.updateSessionBridgeState(sessionId, { disabledSkills: ['off'], hostContext: false });
  agent.followup(userTextMessage('deliver'));
  await agent.whenIdle();
  const reason = agent.session.snapshotEvents().at(-1).data.reason;
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.deepEqual(reads, ['guide']);
  assert.equal(runs[0].skills[0].content, 'native-body');
  assert.deepEqual(Object.keys(runs[0].mcpServers).sort(), ['demo', 'dsh_host', 'remote']);
  assert.equal(runs[0].mcpServers.demo.cwd, root);
  assert.deepEqual(runs[0].mcpServers.remote.headers, { Region: 'local' });
  assert.deepEqual(runs[0].names.sort(), ['dsh_session_history', 'probe']);
  agent.followup(userTextMessage('repeat'));
  await agent.whenIdle();
  assert.equal(runs[1].skills[0].name, 'guide');
  assert.equal(activations, 1);
  await bridge.updateSessionBridgeState(sessionId, { classOverrides: { skills: false }, disabledMcpServers: ['demo'] });
  agent.followup(userTextMessage('disable'));
  await agent.whenIdle();
  assert.deepEqual(reads, ['guide', 'guide']);
  assert.deepEqual(runs[2].skills, []);
  assert.deepEqual(Object.keys(runs[2].mcpServers).sort(), ['dsh_host', 'remote']);
  assert.deepEqual(runs[2].names.sort(), ['dsh_session_history', 'probe']);
});

test('M3: Plan and skills-only drivers receive definitions without activation or managed MCP', async t => {
  let activations = 0;
  const { ctx, bridge, root } = await bridgeFixture(t, () => activations++);
  ctx.provide('skills', { list: () => [{ name: 'guide' }], get: name => ({ name, content: 'guide' }) });
  ctx.provide('mcpManager', { entries: () => ({ demo: { transport: 'stdio', command: 'demo' } }) });
  const sessionId = 'skills-only';
  await ctx.agents.create({ sessionId, meta: { cwd: root }, agentOptions: routeSelection('local-alpha') });
  await bridge.updateSessionBridgeState(sessionId, { hostContext: false });
  for (const planMode of [true, false]) {
    const skills = [], servers = [];
    const close = await bridge.prepareTurn({ sessionId, cwd: root, planMode, providerId: 'local-alpha',
      capabilities: { skills: true, mcpServers: planMode }, signal: new AbortController().signal,
      addSkill: skill => skills.push(skill.name), addMcpServer: name => servers.push(name) });
    await close?.();
    assert.deepEqual(skills, ['guide']);
    assert.deepEqual(servers, planMode ? ['dsh_host'] : []);
    assert.equal(activations, 0);
  }
});

test('M4: Settings eligibility stays separate from session MCP policy and server restrictions', async t => {
  const { ctx, bridge, root } = await bridgeFixture(t);
  ctx.provide('mcpManager', { entries: () => ({ demo: { transport: 'stdio', command: 'demo' },
    off: { transport: 'stdio', command: 'off', enabled: false } }) });
  bridge.config.bridgeMcpTools = false;
  const catalog = await bridge.inspectCatalog('standard');
  assert.deepEqual(catalog.mcpServers.map(server => server.enabled), [true, false]);
  const sessionId = 'mcp-display';
  await ctx.agents.create({ sessionId, meta: { cwd: root }, agentOptions: routeSelection('local-alpha') });
  const reasons = view => view.mcpServers.map(server => server.disabledReason);
  assert.deepEqual(reasons(await bridge.sessionView(sessionId)), ['class-off', 'server-disabled']);
  const view = await bridge.updateSessionBridgeState(sessionId, { classOverrides: { mcp: true }, disabledMcpServers: ['demo'] });
  assert.deepEqual(reasons(view), ['session-disabled', 'server-disabled']);
});

test('M2: provider legacy defaults and sparse preset edits survive disk reads and reset', async t => {
  const { registry } = await bridgeFixture(t);
  writeFileSync(registry.configFilePath, JSON.stringify({ providers: { alpha: { bridgeMcp: false, bridgeDisabledSkills: ['old'] } } }));
  const update = standard => registry.updateDriverConfig('alpha', { bridgeByPreset: { standard } });
  const current = () => registry.getBridgeDefaults('local-alpha', 'standard');
  update({ mcp: true, tools: false });
  update({ disabledTools: [] });
  assert.deepEqual(current().disabledTools, []);
  assert.deepEqual(current().disabledSkills, ['old']);
  assert.equal(current().tools, false);
  assert.equal(current().mcp, true);
  assert.equal(registry.getBridgeDefaults('local-alpha', 'other').mcp, false);
  assert.equal(registry.getBridgeDefaults('local-beta', 'standard').tools, true);
  update({ mcp: null });
  assert.equal(current().mcp, false);
  assert.equal(current().tools, false);
  update(null);
  assert.equal(current().tools, true);
  assert.equal(JSON.parse(readFileSync(registry.configFilePath)).providers.alpha.bridgeByPreset, undefined);
});

test('M2: scoped RC.5 catalog separates classes, never leaks global fallback and releases on failure', async t => {
  const { ctx, bridge } = await bridgeFixture(t);
  const key = {};
  let released = 0;
  ctx.provide('agentPresets', { defaultId: 'standard', list: () => [{ id: 'standard' }],
    acquireScope: async id => { assert.equal(id, 'standard'); return { key, [Symbol.asyncDispose]() { released++; } }; } });
  ctx.provide('skills', { list: ({ scope }) => { assert.equal(scope, key); return [{ name: 'docs', provider: 'demo' }]; } });
  const catalog = await bridge.inspectCatalog('standard');
  assert.equal(catalog.skillGroups[0].label, 'demo');
  assert.deepEqual(catalog.mcpServers.map(server => server.name), ['demo']);
  assert.ok(catalog.tools.some(tool => tool.name === 'web_fetch' && !tool.enabled));
  assert.ok(!catalog.tools.some(tool => ['bash', 'skill', 'mcp__demo__ping'].includes(tool.name)));
  assert.equal((await bridge.inspectCatalog('minimal')).bridgeSupported, false);
  t.mock.method(ctx.tools, 'getAll', scope => { assert.equal(scope, key); throw new Error('scope lost'); });
  await assert.rejects(bridge.inspectCatalog('standard'), /scope lost/);
  assert.equal(released, 2);
});

test('M2: session API validates classes and disabled skills stay out of guidance and invocation', async t => {
  const { ctx, bridge, root } = await bridgeFixture(t);
  ctx.provide('skills', { list: () => [{ name: 'hidden-doc' }, { name: 'visible-doc' }] });
  const sessionId = 'skill-policy';
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: root }, agentOptions: routeSelection('local-alpha') });
  const post = patch => bridge.handleSessionBridgeRequest(new Request('http://localhost/session', {
    method: 'POST', body: JSON.stringify({ sessionId, ...patch }),
  }));
  assert.equal((await post({ classOverrides: { workspace: true } })).status, 400);
  assert.equal((await post({ disabledSkills: [123] })).status, 400);
  const view = await (await post({ disabledSkills: ['hidden-doc'] })).json();
  assert.equal(view.skills.find(skill => skill.name === 'hidden-doc').enabled, false);
  let config, prompt;
  const close = await bridge.prepareTurn({ sessionId, providerId: 'local-alpha', signal: new AbortController().signal,
    prependPrompt(text) { prompt = text; }, addMcpServer(name, server) { config = server; } });
  try {
    assert.match(prompt, /visible-doc/);
    assert.doesNotMatch(prompt, /hidden-doc/);
    const { callResult } = await queryMcpStdio(config, { name: 'skill', args: { name: 'hidden-doc' } });
    assert.equal(callResult.isError, true);
    assert.match(callResult.content[0].text, /disabled by bridge policy/);
  } finally { close?.(); await handle.dispose(); }
});

test('M2: pinned provider, live inheritance, session reset and history match stdio delivery', async t => {
  const { ctx, registry, bridge, root, register } = await bridgeFixture(t);
  const sessionId = 'm2-policy';
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: root }, agentOptions: routeSelection('local-beta') });
  bridge.config.bridgeMcpTools = false;
  bridge.config.includeTools = ['bash'];
  const deliver = async (providerId = 'local-alpha', planMode = false) => {
    let config, available;
    const close = await bridge.prepareTurn({ providerId, sessionId, agentPresetId: 'standard', planMode,
      signal: new AbortController().signal, prependPrompt() {}, addMcpServer(name, value, flags) { config = value; available = flags.historyToolAvailable; } });
    try {
      if (!config) return [];
      const names = (await queryMcpStdio(config)).tools.map(tool => tool.name);
      assert.equal(names.includes('dsh_session_history'), available);
      return names.sort();
    } finally { close?.(); }
  };
  assert.deepEqual(await deliver(), ['dsh_session_history', 'probe', 'skill']);
  const patch = standard => registry.updateDriverConfig('alpha', { bridgeByPreset: { standard } });
  patch({ disabledTools: ['team_task_*', 'team_task_future', '!team_task_future'] });
  register('team_task_next');
  patch({ historyRecall: false });
  assert.deepEqual((await deliver()).filter(name => name.startsWith('team_task_')), ['team_task_future']);
  patch({ disabledTools: ['team_task_*', 'team_task_future'] });
  assert.deepEqual((await deliver()).filter(name => name.startsWith('team_task_')), []);
  patch({ disabledTools: [] });
  assert.ok((await deliver()).includes('team_task_future'));
  patch(null);
  assert.ok(!(await deliver()).includes('team_task_future'));
  patch({ tools: false, mcp: true });
  register('dynamic');
  assert.deepEqual(await deliver(), ['dsh_session_history', 'mcp__demo__ping', 'skill']);
  await bridge.updateSessionBridgeState(sessionId, { classOverrides: { skills: false }, disabledMcpServers: ['demo'] });
  patch({ historyRecall: false });
  assert.deepEqual(await deliver(), []);
  await bridge.updateSessionBridgeState(sessionId, { tools: true, disabledTools: [], historyRecall: true });
  assert.ok((await deliver()).includes('web_fetch'));
  assert.deepEqual(await deliver('local-alpha', true), ['dsh_session_history']);
  const reset = await bridge.updateSessionBridgeState(sessionId, { reset: true });
  assert.equal(reset.hasSessionOverrides, false);
  assert.deepEqual(await deliver(), ['mcp__demo__ping', 'skill']);
  appendPluginRecord(handle.agent.session, 'plugin:dsh-external-host-bridge/session', {
    enabled: true, hostContext: true, disabledTools: ['dsh_session_history'],
  });
  await bridge.updateSessionBridgeState(sessionId, { hostContext: false });
  await handle.dispose();
  const resumed = await ctx.agents.resume({ resumeSessionId: sessionId });
  assert.deepEqual(await deliver('local-beta'), ['dynamic', 'probe', 'skill']);
  assert.equal((await bridge.sessionView(sessionId)).hostContext, false);
  await resumed.dispose();
});

for (const enabled of [false, true]) {
  test(`semantic delivery: history hint matches actual MCP catalog (enabled=${enabled})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'history-bridge-'));
    const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
    t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
    ctx.tools.register({ name: 'probe_ping', description: 'Probe', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] }, execute: async () => 'pong' });
    const name = 'dsh_session_history';
    if (!enabled) ctx.externalHostBridge.config.excludeTools = [name];
    let prompt, response;
    ctx.externalAgents.registerDriver(createMockDriver({ id: 'probe', providerId: 'probe', displayName: 'Probe',
      capabilities: { systemPromptAppend: true }, async onTurn({ text, mcpServers, output }) {
        prompt = text;
        const range = /fromSeq=(\d+) toSeq=(\d+)/.exec(text);
        response = await queryMcpStdio(mcpServers.dsh_host, enabled && range ? { name, args: {
          fromSeq: Number(range[1]), toSeq: Number(range[2]), maxChars: 64000 } } : null);
        output('assistant', 'OK');
      } }));
    const { agent } = await ctx.agents.create({ sessionId: 'history-mcp', meta: { cwd: root }, agentOptions: routeSelection('mock-native') });
    agent.followup(userTextMessage(`${'a'.repeat(32000)}MIDDLE85${'b'.repeat(26000)}`));
    await agent.whenIdle();
    agent.model.select(routeSelection('probe'));
    agent.followup(userTextMessage('NOW86'));
    await agent.whenIdle();
    assert.ok(response.tools.some(tool => tool.name === 'probe_ping'));
    assert.equal(response.tools.some(tool => tool.name === name), enabled);
    assert.match(prompt, /truncated/);
    assert.doesNotMatch(prompt, /MIDDLE85/);
    assert.equal(prompt.includes(name), enabled);
    if (enabled) {
      assert.match(response.callResult.content[0].text, /MIDDLE85/);
      assert.doesNotMatch(response.callResult.content[0].text, /NOW86/);
    }
  });
}

test('external attempt: pending approval is cancelled inside its turn on driver failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-approval-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  const ready = Promise.withResolvers(), answer = Promise.withResolvers();
  ctx.on('approval/request', () => { ready.resolve(); return answer.promise; });
  let pending;
  ctx.externalAgents.registerDriver(createMockDriver({ id: 'probe', providerId: 'probe', displayName: 'Probe',
    async onTurn({ sink }) {
      pending = sink.request({ kind: 'approval', toolName: 'probe' });
      await ready.promise;
      throw new Error('driver exited');
    },
  }));
  const { agent } = await ctx.agents.create({ sessionId: 'approval', meta: { cwd: root }, agentOptions: { provider: 'probe', model: 'default' } });
  agent.followup(userTextMessage('A'));
  await agent.whenIdle();
  answer.resolve('allowed-once');
  assert.equal((await pending).allow, false);
  const events = agent.session.snapshotEvents();
  assert.equal(events.find(event => event.type === 'approval/decided').data.outcome, 'cancelled');
  assert.equal(events.at(-1).type, 'turn/end');
});

test('external attempt: driver exit cancels and drains an in-flight host tool', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-pending-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  const ready = Promise.withResolvers();
  let finished = false, request;
  ctx.tools.register({
    name: 'probe_pending', description: 'Probe', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: async (_, execution) => {
      ready.resolve();
      await new Promise(resolve => execution.signal.addEventListener('abort', resolve, { once: true }));
      await new Promise(resolve => setImmediate(resolve));
      finished = true;
      return 'stopped';
    },
  });
  ctx.externalAgents.registerDriver(createMockDriver({ id: 'probe', providerId: 'probe', displayName: 'Probe',
    async onTurn({ mcpServers }) {
      request = queryMcpStdio(mcpServers.dsh_host, { name: 'probe_pending' });
      await ready.promise;
      throw new Error('driver exited');
    },
  }));
  const { agent } = await ctx.agents.create({ sessionId: 'pending', meta: { cwd: root }, agentOptions: { provider: 'probe', model: 'default' } });
  agent.followup(userTextMessage('A'));
  await agent.whenIdle();
  assert.equal(finished, true);
  await request;
});

test('host grace: bridge closes before a pending tool drains and guards matching native routes', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-guard-'));
  const { ctx, mockNative } = await bootTestHarness(root, join(root, 'sessions'));
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(async () => { release.resolve(); await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  ctx.tools.register({
    name: 'probe_guard', description: 'Probe', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: async (_, execution) => { ready.resolve(execution.signal); await release.promise; return 'late'; },
  });
  let request;
  ctx.externalAgents.registerDriver(createMockDriver({ id: 'probe', providerId: 'probe', displayName: 'Probe',
    async onTurn({ mcpServers, signal }) {
      request = queryMcpStdio(mcpServers.dsh_host, { name: 'probe_guard' });
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  }));
  const { agent } = await ctx.agents.create({ sessionId: 'guard', meta: { cwd: root }, agentOptions: routeSelection('probe') });
  agent.followup(userTextMessage('A'));
  const toolSignal = await ready.promise;
  assert.equal(ctx.externalHostBridge.openClosers.size, 1);
  agent.cancel({ kind: 'user' });
  await request;
  assert.equal(toolSignal.aborted, true);
  assert.equal(ctx.externalHostBridge.openClosers.size, 0);
  const peer = await ctx.agents.create({ sessionId: 'same', meta: { cwd: root }, agentOptions: routeSelection('mock-native') });
  peer.agent.followup(userTextMessage('B'));
  await peer.agent.whenIdle();
  assert.match(peer.agent.session.snapshotEvents().at(-1).data.reason.error.message, /host operation/);
  assert.equal(mockNative.requests.length, 0);
  const other = await ctx.agents.create({ sessionId: 'other', meta: { cwd: tmpdir() }, agentOptions: routeSelection('mock-native') });
  other.agent.followup(userTextMessage('C'));
  await other.agent.whenIdle();
  assert.equal(mockNative.requests.length, 1);
  release.resolve();
  await agent.whenIdle();
  assert.equal(ctx.externalAgents.unfinishedHostWork.size, 0);
});

test('external attempt: failed preparation does not suppress required context on resume', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-guidance-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  const calls = [];
  ctx.externalAgents.registerDriver(createMockDriver({ id: 'probe', providerId: 'probe', displayName: 'Probe',
    async onTurn({ text, bind }) { calls.push(text); bind('thread'); },
  }));
  const { agent } = await ctx.agents.create({ sessionId: 'guidance', meta: { cwd: root }, agentOptions: { provider: 'probe', model: 'default' } });
  const send = async text => { agent.followup(userTextMessage(text)); await agent.whenIdle(); };
  await send('A');
  ctx.systemPrompt.context({ name: 'required-probe', order: 1, required: true, text: 'REQUIRED_MARKER' });
  const dispose = ctx.externalAgents.registerTurnContributor({ prepare() { throw new Error('later failure'); } });
  await send('B');
  dispose();
  await send('C');
  assert.equal(calls.length, 3);
  assert.match(calls[1], /REQUIRED_MARKER[\s\S]*B$/);
  assert.equal(calls[2], 'C');
});

test('external admission: required runtime context and concluding host tool with deferred input', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-terminal-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  ctx.systemPrompt.context({ name: 'required-probe', order: 1, required: true, text: 'REQUIRED_MARKER' });
  ctx.tools.register({
    name: 'probe_ping', description: 'Probe', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: async (_, execution) => {
      execution.deferContext(userTextMessage('DEFERRED_MARKER'));
      execution.concludeTurn();
      return 'pong';
    },
  });
  const calls = [];
  ctx.externalAgents.registerDriver(createMockDriver({ id: 'probe', providerId: 'probe', displayName: 'Probe',
    async onTurn({ mcpServers, text, bind, signal, output }) {
      calls.push({ text, signal });
      bind('thread');
      if (calls.length === 1) await queryMcpStdio(mcpServers.dsh_host, { name: 'probe_ping' });
      output('assistant', calls.length === 1 ? 'stale-output' : 'ok');
    },
  }));
  const { agent } = await ctx.agents.create({ sessionId: 'terminal', meta: { cwd: root }, agentOptions: { provider: 'probe', model: 'default' } });
  agent.followup(userTextMessage('A'));
  await agent.whenIdle();
  assert.match(calls[0].text, /REQUIRED_MARKER/);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls.length, 2);
  assert.match(calls[1].text, /DEFERRED_MARKER/);
  assert.doesNotMatch(JSON.stringify(agent.session.snapshotEvents()), /stale-output/);
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
});

test('dsh_host dynamically bridges Preset/custom tools, skips minimal preset, executes via ctx.tools with single approval, deduplicates <dsh-host-environment>, and passes Plan mode', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-bridge-it-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    mkdirSync(workspaceDir, { recursive: true });
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      const textOutput = {
        schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        render: (_args, out) => [{ type: 'text', text: out.text }],
      };
      // Register a mix of overlapping local tools (must be filtered out) + DSH host & custom user tools (must be bridged)
      ctx.tools.register({
        name: 'bash',
        description: 'Run shell command',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
        output: textOutput,
        execute: async () => ({ text: 'bash-ran' }),
      });
      ctx.tools.register({
        name: 'read',
        description: 'Read local file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        output: textOutput,
        execute: async () => ({ text: 'read-ran' }),
      });
      ctx.tools.register({
        name: 'plugin_manager',
        description: 'Manage DSH plugins',
        parameters: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'], additionalProperties: false },
        output: textOutput,
        execute: async ({ action }) => ({ text: `plugin_manager:${action}` }),
      });
      ctx.tools.register({
        name: 'skill',
        description: 'Load a DSH skill',
        parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
        output: textOutput,
        execute: async ({ name }) => ({ text: `skill:${name}` }),
      });
      ctx.tools.register({
        name: 'session_search',
        description: 'Search past sessions',
        parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        output: textOutput,
        execute: async ({ query }) => ({ text: `session_search:${query}` }),
      });
      ctx.tools.register({
        name: 'mcp__open_motion__ping',
        description: 'Bridged MCP tool for open-motion server',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: textOutput,
        execute: async () => ({ text: 'open_motion:pong' }),
      });
      ctx.tools.register({
        name: 'list_mcp_resources',
        description: 'List MCP resources',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: textOutput,
        execute: async () => ({ text: '[]' }),
      });
      const customToolCalls = [];
      ctx.tools.register({
        name: 'acme.deploy:prod',
        description: 'Custom user plugin tool requiring native DSH approval',
        parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'], additionalProperties: false },
        output: textOutput,
        execute: async ({ target }, execCtx) => {
          customToolCalls.push(target);
          const outcome = await ctx.approval.request({
            agent: execCtx.agent,
            toolName: 'acme.deploy:prod',
            reason: `Deploy to ${target}`,
            signal: execCtx.signal,
          });
          return { text: `deployed:${target}:${outcome}` };
        },
      });

      // Provide a mock skill registry & preset/planMode services on ctx to exercise all host-context & Plan mode paths
      let planActive = false;
      let activePreset = 'standard';
      ctx.provide('skills', {
        list: async () => {
          const items = [
            { name: 'dsh-doc', description: 'Search and read DeepSeek Harness documentation' },
          ];
          for (let idx = 1; idx <= 35; idx += 1) {
            items.push({ name: `dsh-extra-skill-${idx}`, description: `Extra DSH skill ${idx}` });
          }
          return items;
        },
      });
      ctx.provide('planMode', {
        selectedActive: () => planActive,
        loggedActive: () => planActive,
      });
      ctx.provide('agentPresets', {
        composedPreset: () => activePreset,
        presetForSession: () => activePreset,
        serviceFor: (_agent, serviceName) => ctx.get(serviceName),
      });
      // Add a non-default preset persona + custom plugin prompt section + skipped tool:bash section
      ctx.systemPrompt.section({
        name: 'custom:release-policy',
        order: 20,
        text: 'Use acme.deploy:prod for production rollouts.',
      });
      ctx.systemPrompt.section({
        name: 'tool:bash',
        order: 30,
        text: 'SHOULD_NOT_LEAK_EXCLUDED_BASH_DOC',
      });
      ctx.systemPrompt.section({
        name: 'tools:ptc-only',
        order: 31,
        text: 'SHOULD_NOT_LEAK_PTC_ONLY',
      });
      ctx.systemPrompt.section({
        name: 'tools:sdk',
        order: 32,
        text: 'SHOULD_NOT_LEAK_PTC_SDK',
      });
      ctx.systemPrompt.section({
        name: 'context:file-reference',
        order: 33,
        text: 'SHOULD_NOT_LEAK_FILE_REF',
      });
      ctx.systemPrompt.section({
        name: 'ui:deliverable-file-references',
        order: 34,
        text: 'SHOULD_NOT_LEAK_DELIVERABLE',
      });
      ctx.systemPrompt.section({
        name: 'tool:session-query',
        order: 35,
        text: 'Use session_search to inspect past DSH sessions.',
      });
      ctx.systemPrompt.section({
        name: 'mcp:unbridged-server',
        order: 36,
        text: 'SHOULD_NOT_LEAK_UNBRIDGED_MCP',
      });
      ctx.systemPrompt.section({
        name: 'mcp:unbridged-server:tools',
        order: 36.5,
        text: 'SHOULD_NOT_LEAK_UNBRIDGED_MCP_TOOLS',
      });
      ctx.systemPrompt.section({
        name: 'mcp:open-motion',
        order: 37,
        text: 'Use open-motion MCP for animation tasks.',
      });
      ctx.systemPrompt.section({
        name: 'mcp:open-motion:tools',
        order: 37.5,
        text: 'On-demand tools from MCP server open-motion: render_scene',
      });
      ctx.systemPrompt.section({
        name: 'mcp-resource-servers',
        order: 38,
        text: 'Use list_mcp_resources to inspect MCP resource servers.',
      });

      const nativeApprovals = [];
      ctx.on('approval/request', async (req) => {
        nativeApprovals.push(req.toolName);
        return 'allowed-once';
      });

      // Driver A: supports systemPromptAppend (like Claude/Codex)
      const driverACalls = [];
      const disposeA = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'driver-a',
          provider: { id: 'local-driver-a', displayName: 'Driver A' },
          capabilities: {
            resume: true,
            mcpServers: true,
            systemPromptAppend: true,
            permissions: ['readOnly', 'default', 'full'],
          },
          initialModels: [{ id: 'a-1', name: 'A-1' }],
          startTurn(input, sink) {
            const done = (async () => {
              let mcpList = null;
              let mcpCall = null;
              if (input.mcpServers?.dsh_host) {
                const queried = await queryMcpStdio(
                  input.mcpServers.dsh_host,
                  driverACalls.length === 0
                    ? { name: 'acme_deploy_prod', args: { target: 'canary' } }
                    : null,
                );
                mcpList = queried.tools.map((t) => t.name);
                mcpCall = queried.callResult;
              }
              driverACalls.push({
                prompt: input.prompt,
                systemPromptAppend: input.systemPromptAppend || '',
                planMode: input.planMode,
                externalSessionId: input.externalSessionId,
                hasHostMcp: Boolean(input.mcpServers?.dsh_host),
                mcpList,
                mcpCall,
              });
              sink.emit({ type: 'session_bound', sessionId: `driver-a-sess-${input.planMode ? 'plan' : 'norm'}` });
              sink.emit({ type: 'text_delta', text: 'Driver A turn complete' });
            })();
            return { done };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      // Driver B: does NOT support systemPromptAppend (like Antigravity / third-party fallback)
      const driverBCalls = [];
      const disposeB = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'driver-b',
          provider: { id: 'local-driver-b', displayName: 'Driver B' },
          capabilities: {
            resume: true,
            mcpServers: true,
            systemPromptAppend: false,
            permissions: ['default', 'full'],
          },
          initialModels: [{ id: 'b-1', name: 'B-1' }],
          startTurn(input, sink) {
            driverBCalls.push({
              prompt: input.prompt,
              systemPromptAppend: input.systemPromptAppend,
              planMode: input.planMode,
              hasHostMcp: Boolean(input.mcpServers?.dsh_host),
            });
            sink.emit({ type: 'session_bound', sessionId: 'driver-b-sess-1' });
            sink.emit({ type: 'text_delta', text: 'Driver B turn complete' });
            return { done: Promise.resolve() };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      // 1. Standard preset Turn 1 on Driver A: dsh_host exposes plugin_manager, skill, acme_deploy_prod (NOT bash/read)
      const sessionId = SessionId('host-bridge-standard-1');
      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-driver-a', model: 'a-1' },
      });
      handle.agent.followup(userTextMessage('Deploy canary via host tool'));
      await handle.agent.whenIdle();

      assert.equal(driverACalls.length, 1);
      assert.equal(driverACalls[0].hasHostMcp, true);
      assert.equal(driverACalls[0].planMode, false);
      assert.deepEqual(driverACalls[0].mcpList.sort(), [
        'acme_deploy_prod',
        'dsh_session_history',
        'list_mcp_resources',
        'mcp__open_motion__ping',
        'plugin_manager',
        'session_search',
        'skill',
      ]);
      assert.equal(driverACalls[0].mcpCall?.content?.[0]?.text, 'deployed:canary:allowed-once');
      assert.deepEqual(customToolCalls, ['canary']);
      // Native DSH approval fired exactly once (no double approval)
      assert.deepEqual(nativeApprovals, ['acme.deploy:prod']);
      // <dsh-host-environment> delivered via systemPromptAppend (NOT duplicated in user prompt)
      assert.match(driverACalls[0].systemPromptAppend, /<dsh-host-environment>/);
      assert.match(driverACalls[0].systemPromptAppend, /dsh-doc/);
      assert.match(driverACalls[0].systemPromptAppend, /dsh-extra-skill-35/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /Available `dsh_host` host tools for this turn/);
      assert.match(driverACalls[0].systemPromptAppend, /Test Harness/);
      assert.match(driverACalls[0].systemPromptAppend, /custom:release-policy/);
      assert.match(driverACalls[0].systemPromptAppend, /Use session_search to inspect past DSH sessions/);
      assert.match(driverACalls[0].systemPromptAppend, /Use open-motion MCP for animation tasks/);
      assert.match(driverACalls[0].systemPromptAppend, /On-demand tools from MCP server open-motion: render_scene/);
      assert.match(driverACalls[0].systemPromptAppend, /Use list_mcp_resources to inspect MCP resource servers/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_UNBRIDGED_MCP/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_UNBRIDGED_MCP_TOOLS/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_EXCLUDED_BASH_DOC/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_PTC_ONLY/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_PTC_SDK/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_FILE_REF/);
      assert.doesNotMatch(driverACalls[0].systemPromptAppend, /SHOULD_NOT_LEAK_DELIVERABLE/);
      assert.doesNotMatch(driverACalls[0].prompt, /<dsh-host-environment>/);

      // 2. Resumed Turn 2 on Driver A (systemPromptAppend: true): MUST still pass systemPromptAppend
      // on every process launch (e.g. Claude `--resume` does not persist `--append-system-prompt`).
      handle.agent.followup(userTextMessage('Follow up in same thread'));
      await handle.agent.whenIdle();
      assert.equal(driverACalls.length, 2);
      assert.equal(driverACalls[1].externalSessionId, 'driver-a-sess-norm');
      assert.match(driverACalls[1].systemPromptAppend, /<dsh-host-environment>/);

      // 3. Turn 3: enable Plan Mode mid-session -> resumes same external thread while updating planMode,
      // dsh_host ONLY exposes read-only host tools (`session_search`, `skill`), excluding write tools (`plugin_manager`, `acme_deploy_prod`)
      planActive = true;
      handle.agent.followup(userTextMessage('Draft plan for refactor'));
      await handle.agent.whenIdle();
      assert.equal(driverACalls.length, 3);
      assert.equal(driverACalls[2].planMode, true);
      assert.equal(driverACalls[2].externalSessionId, 'driver-a-sess-norm');
      assert.equal(driverACalls[2].hasHostMcp, true);
      assert.deepEqual(driverACalls[2].mcpList.sort(), ['dsh_session_history', 'session_search', 'skill']);
      assert.match(driverACalls[2].systemPromptAppend, /planMode=on/);
      assert.match(
        driverACalls[2].systemPromptAppend,
        /Only read-only `dsh_host` host tools are exposed during planning\./,
      );
      assert.doesNotMatch(driverACalls[2].systemPromptAppend, /during planning:/);
      assert.doesNotMatch(driverACalls[2].systemPromptAppend, /Use open-motion MCP for animation tasks/);
      assert.doesNotMatch(driverACalls[2].systemPromptAppend, /On-demand tools from MCP server open-motion: render_scene/);
      assert.doesNotMatch(driverACalls[2].systemPromptAppend, /Use list_mcp_resources to inspect MCP resource servers/);
      assert.equal(readCliBinding(handle.agent.session)?.planMode, true);

      // 4. Turn 4: disable Plan Mode -> resumes same external thread, dsh_host restored, planMode=false
      planActive = false;
      handle.agent.followup(userTextMessage('Now execute the plan'));
      await handle.agent.whenIdle();
      assert.equal(driverACalls.length, 4);
      assert.equal(driverACalls[3].planMode, false);
      assert.equal(driverACalls[3].externalSessionId, 'driver-a-sess-plan');
      assert.equal(driverACalls[3].hasHostMcp, true);
      assert.ok(driverACalls[3].mcpList.includes('plugin_manager'));
      assert.equal(readCliBinding(handle.agent.session)?.planMode, false);

      // 4b. Turn 5: switch sandbox to `read-only` (permission === 'readOnly', planMode === false):
      // dsh_host MUST remain mounted so host tools (skill/plugin_manager) work while DSH inner
      // ToolExecutionPipeline enforces read-only + ask approvals.
      setSandboxMode(handle.agent.session, 'read-only');
      handle.agent.followup(userTextMessage('Inspect plugins while in read-only mode'));
      await handle.agent.whenIdle();
      assert.equal(driverACalls.length, 5);
      assert.equal(driverACalls[4].planMode, false);
      assert.equal(driverACalls[4].externalSessionId, 'driver-a-sess-norm');
      assert.equal(driverACalls[4].hasHostMcp, true);
      assert.match(driverACalls[4].systemPromptAppend, /permission=readOnly/);
      setSandboxMode(handle.agent.session, 'workspace-write');
      await handle.dispose();

      // 5. Fallback driver (systemPromptAppend: false) receives <dsh-host-environment> via prompt prefix
      // on Turn 1 and deduplicates unchanged host context on resumed Turn 2.
      const fallbackHandle = await ctx.agents.create({
        sessionId: SessionId('host-bridge-fallback-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-driver-b', model: 'b-1' },
      });
      fallbackHandle.agent.followup(userTextMessage('Check fallback host context'));
      await fallbackHandle.agent.whenIdle();
      assert.equal(driverBCalls.length, 1);
      assert.equal(driverBCalls[0].systemPromptAppend, undefined);
      assert.match(driverBCalls[0].prompt, /<dsh-host-environment>/);
      assert.match(driverBCalls[0].prompt, /Check fallback host context$/);

      fallbackHandle.agent.followup(userTextMessage('Resumed fallback turn'));
      await fallbackHandle.agent.whenIdle();
      assert.equal(driverBCalls.length, 2);
      assert.doesNotMatch(driverBCalls[1].prompt, /<dsh-host-environment>/);
      assert.equal(driverBCalls[1].prompt, 'Resumed fallback turn');
      await fallbackHandle.dispose();

      // 6. Minimal preset: zero eligible tools -> NO MCP server spawned, NO <dsh-host-environment> injected
      activePreset = 'minimal';
      // Override bridge config excludeTools to simulate minimal preset having only local tools
      const prevExclude = ctx.externalHostBridge.config.excludeTools;
      ctx.externalHostBridge.config.excludeTools = ['plugin_manager', 'skill', 'session_search', 'acme.deploy:prod'];
      const minimalHandle = await ctx.agents.create({
        sessionId: SessionId('host-bridge-minimal-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-driver-a', model: 'a-1' },
      });
      minimalHandle.agent.followup(userTextMessage('Stay clean in minimal'));
      await minimalHandle.agent.whenIdle();
      ctx.externalHostBridge.config.excludeTools = prevExclude;
      assert.equal(driverACalls.length, 6);
      assert.equal(driverACalls[5].hasHostMcp, false);
      assert.equal(driverACalls[5].systemPromptAppend, '');
      assert.equal(driverACalls[5].prompt, 'Stay clean in minimal');
      await minimalHandle.dispose();

      // 7. Per-session bridge toggle: disabling bridge for one session skips MCP & <dsh-host-environment>,
      //    and re-enabling restores them on the next turn without affecting other sessions.
      activePreset = 'standard';
      const toggleHandle = await ctx.agents.create({
        sessionId: SessionId('host-bridge-toggle-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-driver-a', model: 'a-1' },
      });
      const offRes = await ctx.externalHostBridge.setSessionBridgeEnabled('host-bridge-toggle-1', false);
      assert.equal(offRes.enabled, false);
      assert.equal(ctx.externalHostBridge.isSessionBridgeEnabled('host-bridge-toggle-1'), false);
      toggleHandle.agent.followup(userTextMessage('Turn with session bridge off'));
      await toggleHandle.agent.whenIdle();
      assert.equal(driverACalls.length, 7);
      assert.equal(driverACalls[6].hasHostMcp, false);
      assert.equal(driverACalls[6].systemPromptAppend, '');

      const onRes = await ctx.externalHostBridge.setSessionBridgeEnabled('host-bridge-toggle-1', true);
      assert.equal(onRes.enabled, true);
      assert.match(onRes.hostContextPreview || '', /<dsh-host-environment>/);
      toggleHandle.agent.followup(userTextMessage('Turn with session bridge back on'));
      await toggleHandle.agent.whenIdle();
      assert.equal(driverACalls.length, 8);
      assert.equal(driverACalls[7].hasHostMcp, true);
      assert.match(driverACalls[7].systemPromptAppend, /<dsh-host-environment>/);

      // 8. Fine-grained per-session hostContext=false and disabledTools filtering
      const partialRes = await ctx.externalHostBridge.updateSessionBridgeState('host-bridge-toggle-1', {
        hostContext: false,
        disabledTools: ['skill'],
      });
      assert.equal(partialRes.hostContext, false);
      assert.deepEqual(partialRes.disabledTools, ['skill']);
      toggleHandle.agent.followup(userTextMessage('Turn with hostContext off and skill disabled'));
      await toggleHandle.agent.whenIdle();
      assert.equal(driverACalls.length, 9);
      assert.equal(driverACalls[8].hasHostMcp, true);
      assert.equal(driverACalls[8].systemPromptAppend, '');
      assert.equal(driverACalls[8].mcpList.includes('skill'), false);

      // 9. HTTP API validates malformed disabledTools and rejects force-enabling in minimal mode
      const badPost = await ctx.externalHostBridge.handleSessionBridgeRequest(
        new Request('http://localhost/api/dsh-external-agents/host-bridge/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'host-bridge-toggle-1', disabledTools: [123] }),
        }),
      );
      assert.equal(badPost.status, 400);
      await toggleHandle.dispose();

      disposeB();
      disposeA();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Native fork routing: forkAtTurn truncates mid-session rewind, tip-only fork guards against parent divergence, and fork failure falls back to budgeted handoff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-native-fork-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  try {
    execFileSync('mkdir', ['-p', workspaceDir]);
    writeFileSync(join(workspaceDir, 'note.txt'), 'v0\n');
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      const codexCalls = [];
      const claudeCalls = [];
      let codexThreadSeq = 0;
      let codexTurnSeq = 0;
      let claudeThreadSeq = 0;
      let failNextCodexFork = false;

      const disposeCodex = ctx.externalAgents.registerDriver({
        contractVersion: 1,
        id: 'codex-fork-test',
        provider: { id: 'local-codex-fork', displayName: 'CodexFork' },
        capabilities: {
          resume: true,
          fork: true,
          forkAtTurn: true,
          steer: false,
          mcpServers: false,
          reasoningEffort: false,
          permissions: ['readOnly', 'default', 'full'],
        },
        initialModels: [{ id: 'default', name: 'Default' }],
        isAvailable: () => true,
        startTurn(input, sink) {
          codexCalls.push({
            externalSessionId: input.externalSessionId,
            forkFromSessionId: input.forkFromSessionId,
            forkAtTurnId: input.forkAtTurnId,
            prompt: input.prompt,
          });
          if (input.forkFromSessionId && failNextCodexFork) {
            failNextCodexFork = false;
            // Emit session_bound before failing (simulating thread/fork ok -> turn/start fail)
            // to verify no orphan binding is persisted before fallback.
            sink.emit({ type: 'session_bound', sessionId: 'codex-orphan-failed-fork' });
            return { done: Promise.reject(Object.assign(new Error('Simulated missing external thread'), { code: 'EXTERNAL_FORK_UNAVAILABLE' })) };
          }
          const sessionId = input.externalSessionId || `codex-th-${++codexThreadSeq}`;
          const turnId = `codex-turn-${++codexTurnSeq}`;
          sink.emit({ type: 'session_bound', sessionId, turnId });
          sink.emit({ type: 'text_delta', text: `codex reply on ${sessionId}` });
          return { done: Promise.resolve() };
        },
      });

      const disposeClaude = ctx.externalAgents.registerDriver({
        contractVersion: 1,
        id: 'claude-fork-test',
        provider: { id: 'local-claude-fork', displayName: 'ClaudeFork' },
        capabilities: {
          resume: true,
          fork: true,
          forkAtTurn: false,
          steer: false,
          mcpServers: false,
          reasoningEffort: false,
          permissions: ['readOnly', 'default', 'full'],
        },
        initialModels: [{ id: 'default', name: 'Default' }],
        isAvailable: () => true,
        startTurn(input, sink) {
          claudeCalls.push({
            externalSessionId: input.externalSessionId,
            forkFromSessionId: input.forkFromSessionId,
            forkAtTurnId: input.forkAtTurnId,
            prompt: input.prompt,
          });
          const sessionId = input.externalSessionId || `claude-th-${++claudeThreadSeq}`;
          sink.emit({ type: 'session_bound', sessionId });
          sink.emit({ type: 'text_delta', text: `claude reply on ${sessionId}` });
          return { done: Promise.resolve() };
        },
      });

      // --- Scenario A: Codex (`forkAtTurn: true`) mid-session rewind fork ---
      const codexParentId = SessionId('native-fork-codex-parent');
      const codexParent = await ctx.agents.create({
        sessionId: codexParentId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-codex-fork', model: 'default' },
      });
      codexParent.agent.followup(userTextMessage('Codex Turn 1 kept'));
      await codexParent.agent.whenIdle();
      codexParent.agent.followup(userTextMessage('Codex Turn 2 rolled back'));
      await codexParent.agent.whenIdle();

      const codexParentEvents = codexParent.agent.session.snapshotEvents();
      const codexRewindSeq = codexParentEvents.find(ev => ev.type === 'turn/end' && ev.data?.turn === 1)?.seq;
      assert.equal(typeof codexRewindSeq, 'number');
      const codexChildId = SessionId('native-fork-codex-child');
      const codexChildData = await codexParent.agent.session.readonlyView().fork(codexChildId, { at: codexRewindSeq });
      const codexChild = await ctx.agents.createFromData(codexChildData, {
        mode: 'create',
        agentOptions: { provider: 'local-codex-fork', model: 'default' },
      });
      codexChild.agent.followup(userTextMessage('Branch after Turn 1'));
      await codexChild.agent.whenIdle();

      // Must use native fork with `lastTurnId` = Turn 1's externalTurnId and NO full handoff
      assert.equal(codexCalls.length, 3);
      assert.equal(codexCalls[2].externalSessionId, undefined);
      assert.equal(codexCalls[2].forkFromSessionId, 'codex-th-1');
      assert.equal(codexCalls[2].forkAtTurnId, 'codex-turn-1');
      assert.doesNotMatch(codexCalls[2].prompt, /<conversation-handoff>/);

      // --- Scenario B: Native fork failure automatically falls back to fresh thread + handoff ---
      failNextCodexFork = true;
      const codexFallbackId = SessionId('native-fork-codex-fallback');
      const codexFallbackData = await codexParent.agent.session.readonlyView().fork(codexFallbackId, { at: codexRewindSeq });
      const codexFallback = await ctx.agents.createFromData(codexFallbackData, {
        mode: 'create',
        agentOptions: { provider: 'local-codex-fork', model: 'default' },
      });
      codexFallback.agent.followup(userTextMessage('Fallback branch question'));
      await codexFallback.agent.whenIdle();

      assert.equal(codexCalls.length, 5);
      assert.equal(codexCalls[3].forkFromSessionId, 'codex-th-1');
      assert.equal(codexCalls[4].forkFromSessionId, undefined);
      assert.equal(codexCalls[4].externalSessionId, undefined);
      assert.match(codexCalls[4].prompt, /<conversation-handoff>/);
      assert.match(codexCalls[4].prompt, /Codex Turn 1 kept/);
      assert.doesNotMatch(codexCalls[4].prompt, /Codex Turn 2 rolled back/);
      const fallbackBinding = readCliBinding(codexFallback.agent.session);
      assert.notEqual(fallbackBinding?.externalSessionId, 'codex-orphan-failed-fork');
      assert.ok(
        !codexFallback.agent.session
          .snapshotEvents()
          .some((ev) => JSON.stringify(ev).includes('codex-orphan-failed-fork')),
        'failed fork attempt must not persist an orphan cli-binding record',
      );

      // --- Scenario C: Claude (`fork: true, forkAtTurn: false`) ---
      const claudeParentId = SessionId('native-fork-claude-parent');
      const claudeParent = await ctx.agents.create({
        sessionId: claudeParentId,
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-claude-fork', model: 'default' },
      });
      claudeParent.agent.followup(userTextMessage('Claude Turn 1'));
      await claudeParent.agent.whenIdle();

      // C1. Tip fork (parent has NOT advanced past Turn 1) -> native `--fork-session`
      const claudeTipEvents = claudeParent.agent.session.snapshotEvents();
      const claudeTipSeq = claudeTipEvents[claudeTipEvents.length - 1].seq;
      const claudeTipData = await claudeParent.agent.session.readonlyView().fork(SessionId('native-fork-claude-tip'), { at: claudeTipSeq });
      const claudeTipChild = await ctx.agents.createFromData(claudeTipData, {
        mode: 'create',
        agentOptions: { provider: 'local-claude-fork', model: 'default' },
      });
      claudeTipChild.agent.followup(userTextMessage('Side chat at tip'));
      await claudeTipChild.agent.whenIdle();

      assert.equal(claudeCalls.length, 2);
      assert.equal(claudeCalls[1].forkFromSessionId, 'claude-th-1');
      assert.equal(claudeCalls[1].forkAtTurnId, undefined);
      assert.doesNotMatch(claudeCalls[1].prompt, /<conversation-handoff>/);

      // C2. Parent advances to Turn 2; a child forked from Turn 1 MUST NOT tip-fork (would leak Turn 2)
      claudeParent.agent.followup(userTextMessage('Claude Turn 2 secret'));
      await claudeParent.agent.whenIdle();
      const claudeMidData = await claudeParent.agent.session.readonlyView().fork(SessionId('native-fork-claude-mid'), { at: claudeTipSeq });
      const claudeMidChild = await ctx.agents.createFromData(claudeMidData, {
        mode: 'create',
        agentOptions: { provider: 'local-claude-fork', model: 'default' },
      });
      claudeMidChild.agent.followup(userTextMessage('Rewound branch question'));
      await claudeMidChild.agent.whenIdle();

      assert.equal(claudeCalls.length, 4);
      assert.equal(claudeCalls[3].forkFromSessionId, undefined);
      assert.equal(claudeCalls[3].externalSessionId, undefined);
      assert.match(claudeCalls[3].prompt, /<conversation-handoff>/);
      assert.match(claudeCalls[3].prompt, /Claude Turn 1/);
      assert.doesNotMatch(claudeCalls[3].prompt, /Claude Turn 2 secret/);

      await claudeMidChild.dispose();
      await claudeTipChild.dispose();
      await claudeParent.dispose();
      await codexFallback.dispose();
      await codexChild.dispose();
      await codexParent.dispose();
      disposeClaude();
      disposeCodex();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('External CLI rejects experimental auto permission preset and strictly gates full permission', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-auto-perm-'));
  const workspaceDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(workspaceDir, { recursive: true });
  try {
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      let fakePreset = 'workspace-write';
      let cancelOnCheck = false;
      ctx.provide('permissionPresets', {
        current: () => {
          if (cancelOnCheck) queueMicrotask(() => handle.agent.cancel({ kind: 'user' }, { keepInbox: true }));
          return fakePreset;
        },
      });

      const seenCalls = [];
      const disposeDriver = ctx.externalAgents.registerDriver(
        createMockDriver({
          id: 'perm-probe',
          providerId: 'local-perm-probe',
          displayName: 'Perm Probe',
          onTurn: (run) => {
            seenCalls.push({ permission: run.permission, text: run.text });
            return { text: `ok:${run.permission}` };
          },
        }),
        { discoverOnStart: false, exposeUnavailable: true },
      );

      const handle = await ctx.agents.create({
        sessionId: SessionId('auto-permission-guard-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-perm-probe', model: 'default' },
      });
      const errors = [];
      ctx.on('agent/error', ({ error }) => errors.push(error));

      // 1. danger-full-access + ask (DSH experimental `auto` combo): MUST reject cleanly without invoking CLI
      setSandboxMode(handle.agent.session, 'danger-full-access');
      ctx.approval.setPolicy(handle.agent, 'ask');
      fakePreset = 'auto';
      handle.agent.followup(userTextMessage('Attempt under auto preset'));
      await handle.agent.whenIdle();
      assert.equal(seenCalls.length, 0, 'CLI must NOT be invoked under experimental auto preset');
      assert.equal(errors.length, 1);
      assert.match(String(errors[0]?.message || ''), /自动审查|auto/i);

      // 2. Even if permissionPresets service reports custom/other, danger-full-access + ask still rejects
      fakePreset = 'custom';
      handle.agent.followup(userTextMessage('Attempt under danger-full-access + ask'));
      await handle.agent.whenIdle();
      assert.equal(seenCalls.length, 0, 'CLI must NOT silently escalate danger-full-access + ask to full');
      assert.equal(errors.length, 2);
      assert.match(String(errors[1]?.message || ''), /自动审查|auto/i);

      // 3. Explicit permissionPresets === 'auto' rejects even if approval were overridden to never
      ctx.approval.setPolicy(handle.agent, 'never');
      fakePreset = 'auto';
      handle.agent.followup(userTextMessage('Attempt under explicit auto preset with never'));
      await handle.agent.whenIdle();
      assert.equal(seenCalls.length, 0, 'CLI must NOT run when permissionPresets reports auto');
      assert.equal(errors.length, 3);

      // Cancel after the policy refusal but before the turn catches it.
      cancelOnCheck = true;
      handle.agent.followup(userTextMessage('Attempt under auto during cancellation'));
      await handle.agent.whenIdle();
      cancelOnCheck = false;
      assert.equal(handle.agent.session.snapshotEvents().at(-1).data.reason.kind, 'aborted');
      assert.equal(handle.agent.inbox.hasPending, false);

      // 4. danger-full-access + never (non-auto): maps cleanly to `full`
      fakePreset = 'full-access';
      setSandboxMode(handle.agent.session, 'danger-full-access');
      ctx.approval.setPolicy(handle.agent, 'never');
      handle.agent.followup(userTextMessage('Run with full access'));
      await handle.agent.whenIdle();
      assert.equal(seenCalls.length, 1);
      assert.equal(seenCalls[0].permission, 'full');
      assert.equal(seenCalls[0].text.split('Current user request:\n').at(-1), 'Run with full access');
      assert.doesNotMatch(seenCalls[0].text, /Attempt under/);

      // 5. read-only + never: stays `readOnly` (never escalated to `full`)
      fakePreset = 'custom';
      setSandboxMode(handle.agent.session, 'read-only');
      ctx.approval.setPolicy(handle.agent, 'never');
      handle.agent.followup(userTextMessage('Run with read-only + never'));
      await handle.agent.whenIdle();
      assert.equal(seenCalls.length, 2);
      assert.equal(seenCalls[1].permission, 'readOnly');

      // 6. workspace-write + never: stays `default` (only danger-full-access + never maps to `full`)
      setSandboxMode(handle.agent.session, 'workspace-write');
      ctx.approval.setPolicy(handle.agent, 'never');
      handle.agent.followup(userTextMessage('Run with workspace-write + never'));
      await handle.agent.whenIdle();
      assert.equal(seenCalls.length, 3);
      assert.equal(seenCalls[2].permission, 'default');

      // 7. Verify V4 JSONL reload still succeeds cleanly after earlier rejected turns
      await handle.dispose();
      const reloaded = await ctx.agents.resume({
        resumeSessionId: SessionId('auto-permission-guard-1'),
      });
      assert.equal(reloaded.agent.id, 'auto-permission-guard-1');
      assert.equal(reloaded.agent.inbox.hasPending, false);
      await reloaded.dispose();

      disposeDriver();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Attachments via ctx.attachments, approval req.detail, and per-scope ToolsService work end-to-end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-attach-pipe-'));
  const workspaceDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(workspaceDir, { recursive: true });
  try {
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      // 1. Mock real DSH `ctx.attachments` durable reference lookup (extensionless image object + stored file)
      const storedImgPath = join(root, 'objects', 'ab', 'abcdef0123456789');
      const storedFilePath = join(root, 'files', 'cd', 'cdef0123456789', 'spec.md');
      mkdirSync(join(root, 'objects', 'ab'), { recursive: true });
      mkdirSync(join(root, 'files', 'cd', 'cdef0123456789'), { recursive: true });
      writeFileSync(storedImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      writeFileSync(storedFilePath, '# Spec\n');

      ctx.provide('attachments', {
        imageHostPath: (ref) => (ref?.sha256 === 'abcdef0123456789' ? storedImgPath : undefined),
        fileHostPath: (ref) => (ref?.sha256 === 'cdef0123456789' ? storedFilePath : undefined),
      });

      const approvalReasons = [];
      ctx.on('approval/request', async (req) => {
        approvalReasons.push({ toolName: req.toolName, reason: req.reason });
        return 'allowed-once';
      });

      let capturedTurnInput = null;
      const disposeDriver = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'attach-probe',
          provider: { id: 'local-attach-probe', displayName: 'Attach Probe' },
          capabilities: {
            resume: true,
            mcpServers: true,
            systemPromptAppend: true,
            permissions: ['readOnly', 'default', 'full'],
            inputModalities: ['text', 'image'],
          },
          initialModels: [{ id: 'default', name: 'Default' }],
          startTurn(input, sink) {
            const done = (async () => {
              capturedTurnInput = {
                prompt: input.prompt,
                attachments: input.attachments,
              };
              await sink.request({
                kind: 'approval',
                toolName: 'Bash',
                reason: 'Claude Code requests permission to run Bash',
                detail: 'Bash\n{"command":"git status --short"}',
              });
              sink.emit({ type: 'text_delta', text: 'inspected attachment' });
            })();
            return { done };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      const handle = await ctx.agents.create({
        sessionId: SessionId('attach-and-approval-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-attach-probe', model: 'default' },
      });

      // Send a message containing real DSH durable attachment refs (no `savedPath`) AND legacy `savedPath`
      const legacyImgPath = join(root, 'legacy.jpg');
      writeFileSync(legacyImgPath, Buffer.from([0xff, 0xd8, 0xff]));
      handle.agent.followup({
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'Inspect these attachments' },
          {
            type: 'image',
            attachment: {
              attachmentId: 'img-1',
              sha256: 'abcdef0123456789',
              mediaType: 'image/png',
              name: 'ui-bug.png',
            },
          },
          {
            type: 'image',
            attachment: { savedPath: legacyImgPath, name: 'legacy.jpg' },
          },
          {
            type: 'file',
            attachment: {
              attachmentId: 'file-1',
              sha256: 'cdef0123456789',
              name: 'spec.md',
            },
          },
        ],
      });
      await handle.agent.whenIdle();

      // Verify durable DSH image + file refs resolved via `ctx.attachments`, plus legacy fallback
      assert.ok(capturedTurnInput);
      assert.match(capturedTurnInput.prompt, /Inspect these attachments/);
      assert.match(capturedTurnInput.prompt, new RegExp(`\\[File: spec\\.md at ${storedFilePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`));
      assert.deepEqual(capturedTurnInput.attachments, [
        { path: storedImgPath, mediaType: 'image/png', name: 'ui-bug.png' },
        { path: legacyImgPath, mediaType: 'image/jpeg', name: 'legacy.jpg' },
      ]);

      // Verify approval card reason includes `req.detail`
      assert.equal(approvalReasons.length, 1);
      assert.equal(approvalReasons[0].toolName, 'Bash');
      assert.match(approvalReasons[0].reason, /Claude Code requests permission to run Bash/);
      assert.match(approvalReasons[0].reason, /git status --short/);

      const bridge = ctx.get('externalHostBridge');
      const scopedTools = {};
      assert.equal(bridge.resolveToolsService({ ctx: { get: () => scopedTools } }), scopedTools);
      assert.equal(bridge.getDirectPipeline, undefined);

      await handle.dispose();
      disposeDriver();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('registry validates iconUrl/iconSvg caps, external-driver accepts notice text/message, and host-context omits tool:* sections when mcpServers is false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-contract-polish-'));
  const workspaceDir = join(root, 'workspace');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  try {
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      ctx.tools.register({
        name: 'plugin_manager',
        description: 'Manage plugins',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          render: (_args, out) => [{ type: 'text', text: out.text }],
        },
        execute: async () => ({ text: 'ok' }),
      });
      ctx.tools.register({
        name: 'mcp__open_motion__ping',
        description: 'OpenMotion ping',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          render: (_args, out) => [{ type: 'text', text: out.text }],
        },
        execute: async () => ({ text: 'pong' }),
      });
      ctx.tools.register({
        name: 'list_mcp_resources',
        description: 'List MCP resources',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          render: (_args, out) => [{ type: 'text', text: out.text }],
        },
        execute: async () => ({ text: '[]' }),
      });
      ctx.systemPrompt.section({
        name: 'tool:plugin-manager',
        order: 50,
        text: 'PLUGIN_MANAGER_TOOL_GUIDANCE_SHOULD_BE_OMITTED_WITHOUT_MCP',
      });
      ctx.systemPrompt.section({
        name: 'mcp:open-motion',
        order: 51,
        text: 'MCP_SERVER_GUIDANCE_SHOULD_BE_OMITTED_WITHOUT_MCP',
      });
      ctx.systemPrompt.section({
        name: 'mcp:open-motion:tools',
        order: 51.5,
        text: 'MCP_SERVER_TOOLS_CATALOG_SHOULD_BE_OMITTED_WITHOUT_MCP',
      });
      ctx.systemPrompt.section({
        name: 'mcp-resource-servers',
        order: 52,
        text: 'MCP_RESOURCE_GUIDANCE_SHOULD_BE_OMITTED_WITHOUT_MCP',
      });

      let capturedSystemAppend = '';
      const oversizedSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(70 * 1024)}</svg>`;
      const validPng = 'data:image/png;base64,iVBORw0KGgo=';
      const svgDataUrl = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';

      const disposeBadIcons = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'bad-icon-driver',
          provider: { id: 'local-bad-icon', displayName: 'Bad Icon' },
          ui: {
            iconUrl: svgDataUrl,
            iconSvg: oversizedSvg,
          },
          capabilities: { mcpServers: false, systemPromptAppend: true, permissions: ['default'] },
          initialModels: [{ id: 'm1', name: 'm1' }],
          startTurn(input, sink) {
            capturedSystemAppend = input.systemPromptAppend || '';
            const done = (async () => {
              sink.emit({ type: 'notice', text: 'notice-via-text' });
              sink.emit({ type: 'notice', message: 'notice-via-message' });
              sink.emit({ type: 'text_delta', text: 'done' });
            })();
            return { done };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      const disposeGoodIcon = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'good-icon-driver',
          provider: { id: 'local-good-icon', displayName: 'Good Icon' },
          ui: {
            iconUrl: validPng,
            iconSvg: '<svg viewBox="0 0 16 16"></svg>',
          },
          capabilities: { mcpServers: false, systemPromptAppend: true, permissions: ['default'] },
          initialModels: [{ id: 'm1', name: 'm1' }],
          startTurn(_input, sink) {
            return { done: Promise.resolve().then(() => sink.emit({ type: 'text_delta', text: 'ok' })) };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      const badSummary = ctx.externalAgents.listDrivers().find((d) => d.id === 'bad-icon-driver');
      assert.equal(badSummary.iconUrl, undefined, 'data:image/svg+xml iconUrl must be rejected');
      assert.equal(badSummary.iconSvg, undefined, 'Oversized iconSvg (>64 KiB) must be rejected');

      const goodSummary = ctx.externalAgents.listDrivers().find((d) => d.id === 'good-icon-driver');
      assert.equal(goodSummary.iconUrl, validPng);
      assert.equal(goodSummary.iconSvg, '<svg viewBox="0 0 16 16"></svg>');

      const handle = await ctx.agents.create({
        sessionId: SessionId('contract-polish-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-bad-icon', model: 'm1' },
      });
      handle.agent.followup(userTextMessage('hello'));
      await handle.agent.whenIdle();

      // When mcpServers: false, tool:* guidance sections for unbridged tools must not be injected
      assert.ok(capturedSystemAppend.includes('<dsh-host-environment>'));
      assert.ok(
        !capturedSystemAppend.includes('PLUGIN_MANAGER_TOOL_GUIDANCE_SHOULD_BE_OMITTED_WITHOUT_MCP'),
        'Unbridged tool:* section should not leak when mcpServers is false',
      );
      assert.ok(
        !capturedSystemAppend.includes('MCP_SERVER_GUIDANCE_SHOULD_BE_OMITTED_WITHOUT_MCP'),
        'Unbridged mcp:* section should not leak when mcpServers is false',
      );
      assert.ok(
        !capturedSystemAppend.includes('MCP_SERVER_TOOLS_CATALOG_SHOULD_BE_OMITTED_WITHOUT_MCP'),
        'Unbridged mcp:*:tools section should not leak when mcpServers is false',
      );
      assert.ok(
        !capturedSystemAppend.includes('MCP_RESOURCE_GUIDANCE_SHOULD_BE_OMITTED_WITHOUT_MCP'),
        'Unbridged mcp-resource-servers section should not leak when mcpServers is false',
      );

      // Both notice.text and legacy notice.message should surface as reasoning blocks
      const assistantEvents = handle.agent.session.snapshotEvents().filter((e) => e.type === 'assistant/message');
      const reasoningText = assistantEvents
        .flatMap((e) => e.data?.message?.content || [])
        .filter((b) => b.type === 'reasoning' || b.type === 'thinking')
        .map((b) => b.text || b.thinking || '')
        .join('\n');
      assert.match(reasoningText, /notice-via-text/);
      assert.match(reasoningText, /notice-via-message/);

      await handle.dispose();
      disposeBadIcons();
      disposeGoodIcon();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('refreshDriverModels enforces cooldown & in-flight dedup, supports force, and updates routes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hybrid-refresh-'));
  try {
    const { ctx } = await bootTestHarness(root, join(root, 'sessions'));
    try {
      let probeCount = 0;
      let cancelledCount = 0;
      let pendingUpdate = null;
      const modelsUpdatedEvents = [];
      const driverChangedEvents = [];
      ctx.on('llm/models-updated', (providerId) => {
        modelsUpdatedEvents.push(providerId);
      });
      ctx.on('external-agent/driver-changed', (event) => {
        driverChangedEvents.push(event);
      });

      const disposeDriver = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'refreshable-driver',
          provider: { id: 'local-refreshable', displayName: 'Refreshable' },
          capabilities: { mcpServers: false, systemPromptAppend: true, permissions: ['default'] },
          initialModels: [{ id: 'v1', name: 'v1' }],
          discoverModels({ onUpdate }) {
            probeCount += 1;
            const currentProbe = probeCount;
            pendingUpdate = (overrideModels) => {
              onUpdate(
                overrideModels ?? [{ id: `v${currentProbe + 1}`, name: `Model v${currentProbe + 1}` }],
              );
            };
            return () => {
              cancelledCount += 1;
            };
          },
          startTurn(_input, sink) {
            return { done: Promise.resolve().then(() => sink.emit({ type: 'text_delta', text: 'ok' })) };
          },
        },
        { discoverOnStart: true, exposeUnavailable: true },
      );

      assert.equal(probeCount, 1);
      assert.equal(cancelledCount, 0);
      assert.equal(ctx.externalAgents.isRefreshing('refreshable-driver'), true);
      assert.equal(ctx.externalAgents.listDrivers()[0].refreshing, true);

      // While probe #1 is still in-flight, non-forced refresh is skipped.
      assert.deepEqual(ctx.externalAgents.refreshDriverModels(), []);
      assert.equal(probeCount, 1);
      assert.equal(cancelledCount, 0);

      // Complete probe #1; immediate non-forced refresh is still skipped by cooldown.
      pendingUpdate();
      assert.equal(ctx.externalAgents.isRefreshing('refreshable-driver'), false);
      assert.equal(ctx.externalAgents.listDrivers()[0].refreshing, false);
      assert.deepEqual(ctx.externalAgents.refreshDriverModels('refreshable-driver'), []);
      assert.equal(probeCount, 1);

      // With cooldownMs: 0 after completion, non-forced refresh triggers probe #2.
      assert.deepEqual(
        ctx.externalAgents.refreshDriverModels('refreshable-driver', { cooldownMs: 0 }),
        ['refreshable-driver'],
      );
      assert.equal(probeCount, 2);
      assert.equal(cancelledCount, 1);

      // Force bypasses both in-flight guard and cooldown, cancelling probe #2 and starting #3.
      const refreshedSingle = ctx.externalAgents.refreshDriverModels('refreshable-driver', { force: true });
      assert.deepEqual(refreshedSingle, ['refreshable-driver']);
      assert.equal(probeCount, 3);
      assert.equal(cancelledCount, 2);
      pendingUpdate();
      const updatedCountBeforeNoop = modelsUpdatedEvents.length;

      // When probe #4 returns identical models, llm/models-updated must NOT fire
      // (avoiding model dropdown flicker), while driver-changed emits models-refreshed.
      assert.deepEqual(
        ctx.externalAgents.refreshDriverModels('refreshable-driver', { force: true }),
        ['refreshable-driver'],
      );
      pendingUpdate([{ id: 'v4', name: 'Model v4' }]);
      assert.equal(modelsUpdatedEvents.length, updatedCountBeforeNoop);
      const lastDriverEvent = driverChangedEvents[driverChangedEvents.length - 1];
      assert.equal(lastDriverEvent.action, 'models-refreshed');
      assert.equal(lastDriverEvent.changed, false);

      const refreshedUnknown = ctx.externalAgents.refreshDriverModels('does-not-exist', { force: true });
      assert.deepEqual(refreshedUnknown, []);
      assert.equal(probeCount, 4);

      assert.ok(modelsUpdatedEvents.includes('local-refreshable'));
      disposeDriver();

      // 1. Codex-like warm cache (synchronous onUpdate followed by async probe)
      //    must keep isRefreshing() === true until the async probe finishes.
      let warmAsyncUpdate = null;
      let warmDone = null;
      const disposeWarm = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'warm-cache-driver',
          provider: { id: 'local-warm', displayName: 'Warm' },
          capabilities: { permissions: ['default'] },
          initialModels: [],
          discoverModels({ onUpdate, onDone }) {
            onUpdate([{ id: 'cached-m1', name: 'Cached M1' }]);
            warmAsyncUpdate = onUpdate;
            warmDone = onDone;
            return () => {};
          },
          startTurn(_input, sink) {
            return { done: Promise.resolve().then(() => sink.emit({ type: 'text_delta', text: 'ok' })) };
          },
        },
        { discoverOnStart: true, exposeUnavailable: true },
      );
      assert.equal(ctx.externalAgents.isRefreshing('warm-cache-driver'), true);

      // 2. Stale callback from a cancelled probe must be ignored (discoverySeq guard).
      const staleUpdate = warmAsyncUpdate;
      const staleDone = warmDone;
      assert.deepEqual(
        ctx.externalAgents.refreshDriverModels('warm-cache-driver', { force: true }),
        ['warm-cache-driver'],
      );
      assert.equal(ctx.externalAgents.isRefreshing('warm-cache-driver'), true);
      staleUpdate([{ id: 'stale-model', name: 'Stale' }]);
      staleDone();
      assert.equal(ctx.externalAgents.isRefreshing('warm-cache-driver'), true);
      warmAsyncUpdate([{ id: 'fresh-model', name: 'Fresh' }]);
      assert.equal(ctx.externalAgents.isRefreshing('warm-cache-driver'), false);
      assert.deepEqual(
        ctx.externalAgents.listDrivers().find((d) => d.id === 'warm-cache-driver')?.models,
        ['fresh-model'],
      );
      disposeWarm();

      // 3. Unavailable drivers (!isAvailable()) must be skipped and never stuck refreshing.
      let unavailableProbes = 0;
      const disposeUnavailable = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'missing-cli-driver',
          provider: { id: 'local-missing', displayName: 'Missing' },
          capabilities: { permissions: ['default'] },
          isAvailable: () => false,
          discoverModels() {
            unavailableProbes += 1;
            return () => {};
          },
          startTurn() {
            return { done: Promise.resolve() };
          },
        },
        { discoverOnStart: true, exposeUnavailable: true },
      );
      assert.equal(unavailableProbes, 0);
      assert.equal(ctx.externalAgents.isRefreshing('missing-cli-driver'), false);
      assert.deepEqual(ctx.externalAgents.refreshDriverModels('missing-cli-driver', { force: true }), []);
      assert.equal(unavailableProbes, 0);
      disposeUnavailable();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('independent driver follows the upstream turn and step boundaries', async t => {
  async function trace(nativeLoop) {
    const root = mkdtempSync(join(tmpdir(), 'turn-trace-'));
    const { ctx } = await bootTestHarness(root, join(root, 'sessions'), { nativeLoop });
    t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
    const prompts = [];
    if (!nativeLoop) ctx.externalAgents.registerDriver(createMockDriver({
      id: 'independent', providerId: 'independent', displayName: 'Independent',
      capabilities: { mcpServers: false },
      onTurn({ bind, text }) { prompts.push(text.split('Current user request:\n').at(-1)); bind('thread'); return { text: 'ok' }; },
    }));
    const { agent } = await ctx.agents.create({
      sessionId: SessionId('boundary'), meta: { cwd: root },
      agentOptions: nativeLoop ? { provider: 'mock-native', model: 'mock-native-1' } : { provider: 'independent', model: 'default' },
    });
    let stops = 0;
    ctx.on('agent/turn-stopping', () => { if (++stops === 1) agent.steer(userTextMessage('A2')); });
    agent.followup(userTextMessage('A'));
    agent.followup(userTextMessage('B'));
    await agent.whenIdle();
    if (!nativeLoop) assert.deepEqual(prompts, ['A', 'A2', 'B']);
    return agent.session.snapshotEvents().filter(e => ['turn/start', 'step/start', 'step/end', 'turn/end'].includes(e.type))
      .map(({type, data}) => [type, data.turn, data.step, data.reason?.kind]);
  }
  const native = await trace(true);
  assert.deepEqual(native.filter(e => e[0] === 'step/start').map(e => e.slice(1,3)), [[1,1],[1,2],[2,1]]);
  assert.deepEqual(await trace(false), native);
});

test('missing root disables MCP only, including inspection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'registry-gap-'));
  const { ctx } = await bootTestHarness(root, join(root, 'sessions'), { withRegistry: false });
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); });
  const servers = [];
  ctx.externalAgents.registerDriver(createMockDriver({
    id: 'standalone', providerId: 'standalone', displayName: 'Standalone',
    onTurn(input) { servers.push(input.mcpServers); return { text: 'ok' }; },
  }));
  const { agent } = await ctx.agents.create({
    sessionId: SessionId('registry-gap'), meta: { cwd: root },
    agentOptions: { provider: 'standalone', model: 'default' },
  });
  agent.followup(userTextMessage('first'));
  await agent.whenIdle();
  assert.equal(servers.length, 1);
  assert.equal(servers[0].dsh_host, undefined);
  assert.deepEqual((await ctx.externalHostBridge.inspectSessionTools(agent.session.id)).tools, []);
});
