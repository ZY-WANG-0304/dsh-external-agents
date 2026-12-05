/**
 * End-to-end DSH Bundle Composition & Boot test:
 * Boots DSH using `@deepseek-ai/dsh-app-boot` with an isolated temporary `DSH_HOME`
 * and profile containing `@deepseek-ai/dsh-base` + `dsh-external-agents` (standalone,
 * without `dsh-turn-rollback`).
 *
 * Proves:
 *   1. `cordis.patch.yml` disables built-in `agent-loop` cleanly without factory collision.
 *   2. `dsh-external-agent-providers`, `dsh-external-subagent-bridge`, and
 *      `dsh-hybrid-agent-loop` all mount via Cordis loader without requiring `dsh-turn-rollback`.
 *   3. Real local CLI provider registration + `ctx.llm.listProviders()` works inside a booted DSH profile.
 *   4. Native `ctx.subagents` + `codingOrchestratorBridge` delegate a real child subagent.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  boot,
  createRuntimeResolution,
  initProfile,
  loadProfileDirectory,
  PluginPackages,
  readProfilePatches,
} from '@deepseek-ai/dsh-app-boot';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { linkSuiteIntoProfile } from '../scripts/link-profile.mjs';

const DSH_MODULES_DIR =
  process.env.DSH_MODULES_DIR ||
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules';
const DSH_INSTALL_ANCHOR = resolve(DSH_MODULES_DIR, '..', 'package.json');

test('DSH app-boot loads dsh-external-agents over @deepseek-ai/dsh-base without conflict', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-bundle-boot-'));
  const home = join(tempRoot, 'dsh-home');
  const workspaceDir = join(tempRoot, 'workspace');
  const profileDir = join(home, 'profiles', 'external-agents-test');
  const prevHome = process.env.DSH_HOME;
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  process.env.DSH_HOME = home;

  try {
    initProfile(profileDir, ['@deepseek-ai/dsh-base']);
    linkSuiteIntoProfile(profileDir, { enableBundle: true });

    const baseYml = join(profileDir, 'cordis.yml');
    writeFileSync(baseYml, '[]\n');
    const profile = {
      name: 'external-agents-test',
      dir: profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      installAnchor: DSH_INSTALL_ANCHOR,
      cwd: workspaceDir,
      home,
      startedBundles: ['@deepseek-ai/dsh-base', 'dsh-external-agents'],
      managedBundles: [],
      telemetryDisabledEnv: '1',
      overlays: [
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'hmr', disabled: true },
        { id: 'external-agent-providers', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspaceDir } },
      ],
    };

    const loaded = loadProfileDirectory('external-agents-bundle-test', profileDir, DSH_INSTALL_ANCHOR);
    const resolution = await createRuntimeResolution({
      installAnchor: DSH_INSTALL_ANCHOR,
      profile: loaded,
      home,
    });

    const ctx = await boot(
      'external-agents-bundle-test',
      baseYml,
      readProfilePatches('external-agents-bundle-test', profile),
      async (ctx) => {
        ctx.provide('profileContext', profile);
        await ctx.plugin(PluginPackages, { resolution }).await();
      },
    );

    try {
      assert.ok(ctx.get('codingCliProviders'), 'codingCliProviders service should be mounted');
      assert.ok(ctx.get('codingOrchestratorBridge'), 'codingOrchestratorBridge service should be mounted');
      assert.ok(ctx.get('agentLoop'), 'hybrid agentLoop service should be mounted');
      assert.equal(ctx.get('turnRollback'), undefined, 'turnRollback should not be mounted unless installed separately');

      const providerIds = ctx.llm.listProviders().map((p) => p.id);
      assert.ok(providerIds.includes('local-codex'));
      assert.ok(providerIds.includes('local-claude'));
      assert.ok(providerIds.includes('local-antigravity'));

      const runs = [];
      ctx.codingCliProviders.setTurnRunner(async (run) => {
        runs.push({ engine: run.engine, text: run.text, hasBridge: Boolean(run.bridge) });
        if (run.engine === 'codex') {
          run.output('assistant', 'Parent Codex delegating to child...');
        } else {
          run.output('assistant', `Child ${run.engine} completed: ${run.text}`);
        }
      });

      const parentHandle = await ctx.agents.create({
        sessionId: SessionId('bundle-parent-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-codex', model: 'default' },
      });

      const delegated = await ctx.codingOrchestratorBridge.dispatchTool(
        parentHandle.agent,
        ctx.subagents,
        'delegate_task',
        {
          title: 'Subtask via Claude',
          task: 'Analyze module layout',
          provider: 'local-claude',
          model: 'sonnet',
          mode: 'wait',
          timeoutMs: 10000,
        },
        { cwd: workspaceDir },
      );
      assert.equal(delegated.status, 'completed');
      assert.ok(delegated.sessionId);
      assert.ok(runs.some((r) => r.engine === 'claude' && r.text.includes('Analyze module layout')));

      parentHandle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'Hello from booted bundle' }], source: { kind: 'user' } }),
      );
      await parentHandle.agent.whenIdle();
      assert.ok(runs.some((r) => r.engine === 'codex' && r.hasBridge === true));

      await parentHandle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
