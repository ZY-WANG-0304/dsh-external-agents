/**
 * Full DSH 0.2.2-rc.3 Cordis runtime integration & Session Format V4 persistence tests.
 *
 * Boots real DSH core services (`sessions`, `sessionProjections`, `sessionPersistence`
 * JSONL backend, `llm`, `tools`, `systemPrompt`, `agents`, `sandboxPolicy`, `approval`)
 * alongside the plugin suite:
 *   - `dsh-external-agent-providers`
 *   - `dsh-hybrid-agent-loop`
 *   - `dsh-turn-rollback`
 *   - `dsh-external-subagent-bridge`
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
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPromptRegistry from '@deepseek-ai/dsh-system-prompt';
import ToolRegistry from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import ApprovalService from '@deepseek-ai/dsh-user-approval';
import CodingCliProvidersService from '../packages/dsh-external-agent-providers/src/index.mjs';
import CodingOrchestratorBridgeService from '../packages/dsh-external-subagent-bridge/src/index.mjs';
import HybridAgentLoop, {
  CLI_BINDING_RECORD_TYPE,
  readCliBinding,
} from '../packages/dsh-hybrid-agent-loop/src/index.mjs';
import TurnRollbackService from '../../dsh-turn-rollback/src/index.mjs';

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

async function bootTestHarness(workspaceDir, sessionsDir) {
  const ctx = new Context();
  const fibers = [
    ctx.plugin(SessionStore),
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(JsonlPersistence, { root: sessionsDir }),
    ctx.plugin(LlmRuntime),
    ctx.plugin(SystemPromptRegistry, { personaPrefix: 'Test Harness' }),
    ctx.plugin(ToolRegistry),
    ctx.plugin(NativeToolExecutor),
    ctx.plugin(AgentRegistry),
    ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspaceDir }),
    ctx.plugin(ApprovalService, { policy: 'ask' }),
    ctx.plugin(CodingCliProvidersService, {
      discoverOnStart: false,
      exposeUnavailable: true,
    }),
    ctx.plugin(CodingOrchestratorBridgeService, { enabled: true }),
    ctx.plugin(HybridAgentLoop, { agents: [] }),
    ctx.plugin(TurnRollbackService, { enabled: true, pinGitRefs: false }),
  ];

  for (const fiber of fibers) {
    await fiber.await();
  }
  const mockNative = new MockNativeLlmAdapter();
  ctx.llm.registerAdapter(['mock-native'], mockNative);

  return { ctx, mockNative };
}

test('DSH full Cordis runtime: external CLI turn, approval, V4 JSONL reload, provider switch, and turn rollback', async () => {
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
      const providers = ctx.llm.listProviders().map((p) => p.id);
      assert.ok(providers.includes('local-codex'));
      assert.ok(providers.includes('local-claude'));
      assert.ok(providers.includes('local-antigravity'));

      const codexModels = await ctx.llm.listModels('local-codex');
      assert.ok(codexModels.length >= 1);
      const resolvedClaude = await ctx.llm.resolveModelInfo('local-claude', 'sonnet');
      assert.ok(resolvedClaude.reasoning?.efforts?.some((e) => e.id === 'high'));

      const approvalsAsked = [];
      ctx.on('approval/request', async (req) => {
        approvalsAsked.push({ toolName: req.toolName, reason: req.reason });
        return 'allowed-once';
      });

      const cliCalls = [];
      ctx.codingCliProviders.setTurnRunner(async (run) => {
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
      await ctx.turnRollback.waitForSession(sessionId);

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

      // Test Turn Rollback of Turn 1 back to `initial\n`
      await ctx.turnRollback.waitForSession(sessionId);
      const checkpoints = await ctx.turnRollback.listCheckpoints(sessionId);
      assert.equal(checkpoints[0].turn, 1);
      assert.equal(checkpoints[0].canRollback, true);
      await ctx.turnRollback.rollbackTurn(sessionId, 1);
      assert.equal(readFileSync(join(workspaceDir, 'app.txt'), 'utf8'), 'initial\n');

      // Dispose live agent and RESUME from JSONL persistence — proves 100% V4 compliance
      await handle.dispose();
      const resumedHandle = await ctx.agents.resume({ resumeSessionId: sessionId });
      const resumedBinding = readCliBinding(resumedHandle.agent.session);
      assert.equal(resumedBinding?.engine, 'claude');
      assert.equal(resumedBinding?.externalSessionId, 'claude-thread-42');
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

test('DSH V4 persistence safety: cancelling mid-tool-call recovers pending tool and survives reload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-abort-'));
  const workspaceDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  try {
    execFileSync('git', ['init', '-b', 'main', workspaceDir]);
    const { ctx } = await bootTestHarness(workspaceDir, sessionsDir);
    try {
      const toolStarted = new Promise((resolve) => {
        ctx.codingCliProviders.setTurnRunner(async (run) => {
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
