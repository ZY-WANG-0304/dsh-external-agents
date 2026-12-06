/**
 * End-to-end DSH Bundle Composition & Boot test:
 * Boots DSH using `@deepseek-ai/dsh-app-boot` with an isolated temporary `DSH_HOME`
 * and profile containing `@deepseek-ai/dsh-base` + `dsh-external-agents` (standalone,
 * without `dsh-turn-rollback`).
 *
 * Proves:
 *   1. `cordis.patch.yml` disables built-in `agent-loop` cleanly without factory collision.
 *   2. `dsh-hybrid-agent-loop`, `dsh-external-agent-providers` (UI root), the 3 independent
 *      subpath driver plugins (`/codex`, `/claude`, `/antigravity`), and `dsh-external-subagent-bridge`
 *      all mount via Cordis loader without requiring `dsh-turn-rollback`.
 *   3. Subpath driver plugins resolve localized metadata (`readPluginMeta`) and can be toggled independently.
 *   4. Native `ctx.subagents` + `dsh-external-subagent-bridge` (via `ctx.agents.get(sessionId)`) delegate a real child subagent.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  boot,
  createRuntimeResolution,
  initProfile,
  loadProfileDirectory,
  PluginPackages,
  readPluginMeta,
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
        { id: 'external-agent-codex', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'external-agent-claude', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'external-agent-antigravity', config: { discoverOnStart: false, exposeUnavailable: true } },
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
      assert.ok(ctx.get('externalAgents'), 'externalAgents service should be mounted');
      assert.ok(ctx.get('codingOrchestratorBridge'), 'codingOrchestratorBridge service should be mounted');
      assert.ok(ctx.get('agentLoop'), 'hybrid agentLoop service should be mounted');
      assert.equal(ctx.get('turnRollback'), undefined, 'turnRollback should not be mounted unless installed separately');
      assert.equal(ctx.get('codingCliProviders'), undefined, 'legacy codingCliProviders service should no longer exist');

      const providerIds = ctx.llm.listProviders().map((p) => p.id);
      assert.ok(providerIds.includes('local-codex'));
      assert.ok(providerIds.includes('local-claude'));
      assert.ok(providerIds.includes('local-antigravity'));

      const parentURL = pathToFileURL(join(profileDir, 'package.json')).href;
      for (const [specifier, expectedEn, expectedZh] of [
        ['dsh-external-agent-providers', 'External Agent Engine Switcher UI', '外部编码引擎切换 UI'],
        ['dsh-external-agent-providers/codex', 'Codex', 'Codex'],
        ['dsh-external-agent-providers/claude', 'Claude Code', 'Claude Code'],
        ['dsh-external-agent-providers/antigravity', 'Antigravity', 'Antigravity'],
      ]) {
        const meta = readPluginMeta(specifier, parentURL);
        assert.ok(meta && !meta.error, `readPluginMeta(${specifier}) should succeed: ${meta?.error}`);
        assert.equal(meta.title?.en, expectedEn, `${specifier} en title`);
        assert.equal(meta.title?.zh, expectedZh, `${specifier} zh title`);
        assert.ok(meta.description?.en && meta.description?.zh, `${specifier} should have en/zh descriptions`);
      }

      const runs = [];
      const disposeMockParent = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'mock-codex',
          provider: { id: 'local-mock-codex', displayName: 'Mock Codex' },
          capabilities: { mcpServers: true, permissions: ['default', 'full'] },
          initialModels: [{ id: 'default', name: 'Mock Codex Default' }],
          startTurn(input, sink) {
            runs.push({
              engine: 'mock-codex',
              text: input.prompt,
              hasBridge: Boolean(input.mcpServers?.dsh_orchestrator),
            });
            sink.emit({ type: 'text_delta', text: 'Parent Mock Codex delegating to child...' });
            return { done: Promise.resolve() };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );
      const disposeMockChild = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'mock-claude',
          provider: { id: 'local-mock-claude', displayName: 'Mock Claude' },
          capabilities: { mcpServers: true, permissions: ['default', 'full'] },
          initialModels: [{ id: 'sonnet', name: 'Mock Claude Sonnet' }],
          startTurn(input, sink) {
            runs.push({
              engine: 'mock-claude',
              text: input.prompt,
              hasBridge: Boolean(input.mcpServers?.dsh_orchestrator),
            });
            sink.emit({ type: 'text_delta', text: `Child mock-claude completed: ${input.prompt}` });
            return { done: Promise.resolve() };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      const parentHandle = await ctx.agents.create({
        sessionId: SessionId('bundle-parent-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-mock-codex', model: 'default' },
      });

      const delegated = await ctx.codingOrchestratorBridge.dispatchTool(
        parentHandle.agent,
        ctx.subagents,
        'delegate_task',
        {
          title: 'Subtask via Claude',
          task: 'Analyze module layout',
          provider: 'local-mock-claude',
          model: 'sonnet',
          mode: 'wait',
          timeoutMs: 10000,
        },
        { cwd: workspaceDir },
      );
      assert.equal(delegated.status, 'completed');
      assert.ok(delegated.sessionId);
      assert.ok(runs.some((r) => r.engine === 'mock-claude' && r.text.includes('Analyze module layout')));

      parentHandle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'Hello from booted bundle' }], source: { kind: 'user' } }),
      );
      await parentHandle.agent.whenIdle();
      assert.ok(runs.some((r) => r.engine === 'mock-codex' && r.hasBridge === true));

      await parentHandle.dispose();
      disposeMockChild();
      disposeMockParent();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
