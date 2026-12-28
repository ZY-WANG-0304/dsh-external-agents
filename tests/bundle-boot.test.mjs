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
import { execFileSync, spawn } from 'node:child_process';
import { realpathSync, readdirSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createRequire, registerHooks } from 'node:module';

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

// Node's standalone loader resolves bare entry names from its install directory.
// Restrict the test hook to this suite and resolve through the temporary profile links.
function resolveLinkedSuite(profileDir) {
  const profileRequire = createRequire(join(profileDir, 'package.json'));
  return registerHooks({
    resolve(name, context, next) {
      if (!Array.from(context.conditions).includes('require') && /^dsh-(external-|hybrid-agent-loop)/.test(name)) {
        return { shortCircuit: true, url: pathToFileURL(profileRequire.resolve(name)).href };
      }
      return next(name, context);
    },
  });
}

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

test('live enable preserves the native loop and mounts only the restart notice', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-live-enable-'));
  const dir = join(home, 'profiles', 'live');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const linked = resolveLinkedSuite(dir);
  try {
    mkdirSync(dir, { recursive: true });
    initProfile(dir, ['@deepseek-ai/dsh-base']);
    linkSuiteIntoProfile(dir);
    const root = join(dir, 'cordis.yml');
    writeFileSync(root, '[]\n');
    const loaded = loadProfileDirectory('dsh', dir, DSH_INSTALL_ANCHOR);
    const profile = {
      name: 'live', dir, home, cwd: home, installAnchor: DSH_INSTALL_ANCHOR,
      patchPath: join(dir, 'cordis.patch.yml'), telemetryDisabledEnv: '1', overlays: [],
      overlayPaths: [], managedBundles: [],
      startedBundles: loaded.layers.map(layer => layer.packageName),
    };
    const resolution = await createRuntimeResolution({ installAnchor: DSH_INSTALL_ANCHOR, profile: loaded, home });
    const ready = new Set();
    const ctx = await boot('dsh', root, readProfilePatches('dsh', profile), async host => {
      host.provide('profileContext', profile);
      host.provide('cmdlineArgs', new Map());
      host.provide('appReady', { onReady(fn) { ready.add(fn); return () => ready.delete(fn); } });
      await host.plugin(PluginPackages, { resolution }).await();
    });
    try {
      for (const fn of ready) fn();
      assert.ok(ctx.get('hmr'));
      const row = id => [...ctx.loader.entries()].find(entry => entry.options.id === id);
      const nativeId = row('agent-loop').fiber.uid;
      const result = await ctx.pluginManager.setBundleEnabled('dsh-external-agents', true);
      assert.equal(result.application, 'applied');
      const checkPending = () => {
        assert.equal(row('agent-loop').fiber.uid, nativeId);
        assert.ok(row('external-restart-notice').fiber);
        assert.ok(row('hybrid-agent-loop').disabled);
        assert.equal(ctx.get('externalAgents'), undefined);
        assert.equal(ctx.get('externalHostBridge'), undefined);
      };
      checkPending();
      await ctx.hmr.runExclusive(() => ctx.hmr.reconcileProfile());
      checkPending();
      const manual = await ctx.pluginManager.setPluginEnabled(row('hybrid-agent-loop').id, true);
      assert.equal(manual.application, 'applied');
      assert.equal(row('agent-loop').fiber.uid, nativeId);
      assert.equal(ctx.get('externalAgents'), undefined);
      assert.ok(row('external-restart-notice').fiber);
      await ctx.pluginManager.setBundleEnabled('dsh-external-agents', false);
      assert.equal(row('external-restart-notice'), undefined);
      assert.equal(row('agent-loop').fiber.uid, nativeId);
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    linked.deregister();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

// Exercise npm's default peer resolution. Host packages must resolve from DSH.
function installPackedSuite(profileDir, packed) {
  const archives = readdirSync(packed).filter(name => name.endsWith('.tgz'));
  assert.equal(archives.length, 6);
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--legacy-peer-deps=false',
    '--no-audit', '--no-fund', ...archives.map(name => join(packed, name))], { cwd: profileDir });
  assert.equal(existsSync(join(profileDir, 'node_modules', '@deepseek-ai', 'cordis')), false);
}

test('DSH app-boot loads dsh-external-agents over @deepseek-ai/dsh-base without conflict', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-bundle-boot-'));
  const home = join(tempRoot, 'dsh-home');
  const workspaceDir = join(tempRoot, 'workspace');
  const profileDir = join(home, 'profiles', 'external-agents-test');
  const prevHome = process.env.DSH_HOME;
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  process.env.DSH_HOME = home;
  const packed = process.env.DSH_PACKED_SUITE;
  const linked = packed ? null : resolveLinkedSuite(profileDir);

  try {
    const bundles = ['@deepseek-ai/dsh-base', 'dsh-external-agents'];
    if (packed) bundles.push('dsh-test-text-driver');
    initProfile(profileDir, packed ? bundles : ['@deepseek-ai/dsh-base']);
    if (packed) {
      installPackedSuite(profileDir, packed);
    } else {
      linkSuiteIntoProfile(profileDir, { enableBundle: true });
    }

    const baseYml = join(profileDir, 'cordis.yml');
    writeFileSync(baseYml, '[]\n');
    const profile = {
      name: 'external-agents-test',
      dir: profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      installAnchor: DSH_INSTALL_ANCHOR,
      cwd: workspaceDir,
      home,
      startedBundles: bundles,
      managedBundles: [],
      telemetryDisabledEnv: '1',
      overlayPaths: [join(profileDir, 'test-overlays.json')],
      overlays: [
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'hmr', disabled: true },
        { id: 'external-agent-codex', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'external-agent-claude', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'external-agent-antigravity', config: { discoverOnStart: false, exposeUnavailable: true } },
        { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspaceDir } },
      ],
    };

    writeFileSync(profile.overlayPaths[0], JSON.stringify(profile.overlays));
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
      const notice = [...ctx.loader.entries()].find(entry => entry.options.id === 'external-restart-notice');
      assert.ok(notice.disabled);
      assert.equal(notice.fiber, undefined);
      assert.ok(ctx.get('externalAgents'), 'externalAgents service should be mounted');
      assert.ok(ctx.get('externalHostBridge'), 'externalHostBridge service should be mounted');
      assert.ok(ctx.get('agentLoop'), 'hybrid agentLoop service should be mounted');
      assert.equal(ctx.get('turnRollback'), undefined, 'turnRollback should not be mounted unless installed separately');
      assert.equal(ctx.get('codingCliProviders'), undefined, 'legacy codingCliProviders service should no longer exist');

      const providerIds = ctx.llm.listProviders().map((p) => p.id);
      assert.ok(providerIds.includes('local-codex'));
      assert.ok(providerIds.includes('local-claude'));
      assert.ok(providerIds.includes('local-antigravity'));

      if (packed) {
        const provider = 'independent-text';
        const entry = [...ctx.loader.entries()].find(item => item.options.id === 'test-text-driver');
        assert.ok(entry?.fiber);
        assert.ok(providerIds.includes(provider));
        const driver = ctx.externalAgents.getDriverByProvider(provider);
        assert.equal(driver.id, 'text-only');
        const handle = await ctx.agents.create({
          sessionId: SessionId('independent-text-session'), meta: { cwd: workspaceDir },
          agentOptions: { provider, model: 'default' },
        });
        const marker = 'INDEPENDENT_TEXT_5E_8741';
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: marker }], source: { kind: 'user' } }));
        await handle.agent.whenIdle();
        assert.equal(handle.agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed');
        const replies = handle.agent.session.deriveMessages().filter(message => message.role === 'assistant');
        assert.equal(replies.length, 1);
        assert.ok(replies[0].content[0].text.startsWith('Received: '));
        assert.equal(replies[0].content[0].text.split(marker).length, 2);
        await handle.dispose();
        await entry.fiber.dispose();
        assert.equal(ctx.externalAgents.getDriverByProvider(provider), undefined);
        assert.ok(!ctx.llm.listProviders().some(item => item.id === provider));
      }

      for (const [position, expected] of [
        ['before', ['local-claude', 'local-codex', 'local-antigravity']],
        ['after', ['local-codex', 'local-claude', 'local-antigravity']],
      ]) {
        ctx.externalAgents.moveDriver('claude', 'codex', position);
        assert.deepEqual(ctx.externalAgents.listDrivers().map(driver => driver.providerId), expected);
        assert.deepEqual(ctx.llm.listProviders().slice(-3).map(provider => provider.id), expected);
      }

      const parentURL = pathToFileURL(join(profileDir, 'package.json')).href;
      for (const [specifier, expectedEn, expectedZh] of [
        ['dsh-external-agent-providers', 'External Agent Engine Switcher UI', '外部编码引擎切换 UI'],
        ['dsh-external-agent-providers/codex', 'External Agent Codex', '外部智能体 Codex'],
        ['dsh-external-agent-providers/claude', 'External Agent Claude Code', '外部智能体 Claude Code'],
        ['dsh-external-agent-providers/antigravity', 'External Agent Antigravity', '外部智能体 Antigravity'],
        ['dsh-external-host-bridge', 'External Host Bridge', 'DSH 宿主能力桥接'],
        ['dsh-external-session-import', 'Import External Sessions', '外部会话导入'],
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

      const catalog = await ctx.externalHostBridge.inspectCatalog('standard');
      assert.ok(catalog.tools.some(tool => tool.name === 'boot_host_ping'));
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

      // 2. Real `ptc` preset session: verify the preset metadata and MCP ping here,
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
      if (packed) writeFileSync(join(packed, 'boot-ok'), 'ok');
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    linked?.deregister();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('ExternalAgentsService persists provider config overrides and hot-toggles LLM routes', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-ext-config-test-'));
  const configPath = join(tempRoot, 'external-agents.json');
  const prevConfigPath = process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = configPath;
  process.env.DSH_HOME = join(tempRoot, 'dsh-home');
  mkdirSync(process.env.DSH_HOME, { recursive: true });

  try {
    const { Context } = await import('@deepseek-ai/cordis');
    const { default: Llm } = await import('@deepseek-ai/dsh-llm');
    const { ExternalAgentsService } = await import('../packages/dsh-hybrid-agent-loop/src/registry.mjs');

    let currentBinary = '/usr/local/bin/mock-cli';
    let discoverCount = 0;
    const makeMockDriver = () => ({
      contractVersion: 1,
      id: 'mock-cli',
      provider: { id: 'local-mock-cli', displayName: 'Mock CLI' },
      ui: { shortLabel: 'Mock', order: 50 },
      capabilities: { resume: true, steer: false, mcpServers: true, permissions: ['default', 'full'] },
      initialModels: [{ id: 'mock-1', name: 'Mock 1' }],
      isAvailable: () => Boolean(currentBinary),
      getBinaryPath: () => currentBinary || null,
      setBinaryPath: (next) => {
        if (next === '/nonexistent/mock-cli') currentBinary = '';
        else currentBinary = next || '/usr/local/bin/mock-cli';
      },
      discoverModels: ({ onUpdate, onDone }) => {
        discoverCount += 1;
        onUpdate([{ id: `mock-${discoverCount}`, name: `Mock ${discoverCount}` }]);
        onDone();
        return () => {};
      },
      startTurn: () => {
        throw new Error('not used');
      },
    });

    const ctx1 = new Context();
    await ctx1.plugin(Llm).await();
    await ctx1.plugin(ExternalAgentsService).await();
    const ext1 = ctx1.get('externalAgents');
    const llm1 = ctx1.get('llm');
    ext1.registerDriver(makeMockDriver(), { discoverOnStart: false, exposeUnavailable: false });

    assert.equal(llm1.listProviders().some((p) => p.id === 'local-mock-cli'), true);

    const anotherDriver = { contractVersion: 1, id: 'other', provider: { id: 'local-other', displayName: 'Other' }, startTurn() {} };
    ext1.registerDriver(anotherDriver, { discoverOnStart: false });
    ext1.moveDriver('other', 'mock-cli', 'before');

    // Disable provider -> route removed immediately and persisted to disk
    const disabled = ext1.updateDriverConfig('mock-cli', { enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal(ext1.getDriverByProvider('local-mock-cli'), undefined);
    assert.equal(llm1.listProviders().some((p) => p.id === 'local-mock-cli'), false);
    assert.equal(existsSync(configPath), true);

    // Re-enable and set custom binaryPath -> route restored and discovery re-runs
    const updated = ext1.updateDriverConfig('mock-cli', {
      enabled: true,
      binaryPath: '/opt/custom/mock-cli',
      exposeUnavailable: true,
    });
    assert.equal(updated.enabled, true);
    assert.equal(ext1.getDriverByProvider('local-mock-cli').id, 'mock-cli');
    assert.equal(updated.configuredBinaryPath, '/opt/custom/mock-cli');
    assert.equal(updated.binaryPath, '/opt/custom/mock-cli');
    assert.equal(updated.exposeUnavailable, true);
    assert.equal(updated.hasOverride, true);
    assert.equal(llm1.listProviders().some((p) => p.id === 'local-mock-cli'), true);
    assert.equal(discoverCount, 1);

    // Switching to an unavailable binary clears stale discovered models back to initialModels
    const broken = ext1.updateDriverConfig('mock-cli', { binaryPath: '/nonexistent/mock-cli' });
    assert.equal(broken.models.includes('mock-1'), true);
    assert.equal(broken.available, false);

    // Explicit reset clears overrides cleanly
    const resetResult = ext1.updateDriverConfig('mock-cli', { reset: true });
    assert.equal(resetResult.hasOverride, false);
    assert.equal(resetResult.exposeUnavailable, false);
    assert.equal(resetResult.configuredBinaryPath, '');

    // Re-apply custom override to verify persistence reload on next instance
    ext1.updateDriverConfig('mock-cli', {
      binaryPath: '/opt/custom/mock-cli',
      exposeUnavailable: true,
    });

    // Update display settings and verify subsequent driver/order mutations do not clobber them
    assert.deepEqual(ext1.getDisplaySettings(), {
      replyBadgePlacement: 'turn-tail-top',
      showNativeReplyBadge: true,
      useEngineRunningIcon: true,
    });
    const updatedDisplay = ext1.updateDisplaySettings({
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });
    assert.deepEqual(updatedDisplay, {
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });
    ext1.updateDriverConfig('mock-cli', { exposeUnavailable: true });
    ext1.moveDriver('mock-cli', 'other', 'before');
    ext1.moveDriver('other', 'mock-cli', 'before');
    assert.deepEqual(ext1.getDisplaySettings(), {
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });

    await ctx1.fiber.dispose();

    // Second service instance reloads persisted overrides on boot
    currentBinary = '/usr/local/bin/mock-cli';
    const ctx2 = new Context();
    await ctx2.plugin(Llm).await();
    await ctx2.plugin(ExternalAgentsService).await();
    const ext2 = ctx2.get('externalAgents');
    ext2.registerDriver(makeMockDriver(), { discoverOnStart: false, exposeUnavailable: false });
    ext2.registerDriver(anotherDriver, { discoverOnStart: false });
    assert.deepEqual(ext2.listDrivers().map(driver => driver.id), ['other', 'mock-cli']);
    const reloaded = ext2.listDrivers().find((d) => d.id === 'mock-cli');
    assert.equal(reloaded.configuredBinaryPath, '/opt/custom/mock-cli');
    assert.equal(reloaded.binaryPath, '/opt/custom/mock-cli');
    assert.equal(reloaded.exposeUnavailable, true);
    assert.deepEqual(ext2.getDisplaySettings(), {
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });
    await ctx2.fiber.dispose();
  } finally {
    if (prevConfigPath === undefined) delete process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
    else process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = prevConfigPath;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('moving cards in a second profile preserves shared provider settings and the first profile order', async () => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { default: Llm } = await import('@deepseek-ai/dsh-llm');
  const { ExternalAgentsService } = await import('../packages/dsh-hybrid-agent-loop/src/registry.mjs');
  const home = mkdtempSync(join(tmpdir(), 'dsh-order-profiles-'));
  const contexts = [];
  const profile = async (name) => {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.provide('profileContext', { dir: join(home, 'profiles', name), home });
    await ctx.plugin(Llm).await();
    await ctx.plugin(ExternalAgentsService).await();
    const service = ctx.get('externalAgents');
    for (const id of ['codex', 'claude']) {
      service.registerDriver({
        contractVersion: 1, id, provider: { id, displayName: id }, startTurn() {},
      }, { discoverOnStart: false });
    }
    return service;
  };
  try {
    const first = await profile('first');
    const second = await profile('second');
    first.updateDriverConfig('codex', { enabled: false });
    second.moveDriver('claude', 'codex', 'before');
    first.updateDriverConfig('claude', { exposeUnavailable: true });
    const restoredFirst = (await profile('first')).listDrivers();
    const restoredSecond = (await profile('second')).listDrivers();
    assert.deepEqual(restoredFirst.map(driver => driver.id), ['codex', 'claude']);
    assert.deepEqual(restoredSecond.map(driver => driver.id), ['claude', 'codex']);
    assert.equal(restoredSecond.find(driver => driver.id === 'codex').enabled, false);
  } finally {
    for (const ctx of contexts) await ctx.fiber.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('DSH web-app bridges PTC tools and imports provider history through the bundle', async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-web-ptc-boot-'));
  const home = join(tempRoot, 'dsh-home');
  const workspaceDir = join(tempRoot, 'workspace');
  const profileDir = join(home, 'profiles', 'web-ptc-test');
  const prevHome = process.env.DSH_HOME;
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  process.env.DSH_HOME = home;
  const packed = process.env.DSH_PACKED_SUITE;
  const linked = packed ? null : resolveLinkedSuite(profileDir);

  try {
    const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-forge-bundle'];
    if (packed) bundles.push('dsh-external-agents');
    initProfile(profileDir, bundles);
    if (packed) installPackedSuite(profileDir, packed);
    else linkSuiteIntoProfile(profileDir, { enableBundle: true });

    const baseYml = join(profileDir, 'cordis.yml');
    writeFileSync(baseYml, '[]\n');
    const profile = {
      name: 'web-ptc-test',
      dir: profileDir,
      patchPath: join(profileDir, 'cordis.patch.yml'),
      installAnchor: DSH_INSTALL_ANCHOR,
      cwd: workspaceDir,
      home,
      startedBundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-forge-bundle', 'dsh-external-agents'],
      managedBundles: [],
      telemetryDisabledEnv: '1',
      overlayPaths: [join(profileDir, 'test-overlays.json')],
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

    writeFileSync(profile.overlayPaths[0], JSON.stringify(profile.overlays));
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
      let emittedTurn = 0;
      const disposeMockDriver = ctx.externalAgents.registerDriver(
        {
          contractVersion: 1,
          id: 'mock-web-ptc-claude',
          provider: { id: 'local-mock-web-ptc-claude', displayName: 'Mock Web PTC Claude' },
          capabilities: {
            resume: true,
            mcpServers: true,
            systemPromptAppend: true,
            permissions: ['readOnly', 'default', 'full'],
          },
          initialModels: [{ id: 'default', name: 'Mock Default' }],
          startTurn(input, sink) {
            const done = (async () => {
              emittedTurn += 1;
              const boundId = input.externalSessionId || `mock-ext-thread-${emittedTurn}`;
              sink.emit({ type: 'session_bound', sessionId: boundId });
              const hostMcp = input.mcpServers?.dsh_host;
              assert.ok(hostMcp, 'dsh_host MCP server should be attached in real ptc preset');
              const sched = await queryMcpHost(hostMcp, { name: 'schedule_list', args: {} });
              const ping = emittedTurn === 1
                ? await queryMcpHost(hostMcp, { name: 'boot_host_ping', args: { msg: 'ptc-ok' } })
                : undefined;
              const goal = await queryMcpHost(hostMcp, { name: 'get_goal', args: {} });
              captured = {
                cwd: input.cwd,
                prompt: input.prompt,
                externalSessionId: input.externalSessionId,
                tools: sched.tools,
                pingResult: ping?.callResult,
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
      for (const preset of ['standard', 'ptc']) {
        const catalog = await ctx.externalHostBridge.inspectCatalog(preset);
        assert.ok(catalog.tools.some(tool => tool.name === 'schedule_list'), preset);
        assert.ok(!catalog.tools.some(tool => tool.name === 'run_code' || tool.name === 'bash'));
      }

      agent.ctx.tools.register({
        name: 'boot_host_ping',
        description: 'Exercise a scoped program binding',
        parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async ({ msg }) => 'pong:' + msg,
      });

      // Confirm the real PTC registry is active on this preset and rejects direct schedule_list calls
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
        /tools you can call directly: run_code/,
      );
      assert.equal(bridge.getDirectPipeline, undefined);

      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Verify program-mediated dsh_host call in real ptc preset' }],
          source: { kind: 'user' },
        }),
      );
      await agent.whenIdle();

      assert.ok(captured, 'mock driver should have queried dsh_host');
      assert.match(captured.pingResult?.content?.[0]?.text ?? '', /pong:ptc-ok/);
      assert.equal(captured.tools.includes('schedule_list'), true);
      assert.equal(captured.tools.includes('skill'), true);
      assert.equal(captured.tools.includes('run_code'), false);
      assert.equal(captured.scheduleResult?.isError ?? false, false);
      assert.match(captured.scheduleResult?.content?.[0]?.text || '', /"items":\[\]/);
      assert.equal(captured.goalResult?.isError ?? false, false);
      assert.match(captured.goalResult?.content?.[0]?.text || '', /"goal":null/);

      const localUrl = `http://127.0.0.1:${ctx.webServer.port}/`;
      const entries = [];
      ctx.emit('webserver/entry-url', localUrl, entries);
      const authorized = await fetch(entries.find(entry => entry.open).url, { redirect: 'manual' });
      const cookie = authorized.headers.getSetCookie().map((line) => line.split(';', 1)[0]).join('; ');
      async function importApi(path, query, body) {
        const url = new URL(`/api/dsh-external-agents/session-import/${path}`, localUrl);
        if (query) url.search = new URLSearchParams(query);
        const response = await fetch(url, {
          headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, data: await response.json() };
      }

      const emptyDir = join(workspaceDir, 'empty-project');
      mkdirSync(emptyDir);
      const summary = { id: 'source-thread', cwd: workspaceDir, title: 'Imported planning session' };
      const emptySession = { ...summary, id: 'empty-session', title: 'Empty session' };
      const answer = 'The release format is CSV.';
      const largeOutputs = Array.from({ length: 9 }, (_, i) => i + '史'.repeat(350000) + '-end');
      const reads = [];
      const disposeImporter = ctx.externalAgents.registerSessionImporter({
        contractVersion: 1,
        providerId: 'local-fixture',
        sourceId: 'fixture-installation',
        displayName: 'Fixture source',
        async listProjects() {
          return [{ id: 'planning', title: 'Planning', path: workspaceDir }, { id: 'empty', title: 'Empty', path: emptyDir }];
        },
        async listSessions({ projectId }) {
          return { sessions: projectId === 'planning' ? [summary, emptySession] : [] };
        },
        async readSession({ sessionId }) {
          reads.push(sessionId);
          if (sessionId === 'large-history') return {
            ...summary, id: sessionId,
            messages: [
              { role: 'user', text: 'start' },
              { role: 'assistant', blocks: [
                ...largeOutputs.map((output, i) => ({ type: 'tool_call', name: 'Read', arguments: { i }, output })),
                { type: 'text', text: 'finished' },
              ] },
            ],
          };
          if (sessionId === emptySession.id) return { ...emptySession, messages: [] };
          return {
            ...summary,
            messages: [
              { role: 'user', text: 'Which export format did we choose?' },
              { role: 'assistant', text: answer },
            ],
          };
        },
      });
      const { data: { sources } } = await importApi('sources');
      const source = sources.find((entry) => entry.displayName === 'Fixture source').id;
      const scanParams = { source, key: crypto.randomUUID() };
      let scan;
      for (let attempt = 0; attempt < 100; attempt++) {
        scan = await importApi('scan', scanParams);
        assert.equal(scan.status, 200);
        if (scan.data.done) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(scan.data.done);
      assert.deepEqual(scan.data.projects.map(p => p.sessions.length), [2, 0]);
      assert.equal((await importApi('scan', { ...scanParams, revision: scan.data.revision })).data.unchanged, true);
      const windowRequest = { keys:[scanParams.key], pane:'sessions', cursor:{path:workspaceDir} };
      const window = await importApi('scan/view', null, windowRequest);
      assert.equal(window.status, 200);
      const row = window.data.rows.find(entry => entry.id === summary.id);
      assert.ok(row);
      const resumed = await importApi('scan/view', null, { ...windowRequest, cursor:row.cursor });
      assert.deepEqual(resumed.data.rows, window.data.rows);
      assert.equal((await importApi('scan/view', null, { ...windowRequest, cursor:{path:workspaceDir,id:1} })).status, 400);
      await importApi('scan/select', null, { key: scanParams.key, checked: true });
      assert.deepEqual((await importApi('scan/selected', null, { key: scanParams.key })).data.rows.map(p=>p.id), ['planning']);
      const projects = await importApi('projects', { source });
      assert.deepEqual(projects.data.projects.map((project) => project.title), ['Planning', 'Empty']);
      assert.equal((await importApi('sessions', { source })).status, 400);
      const empty = await importApi('sessions', { source, projectId: 'empty' });
      assert.deepEqual(empty.data.sessions, []);
      const listed = await importApi('sessions', { source, projectId: 'planning' });
      assert.equal(listed.data.sessions[0].title, summary.title);
      assert.deepEqual(reads, []);
      const failed = await importApi('import', null, { source, sessionId: emptySession.id });
      assert.equal(failed.status, 400);
      assert.equal(failed.data.code, 'empty-session');
      const body = { source, sessionId: summary.id };
      const repository = ctx.get('workspaceRegistry');
      const firstWorkspace = await repository.create(workspaceDir, 'My Harness title');
      const secondWorkspace = await repository.create(emptyDir, 'My Harness title');
      await repository.environments.setResources(secondWorkspace.defaultEnvironmentId, [{ kind: 'dir', path: workspaceDir }]);
      // Select the workspace that a path-only lookup would miss.
      const byPath = await repository.resolveByPath(workspaceDir);
      const named = byPath.id === firstWorkspace.id ? secondWorkspace : firstWorkspace;
      const destinations = await importApi('workspaces');
      assert.equal(destinations.data.workspaces.find(w => w.id === named.id).path, realpathSync(workspaceDir));
      const scoped = { source, key: 'scoped-workspace-test', workspaceId: named.id };
      let scopedPage;
      do {
        const response = await importApi('scan', scoped);
        assert.equal(response.status, 200);
        scopedPage = response.data;
        if (!scopedPage.done) await new Promise(r => setTimeout(r, 10));
      } while (!scopedPage.done);
      assert.deepEqual(scopedPage.projects.map(project => project.id), ['planning']);
      assert.equal((await importApi('scan', { ...scoped, workspaceId: 'unknown' })).status, 409);
      await importApi('scan/select', null, { key: scoped.key, checked: true });
      const copies = await Promise.all([importApi('import', null, body), importApi('import', null, body)]);
      assert.deepEqual(copies.map((result) => result.status), [200, 200]);
      assert.deepEqual(copies.map((result) => result.data.existing).sort(), [false, true]);
      const importedId = copies[0].data.sessionId;
      assert.equal(copies[1].data.sessionId, importedId);
      assert.equal((await importApi('import', null, body)).data.existing, true);
      const listedAfterImport = await importApi('sessions', { source, projectId: 'planning' });
      assert.deepEqual(listedAfterImport.data.sessions.map((item) => item.id), [emptySession.id]);

      assert.equal(named.sessionIds.includes(importedId), false);
      // Check before the first attachment so ownership cannot mask a bad cwd.
      const unrelated = await repository.create(mkdtempSync(join(tempRoot, 'unrelated-')), 'Unrelated');
      const wrong = await importApi('import', null, { ...body, workspaceId: unrelated.id });
      assert.equal(wrong.status, 400);
      assert.equal(wrong.data.code, 'workspace-mismatch');
      assert.deepEqual(unrelated.sessionIds, []);
      const attached = await importApi('import', null, {
        ...body, projectId: 'planning', key: scoped.key, target: realpathSync(workspaceDir),
        workspaceId: scoped.workspaceId, manual: false,
      });
      assert.equal(attached.data.workspaceId, named.id);
      assert.equal(attached.data.reusedWorkspace, true);
      assert.equal(named.title, 'My Harness title');
      assert.deepEqual(attached.data, { workspaceId:named.id, reusedWorkspace:true, sessionId: importedId, existing: true, attached: true });
      assert.deepEqual((await importApi('import', null, { ...body, workspaceId: named.id })).data,
        { sessionId: importedId, existing: true, attached: false });
      assert.equal(named.sessionIds.includes(importedId), true);
      assert.equal(byPath.sessionIds.includes(importedId), false);
      assert.equal((await importApi('import', null, { source, projectId:'empty', key:scanParams.key })).status, 400);
      assert.equal((await importApi('import', null, { ...body, projectId:'empty', key:scanParams.key })).status, 400);
      assert.ok(!await repository.resolveByPath(emptyDir));
      const otherWorkspace = await repository.create(emptyDir, 'Other');
      const mismatch = await importApi('import', null, { ...body, workspaceId: otherWorkspace.id });
      assert.notEqual(mismatch.status, 200);
      assert.deepEqual(otherWorkspace.sessionIds, []);
      assert.equal((await importApi('scan/close', null, { key: scanParams.key })).status, 200);

      assert.deepEqual(reads, [emptySession.id, summary.id]);
      const stored = await ctx.sessionPersistence.open(importedId, 'read');
      try {
        const { events } = await stored.read(0);
        assert.equal(events.some(event => event.type === 'plugin:dsh-external-agents/cli-binding'), false);
        assert.equal(events.find((event) => event.type === 'assistant/message').data.message.content[0].text, answer);
      } finally {
        await stored.close();
      }
      const largeBody = { source, sessionId: 'large-history' };
      // Interrupt after the first durable batch. No partial session should be
      // attached or accepted as an existing import on the next attempt.
      const handleProto = Object.getPrototypeOf(stored);
      const originalAppend = handleProto.append;
      let writes = 0;
      let partialId;
      let visibleDuringWrite;
      const importIds = async () => (await ctx.sessionPersistence.list())
        .map(entry => entry.header.id).filter(id => id.startsWith('session-import-')).sort();
      const beforeLarge = await importIds();
      const staging = join(ctx.sessionPersistence.config.root, '.import-staging', 'pending');
      try {
        handleProto.append = async function (events, ...args) {
          if (this.header.id.startsWith('session-import-')) {
            partialId = this.header.id;
            if (++writes === 2) {
              visibleDuringWrite = await importIds();
              throw new Error('interrupted import');
            }
          }
          return originalAppend.call(this, events, ...args);
        };
        const interrupted = await importApi('import', null, { ...largeBody, workspaceId: named.id });
        assert.equal(interrupted.status, 502);
        assert.equal(writes, 2);
        assert.ok(!named.sessionIds.includes(partialId));
        assert.deepEqual(await importIds(), beforeLarge);
        assert.deepEqual(visibleDuringWrite, beforeLarge);
        assert.deepEqual(readdirSync(staging), []);
        assert.equal(await ctx.sessionPersistence.stat(partialId), undefined);
      } finally {
        handleProto.append = originalAppend;
      }
      const large = await importApi('import', null, largeBody);
      assert.equal(large.data.existing, false, large.data.error);
      assert.equal(large.data.sessionId, partialId);
      assert.deepEqual(await importIds(), [...beforeLarge, partialId].sort());
      assert.equal(large.status, 200, large.data.error);
      assert.deepEqual(readdirSync(staging), []);
      await sessionController.selectModel({ sessionId: partialId, provider: 'local-mock-web-ptc-claude', model: 'default' });
      await ctx.sessionPersistence.flush();
      const largeHandle = await ctx.sessionPersistence.open(large.data.sessionId, 'read');
      try {
        const { events } = await largeHandle.read(0);
        assert.ok(events.findLastIndex(e => e.type === 'model/selection') > events.findLastIndex(e => e.type === 'session/end-seed'));
        assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i));
        assert.deepEqual(events.filter(e => e.type === 'tool/result').map(e => e.data.message.content[0].text), largeOutputs);
        assert.equal(events.findLast(e => e.type === 'assistant/message').data.message.content[0].text, 'finished');
      } finally {
        await largeHandle.close();
      }
      assert.deepEqual((await importApi('import', null, largeBody)).data, { ...large.data, existing: true });
      await disposeImporter();
      const remainingNames = (await importApi('sources')).data.sources.map((entry) => entry.displayName);
      assert.equal(remainingNames.includes('Fixture source'), false);
      assert.equal(remainingNames.includes('Codex'), true);
      assert.equal(remainingNames.includes('Claude Code'), true);
      assert.equal(remainingNames.includes('Antigravity'), true);

      await sessionController.selectModel({ sessionId: importedId, provider: 'local-mock-web-ptc-claude', model: 'default' });
      const imported = ctx.agents.get(importedId);
      imported.followup(createUserMessage({ content: [{ type: 'text', text: 'Summarize it.' }], source: { kind: 'user' } }));
      await imported.whenIdle();
      assert.equal(imported.session.snapshotEvents().findLast((event) => event.type === 'turn/end').data.reason.kind, 'completed');
      assert.ok(captured.prompt.includes(answer));

      // Sessions created or continued in DSH via an external driver must be filtered out
      // and reused on direct import, even when the importer encodes `id` differently from `externalSessionId`.
      const disposeBoundImporter = ctx.externalAgents.registerSessionImporter({
        contractVersion: 1,
        providerId: 'local-mock-web-ptc-claude',
        sourceId: 'mock-installation',
        displayName: 'Mock Web PTC Claude',
        async listProjects() {
          return [{ id: 'proj', title: 'Workspace', path: workspaceDir }];
        },
        async listSessions() {
          return {
            sessions: [
              {
                id: JSON.stringify([workspaceDir, 'mock-ext-thread-1']),
                externalSessionId: 'mock-ext-thread-1',
                cwd: workspaceDir,
                title: 'Created in DSH',
              },
              {
                id: JSON.stringify([workspaceDir, 'mock-ext-thread-2']),
                externalSessionId: 'mock-ext-thread-2',
                cwd: workspaceDir,
                title: 'Continued in DSH',
              },
              {
                id: JSON.stringify([workspaceDir, 'external-only-thread']),
                externalSessionId: 'external-only-thread',
                cwd: workspaceDir,
                title: 'External only',
              },
            ],
          };
        },
        async readSession({ sessionId }) {
          const [, extId] = JSON.parse(sessionId);
          return {
            id: sessionId,
            externalSessionId: extId,
            cwd: workspaceDir,
            title: 'Bound session',
            messages: [
              { role: 'user', text: 'hello' },
              {
                role: 'assistant',
                blocks: [
                  { type: 'reasoning', text: 'Thinking through the request' },
                  { type: 'tool_call', callId: 'ext_tc_1', name: 'Read', arguments: { path: 'README.md' } },
                  { type: 'text', text: 'world' },
                ],
              },
              {
                role: 'user',
                blocks: [{ type: 'tool_result', callId: 'ext_tc_1', text: 'README contents' }],
              },
            ],
          };
        },
      });
      const boundSource = (await importApi('sources')).data.sources
        .find((entry) => entry.displayName === 'Mock Web PTC Claude').id;
      const filteredBound = await importApi('sessions', { source: boundSource, projectId: 'proj' });
      assert.deepEqual(
        filteredBound.data.sessions.map((item) => item.externalSessionId),
        ['external-only-thread'],
      );
      const reusedOriginal = await importApi('import', null, {
        source: boundSource,
        sessionId: JSON.stringify([workspaceDir, 'mock-ext-thread-1']),
      });
      assert.equal(reusedOriginal.status, 200);
      assert.deepEqual(reusedOriginal.data, { sessionId: created.sessionId, existing: true });
      const reusedContinued = await importApi('import', null, {
        source: boundSource,
        sessionId: JSON.stringify([workspaceDir, 'mock-ext-thread-2']),
      });
      assert.equal(reusedContinued.status, 200);
      assert.deepEqual(reusedContinued.data, { sessionId: importedId, existing: true });

      // Import `external-only-thread` with reasoning + tool_call/tool_result and verify direct resume.
      const importedBoundRes = await importApi('import', null, {
        source: boundSource,
        sessionId: JSON.stringify([workspaceDir, 'external-only-thread']),
      });
      assert.equal(importedBoundRes.status, 200);
      assert.equal(importedBoundRes.data.existing, false);
      const importedBoundId = importedBoundRes.data.sessionId;
      const storedBound = await ctx.sessionPersistence.open(importedBoundId, 'read');
      try {
        const { events } = await storedBound.read(0);
        const binding = events.find(event => event.type === 'plugin:dsh-external-agents/cli-binding');
        assert.equal(binding.data.imported, true);
        assert.equal(binding.data.dshSessionId, importedBoundId);
        assert.equal(binding.data.syncedUpToSeq, binding.seq - 1);
        const assistantEvents = events.filter((e) => e.type === 'assistant/message');
        const allBlocks = assistantEvents.flatMap((e) => e.data?.message?.content || []);
        assert.ok(allBlocks.some((b) => b.type === 'reasoning' && b.text === 'Thinking through the request'));
        assert.ok(allBlocks.some((b) => b.type === 'tool-call' && b.name === 'Read'));
        assert.ok(allBlocks.some((b) => b.type === 'text' && b.text === 'world'));
        assert.ok(events.some((e) => e.type === 'tool/call' && e.data?.name === 'Read'));
        assert.ok(
          events.some(
            (e) =>
              e.type === 'tool/result' &&
              e.data?.message?.content?.[0]?.text === 'README contents',
          ),
        );
      } finally {
        await storedBound.close();
      }

      const importedBoundAgent = ctx.agents.get(importedBoundId);
      assert.deepEqual(importedBoundAgent.model.current(), {
        provider: 'local-mock-web-ptc-claude',
        model: 'default',
      });
      importedBoundAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'Continue directly.' }], source: { kind: 'user' } }),
      );
      await importedBoundAgent.whenIdle();
      assert.equal(captured.externalSessionId, 'external-only-thread');
      assert.equal(captured.prompt.includes('Conversation history from'), false);
      await disposeBoundImporter();

      const main = join(realpathSync(tempRoot), 'atlas');
      const tree = join(realpathSync(tempRoot), 'fix-login');
      const git = (...args) => execFileSync('git', args, { cwd: tempRoot, stdio: 'pipe' });
      git('init', '-q', main);
      git('-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
      git('-C', main, 'worktree', 'add', '-q', '--detach', tree);
      const atlas = await repository.create(main, 'Atlas');
      const treeProjects = [main, tree].map(path => ({ id: path, title: path.split('/').pop(), path }));
      const thread = path => ({ id: path, cwd: path, externalSessionId: 'native-' + path,
        updatedAt: path === tree ? 2000 : 1000,
        title: path === tree ? 'Fix login redirect' : 'Review project structure' });
      let waitForProjects;
      const disposeTrees = ctx.externalAgents.registerSessionImporter({
        contractVersion: 1, providerId: 'local-mock-web-ptc-claude', sourceId: 'trees', displayName: 'Atlas Agent',
        async listProjects() { await waitForProjects; return treeProjects; },
        async listSessions({ projectId }) { return { sessions: [thread(projectId)] }; },
        async readSession({ sessionId }) {
          return { ...thread(sessionId), messages: [{ role:'user', text:'Review' }, { role:'assistant', text:'Done' }] };
        },
      });
      const treeSource = (await importApi('sources')).data.sources.find(s => s.displayName === 'Atlas Agent').id;
      const key = crypto.randomUUID();
      const params = { source: treeSource, key, workspaceId: atlas.id };
      for (let i = 0; i < 100; i++) {
        if ((await importApi('scan', params)).data.done) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const listProjects = async options => {
        const response = await importApi('scan/view', null, { keys:[key], pane:'projects', ...options });
        assert.equal(response.status, 200);
        return response.data.rows;
      };
      await importApi('scan/select', null, { key, destination:main, checked:true });
      const collapsed = await listProjects({ collapsed:[main] });
      assert.equal(collapsed.length, 1);
      assert.equal(collapsed[0].directories, 2);
      assert.equal(collapsed[0].chosen, 2);
      assert.equal(collapsed[0].full, true);
      await importApi('scan/select', null, { key, group:main, checked:false });
      const expanded = await listProjects({});
      assert.equal(expanded[0].full, false);
      assert.equal(expanded[0].selected, true);
      assert.deepEqual(expanded.slice(1).map(row => [row.path, row.chosen]), [[main,0], [tree,1]]);
      const feed = async overrides => {
        const response = await importApi('scan/view', null, { keys:[key], pane:'sessions', overrides });
        assert.equal(response.status, 200);
        return response.data.rows;
      };
      const [header, newest, oldest] = await feed([]);
      assert.equal(header.group.path, main);
      assert.equal(header.group.count, 2);
      assert.deepEqual([newest.path, oldest.path], [tree, main]);
      assert.deepEqual([newest.pick, oldest.pick], [1, 0]);
      assert.equal(newest.cursor.path, main);
      const separate = await feed([[tree,tree]]);
      assert.deepEqual(separate.filter(row => row.header).map(row => row.group.path), [main, tree]);
      const restored = await listProjects({ overrides:[[tree,tree]] });
      assert.deepEqual(restored.map(row => [row.path,row.chosen]), [[main,0], [tree,1]]);
      const view = await importApi('scan/view', null, { keys:[key], pane:'summary' });
      assert.equal(view.data.chosen, 1);
      assert.equal(view.data.destinations, 1);
      const treeBody = { source:treeSource, key, sessionId:tree, projectId:tree, target:main };
      // Same-root imports must pass setup too, even without a directory change.
      const sameRoot = { source: treeSource, sessionId: main, workspaceId: atlas.id };
      for (const [service, method] of [[ctx.sessionData, 'open'], [ctx.agentPresets, 'mount']]) {
        const original = service[method];
        let attempts = 0;
        try {
          service[method] = function (...args) {
            if (method === 'open' && args[1]?.mode !== 'write') return original.apply(this, args);
            attempts++;
            throw new Error('same-root failure: ' + method);
          };
          for (let i = 0; i < 2; i++) {
            const failed = await importApi('import', null, sameRoot);
            assert.equal(failed.status, 502, method + ' must be retried');
          }
          assert.equal(attempts, 2);
        } finally { service[method] = original; }
      }
      const beforeDenial = new Set(await importIds());
      const originalOpen = ctx.sessionData.open;
      let faults = 0;
      try {
        ctx.sessionData.open = async function (id, options) {
          const data = await originalOpen.call(this, id, options);
          if (options?.mode === 'write' && id.startsWith('session-import-')) {
            const append = data.append;
            data.append = function (events, ...args) {
              if (events.some(e => e.type === 'plugin:dsh-external-agents/session-import')) {
                faults++;
                throw new Error('source record failed');
              }
              return append.call(this, events, ...args);
            };
          }
          return data;
        };
        for (let attempt = 0; attempt < 2; attempt++) {
          const failed = await importApi('import', null, treeBody);
          assert.equal(failed.status, 502, 'a binding alone cannot complete the import');
        }
        assert.equal(faults, 2);
      } finally { ctx.sessionData.open = originalOpen; }
      const incomplete = (await importIds()).filter(id => !beforeDenial.has(id));
      assert.equal(incomplete.length, 2);
      let denials = 0;
      const denyTree = ctx.on('working-directory/access', async ({ path }, next) => {
        if (path !== tree) return next();
        denials++;
        throw new Error('denied checkout');
      });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const denied = await importApi('import', null, treeBody);
          assert.equal(denied.status, 502, 'retry must not bypass directory authorization');
        }
        assert.equal(denials, 2);
        const failedIds = (await importIds()).filter(id => !beforeDenial.has(id));
        for (const id of failedIds) {
          assert.ok(!atlas.sessionIds.includes(id));
          await assert.rejects(ctx.agents.resume({ resumeSessionId: id }), /incomplete import/i);
          assert.equal(ctx.agents.get(id), undefined);
        }
      } finally { denyTree(); }
      try {
        ctx.sessionData.open = function (id, options) {
          if (options?.mode === 'write' && id.startsWith('session-import-')) throw new Error('probe reopen failure');
          return originalOpen.call(this, id, options);
        };
        const failed = await importApi('import', null, treeBody);
        assert.equal(failed.status, 502);
      } finally {
        ctx.sessionData.open = originalOpen;
      }
      const driverId = 'mock-web-ptc-claude';
      ctx.externalAgents.updateDriverConfig(driverId, { enabled: false });
      const merged = await importApi('import', null, treeBody);
      ctx.externalAgents.updateDriverConfig(driverId, { enabled: true });
      assert.equal(merged.data.existing, false);
      assert.equal(merged.status, 200, JSON.stringify(merged.data));
      const rescan = { ...params, key:crypto.randomUUID() };
      for (let i = 0; i < 100; i++) {
        if ((await importApi('scan', rescan)).data.done) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await importApi('scan/select', null, { key:rescan.key, checked:true });
      const afterImport = async hideImported => (await importApi('scan/view', null, {
        keys:[rescan.key], pane:'sessions', hideImported,
      })).data.rows;
      const all = await afterImport(false);
      assert.equal(all[1].importedId, merged.data.sessionId);
      assert.equal(all[1].pick, 0);
      const pending = await afterImport(true);
      assert.equal(pending.length, 2);
      assert.equal(pending[0].group.count, 1);
      assert.equal(pending[1].path, main);
      assert.equal(pending[1].pick, 1);
      assert.deepEqual(await afterImport(false), all);
      const treeAgent = ctx.agents.get(merged.data.sessionId) ?? (await ctx.agents.resume({ resumeSessionId: merged.data.sessionId })).agent;
      assert.equal(treeAgent.session.header.cwd, main);
      assert.equal(ctx.workingDirectory.get(treeAgent.session), tree);
      assert.ok(atlas.sessionIds.includes(merged.data.sessionId));
      assert.equal((await importApi('import', null, treeBody)).data.sessionId, merged.data.sessionId);
      await sessionController.selectModel({ sessionId: merged.data.sessionId, provider: 'local-mock-web-ptc-claude', model: 'default' });
      treeAgent.followup(createUserMessage({ content:[{ type:'text', text:'Continue.' }], source:{ kind:'user' } }));
      await treeAgent.whenIdle();
      assert.equal(captured.externalSessionId, 'native-' + tree);
      assert.equal(captured.cwd, tree);
      assert.ok(ctx.get('worktrees'));
      assert.ok(ctx.get('forge'));
      await repository.archiveSession(merged.data.sessionId);
      const savedTree = await ctx.sessionPersistence.open(merged.data.sessionId, 'read');
      try {
        const { events } = await savedTree.read(0);
        const moves = events.filter(e => ['working-directory/change', 'workspace-root/change'].includes(e.type));
        assert.equal(moves.at(-1)?.data.cwd, tree);
      } finally {
        await savedTree.close();
      }
      assert.ok(existsSync(tree));
      await repository.unarchiveSession(merged.data.sessionId);
      git('-C', main, 'worktree', 'remove', tree);
      const beforeResume = emittedTurn;
      for (const id of incomplete) {
        await assert.rejects(ctx.agents.resume({ resumeSessionId: id }), /incomplete import/i);
      }
      assert.equal(emittedTurn, beforeResume);
      await assert.rejects(ctx.workingDirectory.ensure(treeAgent), /Imported working directory unavailable/);
      assert.equal(ctx.workingDirectory.get(treeAgent.session), tree);
      const missing = join(main, 'deleted-checkout');
      treeProjects.push({ id:missing, title:'Deleted', path:missing });
      const historyKey = crypto.randomUUID();
      for (let i = 0; i < 100; i++) {
        if ((await importApi('scan', { source:treeSource, key:historyKey })).data.done) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await importApi('scan/select', null, { key:historyKey, historyPath:missing, enabled:true });
      await importApi('scan/select', null, { key:historyKey, group:missing, checked:true });
      const history = await importApi('import', null, {
        source:treeSource, key:historyKey, projectId:missing, sessionId:missing,
        manual:true, target:main, workspaceId:atlas.id,
      });
      assert.equal(history.status, 200, JSON.stringify(history.data));
      const historical = ctx.agents.get(history.data.sessionId);
      assert.equal(ctx.workingDirectory.get(historical.session), missing);
      await assert.rejects(ctx.workingDirectory.ensure(historical), /Imported working directory unavailable/);
      // Hold discovery until the other provider's directory choices have arrived.
      const batchMain = join(realpathSync(tempRoot), 'batch-main');
      const batchTree = join(realpathSync(tempRoot), 'batch-tree');
      git('init', '-q', batchMain);
      git('-C', batchMain, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
      git('-C', batchMain, 'worktree', 'add', '-q', '--detach', batchTree);
      const pkg = join(batchMain, 'pkg'), child = join(batchTree, 'pkg');
      mkdirSync(pkg);
      mkdirSync(child);
      const nested = await repository.create(pkg, 'Package');
      const moved = join(batchTree, 'moved');
      mkdirSync(moved);
      const gone = join(batchTree, 'gone');
      treeProjects.splice(0, treeProjects.length, ...[batchTree,child,gone,moved].map(path => ({ id:path, path, title:path.split('/').pop() })));
      const late = { source:treeSource, key:crypto.randomUUID() };
      let releaseProjects;
      waitForProjects = new Promise(resolve => { releaseProjects = resolve; });
      await importApi('scan', late);
      const selectLate = change => importApi('scan/select', null, { key:late.key, ...change });
      await selectLate({ destination:batchMain, checked:true, overrides:[[batchTree,main]] });
      assert.equal((await importApi('scan', {...late, status:'1'})).data.bulk, true);
      // Moving a selected directory preserves its check when its old parent is unchecked.
      const overrides = [[batchTree,pkg],[child,main],[moved,pkg]];
      await selectLate({ destination:batchMain, checked:false, overrides });
      await selectLate({ destination:main, checked:true, overrides });
      // A re-enabled provider receives the history decision before listing the missing directory.
      await selectLate({ historyPath:gone, enabled:true });
      await selectLate({ group:gone, checked:true });
      releaseProjects();
      async function waitForScan(query) {
        for (let i = 0; i < 200; i++) {
          if ((await importApi('scan', query)).data.done) return;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('scan did not complete');
      }
      await waitForScan(late);
      const picked = async () => (await importApi('scan/selected', null, {key:late.key})).data.rows.map(p => p.id);
      assert.deepEqual(await picked(), [child, gone, moved]);
      await selectLate({ group:moved, checked:false });
      await selectLate({ historyPath:gone, enabled:false });
      assert.deepEqual(await picked(), [child]);
      await selectLate({ group:batchTree, checked:true });
      const other = { source:treeSource, key:crypto.randomUUID() };
      await waitForScan(other);
      await importApi('scan/select', null, {key:other.key, group:child, checked:true});
      const batch = await importApi('scan/batch', null, {keys:[late.key]});
      assert.equal(batch.status, 200);
      const importFrom = (scan, path, target) => importApi('import', null, {
        ...scan, projectId:path, sessionId:path, target,
      });
      // The registry mutation survives a failure to attach the first session.
      const prototype = Object.getPrototypeOf(nested);
      const attachment = t.mock.method(prototype, 'attachSession', async () => {
        throw new Error('fixture attachment failed');
      });
      const first = await importFrom(late, batchTree, batchMain);
      attachment.mock.restore();
      assert.equal(first.status, 502, JSON.stringify(first.data));
      assert.equal(first.data.error, 'fixture attachment failed');
      // The same new boundary must still invalidate another dialog's scan.
      assert.equal((await importFrom(other, child, pkg)).status, 409);
      const second = await importFrom(late, child, pkg);
      assert.equal(second.status, 200, JSON.stringify(second.data));
      assert.equal(second.data.workspaceId, nested.id);
      const retry = await importFrom(late, batchTree, batchMain);
      assert.equal(retry.status, 200, JSON.stringify(retry.data));
      assert.equal(retry.data.reusedWorkspace, true);
      await importApi('scan/finishBatch', null, {key:late.key});
      assert.equal((await importFrom(late, child, pkg)).status, 409);
      await disposeTrees();

      disposeMockDriver();
      if (packed) writeFileSync(join(packed, 'web-ok'), 'ok');
    } finally {
      await ctx.fiber.dispose();
    }
  } finally {
    linked?.deregister();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('two JSONL stores importing one session into different workspaces publish only one global ID even if staging cleanup fails', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { Session } = await import("@deepseek-ai/dsh-session-store");
  const { ArraySessionData } = await import("@deepseek-ai/dsh-session-data");
  const { checkSessionLog } = await import("@deepseek-ai/dsh-session");
  const jsonl = await import('@deepseek-ai/dsh-session-persistence-jsonl');
  const { stageImportHistory } = await import('../packages/dsh-external-session-import/import-history.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dsh-import-race-'));
  const stores = [new Context(), new Context()];
  const id = SessionId('session-import-race');
  const { default: fs } = await import('node:fs/promises');
  const originalRm = fs.rm;
  let cleanupFailures = 0;
  t.mock.method(fs, 'rm', async (path, options) => {
    if (String(path).startsWith(join(root, '.import-staging', 'pending', 'batch-'))) {
      cleanupFailures++;
      throw Object.assign(new Error('staging busy'), { code: 'EBUSY' });
    }
    return originalRm(path, options);
  });
  try {
    for (const ctx of stores) await ctx.plugin(jsonl, { root }).await();
    const results = await Promise.allSettled(stores.map((ctx, i) => {
      const session = Session.fromData(new ArraySessionData(checkSessionLog(id, undefined, undefined, undefined, "snapshot"), ctx.sessionData), { mode: "create" });
      for (let n = 0; n < 260; n++) session.append('session/title', {
        title: String(n), source: { kind:'user' }, messageSeqs: [],
      });
      return stageImportHistory(ctx.sessionPersistence, {
        header: { ...session.header, cwd: join(root, 'workspace-' + i) },
        inheritedEventCount: session.inheritedEventCount,
        snapshotEvents: () => session.snapshotEvents(),
      }, 259, new AbortController().signal);
    }));
    for (const ctx of stores) {
      assert.deepEqual((await ctx.sessionPersistence.list()).map(entry => entry.header.id), [id]);
      assert.equal((await ctx.sessionPersistence.stat(id)).header.id, id);
    }
    assert.equal(cleanupFailures, 2);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /already exists/i);
  } finally {
    for (const ctx of stores) await ctx.fiber.dispose();
    rmSync(root, { recursive:true, force:true });
  }
});

for (const scenario of ['cold restart', 'writer failure', 'overlap', 'two processes', 'native alias', 'eio']) {
  test('import durability: ' + scenario, { timeout: 25000 }, async t => {
    const { fork } = await import('node:child_process');
    const { once } = await import('node:events');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'import-durability-')));
    const children = [];
    t.after(async () => {
      for (const child of children) {
        if (child.exitCode !== null || child.signalCode) continue;
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      rmSync(root, { recursive: true, force: true });
    });
    async function launch(mode, id = '') {
      const child = fork(new URL('./import-worker.mjs', import.meta.url), [root, mode, id], {
        env: { ...process.env, DSH_HOME: join(root, mode) },
        execArgv: ['--import', './tests/register-dsh-loader.mjs'],
      });
      children.push(child);
      const [{ port, thread, cwd }] = await Promise.race([
        once(child, 'message'),
        once(child, 'exit').then(([code]) => { throw new Error('worker exited ' + code); }),
      ]);
      return { child, thread, cwd, async send(sessionId = 'source') {
        const res = await fetch('http://127.0.0.1:' + port, { method: 'POST',
          body: JSON.stringify({ source: JSON.stringify(['probe', 'fixture']), sessionId }) });
        return { status: res.status, active: res.headers.get('active-agents'),
          scan: res.headers.get('scan-status'), visible: res.headers.get('visible'), failedId: res.headers.get('failed-id'), ...await res.json() };
      } };
    }
    const concurrent = ['two processes', 'native alias', 'eio'].includes(scenario);
    const first = await launch(concurrent ? 'pause' : scenario === 'writer failure' ? 'failure' : scenario);
    if (concurrent) {
      const second = await launch(scenario === 'eio' ? 'eio' : 'contender');
      const paused = once(first.child, 'message');
      const a = first.send();
      await paused;
      const reading = once(second.child, 'message');
      const lookup = scenario === 'two processes' ? 'source' : 'alias';
      const b = second.send(lookup);
      assert.equal((await reading)[0].reading, lookup);
      await Promise.race([b, new Promise(resolve => setTimeout(resolve, 400))]);
      first.child.send('resume');
      const [created, result] = await Promise.all([a, b]);
      if (scenario === 'eio') {
        assert.equal(result.status, 502);
        assert.match(result.error, /index read failure/);
        assert.equal(result.scan, '200');
        assert.equal(result.visible, 'other');
      }
      const reused = scenario === 'eio' ? await second.send(lookup) : result;
      assert.equal(created.status, 200);
      assert.equal(reused.status, 200);
      assert.equal(reused.sessionId, created.sessionId);
      assert.equal(reused.existing, true);
      return;
    }
    let failedId;
    if (scenario === 'writer failure' || scenario === 'overlap') {
      const failed = await first.send();
      assert.equal(failed.status, 502);
      assert.match(failed.error, /source disk failure/);
      assert.equal(failed.active, '0');
      if (scenario === 'overlap') {
        assert.equal(failed.scan, '200');
        assert.equal(failed.visible, 'source,native,other');
        failedId = failed.failedId;
        assert.ok(failedId);
      }
    }
    const created = await first.send();
    assert.equal(created.status, 200);
    assert.equal(created.existing, false);
    assert.notEqual(created.sessionId, failedId);
    first.child.kill('SIGKILL');
    await once(first.child, 'exit');
    const resumed = await launch('resume', created.sessionId);
    assert.equal(resumed.thread, 'native');
    assert.equal(resumed.cwd, root);
  });
}
