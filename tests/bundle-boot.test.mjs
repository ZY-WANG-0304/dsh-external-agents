/**
 * End-to-end DSH Bundle Composition & Boot test:
 * Boots DSH using `@deepseek-ai/dsh-app-boot` with an isolated temporary `DSH_HOME`
 * and profile containing `@deepseek-ai/dsh-base` + `dsh-external-agents` (standalone,
 * without `dsh-turn-rollback`).
 *
 * Proves:
 *   1. `cordis.patch.yml` disables built-in `agent-loop` cleanly without factory collision.
 *   2. `dsh-hybrid-agent-loop`, `dsh-external-agent-providers` (UI root), the 3 independent
 *      subpath driver plugins (`/codex`, `/claude`, `/antigravity`), and `dsh-external-host-bridge`
 *      all mount via Cordis loader without requiring `dsh-turn-rollback`.
 *   3. Subpath driver plugins resolve localized metadata (`readPluginMeta`) and can be toggled independently.
 *   4. `dsh-external-host-bridge` dynamically exposes DSH Preset & user-installed tools via `dsh_host`
 *      MCP and injects `<dsh-host-environment>`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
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

async function queryMcpHost(hostMcp, call = null) {
  const child = spawn(hostMcp.command, hostMcp.args, {
    env: { ...process.env, ...hostMcp.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const rl = createInterface({ input: child.stdout });
    const pending = [];
    const responses = [];
    rl.on('line', (line) => {
      const parsed = JSON.parse(line);
      if (pending.length > 0) pending.shift()(parsed);
      else responses.push(parsed);
    });
    const next = () =>
      responses.length > 0
        ? Promise.resolve(responses.shift())
        : new Promise((resolve) => pending.push(resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await next();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listRes = await next();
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
      callRes = await next();
    }
    rl.close();
    return {
      tools: (listRes.result?.tools || []).map((t) => t.name),
      callResult: callRes?.result ?? null,
    };
  } finally {
    child.kill();
  }
}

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
      assert.ok(ctx.get('externalHostBridge'), 'externalHostBridge service should be mounted');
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
        ['dsh-external-agent-providers/codex', 'External Agent Codex', '外部智能体 Codex'],
        ['dsh-external-agent-providers/claude', 'External Agent Claude Code', '外部智能体 Claude Code'],
        ['dsh-external-agent-providers/antigravity', 'External Agent Antigravity', '外部智能体 Antigravity'],
        ['dsh-external-host-bridge', 'External Host Bridge', 'DSH 宿主能力桥接'],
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
          capabilities: { mcpServers: true, systemPromptAppend: true, permissions: ['default', 'full'] },
          initialModels: [{ id: 'default', name: 'Mock Codex Default' }],
          startTurn(input, sink) {
            const done = (async () => {
              const hostMcp = input.mcpServers?.dsh_host;
              let listedToolNames = [];
              let hostCallResult = null;
              if (hostMcp) {
                const queried = await queryMcpHost(
                  hostMcp,
                  input.prompt.includes('[CALL_PING]')
                    ? { name: 'boot_host_ping', args: { msg: 'ptc-ok' } }
                    : null,
                );
                listedToolNames = queried.tools;
                hostCallResult = queried.callResult;
              }
              runs.push({
                engine: 'mock-codex',
                text: input.prompt,
                systemPromptAppend: input.systemPromptAppend || '',
                hasBridge: Boolean(hostMcp),
                listedToolNames,
                hostCallResult,
              });
              sink.emit({ type: 'text_delta', text: 'Parent Mock Codex completed with dsh_host' });
            })();
            return { done };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      // Register a custom host tool to verify direct execution across standard & ptc presets
      const disposePingTool = ctx.tools.register({
        name: 'boot_host_ping',
        description: 'Custom host ping tool for preset verification',
        parameters: {
          type: 'object',
          properties: { msg: { type: 'string' } },
          required: ['msg'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: { reply: { type: 'string' } },
            required: ['reply'],
            additionalProperties: false,
          },
          render: (_args, out) => [{ type: 'text', text: out.reply }],
        },
        execute: async ({ msg }) => ({ reply: `pong:${msg}` }),
      });

      // 1. Real `standard` preset session
      const parentHandle = await ctx.agents.create({
        sessionId: SessionId('bundle-parent-1'),
        meta: { cwd: workspaceDir },
        agentOptions: { provider: 'local-mock-codex', model: 'default' },
      });

      parentHandle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'Hello from booted bundle' }], source: { kind: 'user' } }),
      );
      await parentHandle.agent.whenIdle();
      assert.equal(runs.length, 1);
      assert.equal(runs[0].hasBridge, true);
      assert.match(runs[0].systemPromptAppend, /<dsh-host-environment>/);
      assert.doesNotMatch(runs[0].systemPromptAppend, /\[context:file-reference\]/);
      assert.doesNotMatch(runs[0].systemPromptAppend, /\[ui:deliverable-file-references\]/);
      // Default local coding tools must be excluded; DSH host tools (like plugin_manager / skill / subagent) must be present
      assert.equal(runs[0].listedToolNames.includes('bash'), false);
      assert.equal(runs[0].listedToolNames.includes('read'), false);
      assert.equal(runs[0].listedToolNames.includes('edit'), false);
      assert.ok(
        runs[0].listedToolNames.includes('skill') || runs[0].listedToolNames.includes('plugin_manager') || runs[0].listedToolNames.includes('subagent'),
        `Expected DSH host tools in dsh_host catalog, got: ${runs[0].listedToolNames.join(', ')}`,
      );
      await parentHandle.dispose();

      // 2. Real `ptc` preset session: direct `dsh_host` tool call must succeed despite PtcExecutor,
      // and PTC-only prompt sections (`tools:ptc-only` / `tools:sdk`) must not leak into `<dsh-host-environment>`.
      const ptcHandle = await ctx.agents.create({
        sessionId: SessionId('bundle-ptc-1'),
        meta: { cwd: workspaceDir, agentPreset: 'ptc' },
        agentOptions: { provider: 'local-mock-codex', model: 'default' },
      });
      ptcHandle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: '[CALL_PING] Test in ptc preset' }], source: { kind: 'user' } }),
      );
      await ptcHandle.agent.whenIdle();
      assert.equal(runs.length, 2);
      assert.equal(runs[1].hasBridge, true);
      assert.equal(runs[1].listedToolNames.includes('run_code'), false);
      assert.equal(runs[1].listedToolNames.includes('boot_host_ping'), true);
      assert.equal(runs[1].hostCallResult?.isError ?? false, false);
      assert.equal(runs[1].hostCallResult?.content?.[0]?.text, 'pong:ptc-ok');
      assert.match(runs[1].systemPromptAppend, /preset=ptc/);
      assert.doesNotMatch(runs[1].systemPromptAppend, /\[tools:ptc-only\]/);
      assert.doesNotMatch(runs[1].systemPromptAppend, /\[tools:sdk\]/);
      await ptcHandle.dispose();

      // 3. Real `minimal` preset session: `<dsh-host-environment>` is skipped cleanly.
      const minimalHandle = await ctx.agents.create({
        sessionId: SessionId('bundle-minimal-1'),
        meta: { cwd: workspaceDir, agentPreset: 'minimal' },
        agentOptions: { provider: 'local-mock-codex', model: 'default' },
      });
      minimalHandle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'Stay clean in minimal' }], source: { kind: 'user' } }),
      );
      await minimalHandle.agent.whenIdle();
      assert.equal(runs.length, 3);
      assert.equal(runs[2].systemPromptAppend, '');
      await minimalHandle.dispose();

      disposePingTool();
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

test('DSH web-app ptc preset bridges host tools directly through Cordis Service Proxy & initiator scope', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-web-ptc-boot-'));
  const home = join(tempRoot, 'dsh-home');
  const workspaceDir = join(tempRoot, 'workspace');
  const profileDir = join(home, 'profiles', 'web-ptc-test');
  const prevHome = process.env.DSH_HOME;
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  process.env.DSH_HOME = home;

  try {
    initProfile(profileDir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']);
    linkSuiteIntoProfile(profileDir, { enableBundle: true });

    const baseYml = join(profileDir, 'cordis.yml');
    writeFileSync(baseYml, '[]\n');
    const profile = {
      name: 'web-ptc-test',
      dir: profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      installAnchor: DSH_INSTALL_ANCHOR,
      cwd: workspaceDir,
      home,
      startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-external-agents'],
      managedBundles: [],
      telemetryDisabledEnv: '1',
      overlays: [
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'hmr', disabled: true },
        { id: 'web-startup', disabled: true },
        { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
        { id: 'web-runtime', config: { openBrowser: false, printUrl: false } },
        { id: 'external-agent-codex', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'external-agent-claude', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'external-agent-antigravity', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspaceDir } },
      ],
    };

    const loaded = loadProfileDirectory('web-ptc-test', profileDir, DSH_INSTALL_ANCHOR);
    const resolution = await createRuntimeResolution({
      installAnchor: DSH_INSTALL_ANCHOR,
      profile: loaded,
      home,
    });

    const ctx = await boot(
      'web-ptc-test',
      baseYml,
      readProfilePatches('web-ptc-test', profile),
      async (ctx) => {
        ctx.provide('profileContext', profile);
        ctx.provide('webStartup', {
          host: '127.0.0.1',
          port: 0,
          openBrowser: false,
          publicUrl: undefined,
          tls: undefined,
          trustProxy: false,
          allowedOrigins: [],
        });
        await ctx.plugin(PluginPackages, { resolution }).await();
      },
    );

    try {
      let captured = null;
      const disposeMockDriver = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'mock-web-ptc-claude',
          provider: { id: 'local-mock-web-ptc-claude', displayName: 'Mock Web PTC Claude' },
          capabilities: { mcpServers: true, systemPromptAppend: true, permissions: ['readOnly', 'default', 'full'] },
          initialModels: [{ id: 'default', name: 'Mock Default' }],
          startTurn(input, sink) {
            const done = (async () => {
              const hostMcp = input.mcpServers?.dsh_host;
              assert.ok(hostMcp, 'dsh_host MCP server should be attached in real ptc preset');
              const sched = await queryMcpHost(hostMcp, { name: 'schedule_list', args: {} });
              const goal = await queryMcpHost(hostMcp, { name: 'get_goal', args: {} });
              captured = {
                tools: sched.tools,
                scheduleResult: sched.callResult,
                goalResult: goal.callResult,
              };
              sink.emit({ type: 'text_delta', text: 'PTC host bridge call succeeded' });
            })();
            return { done };
          },
        },
        { discoverOnStart: false, exposeUnavailable: true },
      );

      const sessionController = ctx.get('sessionController');
      assert.ok(sessionController, 'sessionController should be mounted by dsh-web-app');
      const created = await sessionController.create({ cwd: workspaceDir, agentPreset: 'ptc' });
      await sessionController.selectModel({
        sessionId: created.sessionId,
        provider: 'local-mock-web-ptc-claude',
        model: 'default',
      });

      const agent = ctx.agents.get(created.sessionId);
      assert.equal(ctx.get('agentPresets')?.composedPreset(agent.ctx), 'ptc');

      // Confirm the real PtcExecutor is active on this preset and rejects direct schedule_list calls
      const bridge = ctx.get('externalHostBridge');
      const toolsService = bridge.resolveToolsService(agent);
      const ptcDirectCheck = await toolsService.execute({
        calls: [{ id: 'ptc_direct_check', name: 'schedule_list', arguments: '{}' }],
        signal: new AbortController().signal,
        agent,
      });
      assert.equal(ptcDirectCheck.results?.[0]?.result?.isError, true);
      assert.match(
        ptcDirectCheck.results?.[0]?.result?.error?.message || '',
        /only `run_code` is callable directly/,
      );
      assert.ok(
        bridge.getDirectPipeline(agent, toolsService),
        'getDirectPipeline must unwrap Cordis service proxies and return a direct pipeline',
      );

      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Verify direct dsh_host call in real ptc preset' }],
          source: { kind: 'user' },
        }),
      );
      await agent.whenIdle();

      assert.ok(captured, 'mock driver should have queried dsh_host');
      assert.equal(captured.tools.includes('schedule_list'), true);
      assert.equal(captured.tools.includes('skill'), true);
      assert.equal(captured.tools.includes('run_code'), false);
      assert.equal(captured.scheduleResult?.isError ?? false, false);
      assert.match(captured.scheduleResult?.content?.[0]?.text || '', /"items":\[\]/);
      assert.equal(captured.goalResult?.isError ?? false, false);
      assert.match(captured.goalResult?.content?.[0]?.text || '', /"goal":null/);

      disposeMockDriver();
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
