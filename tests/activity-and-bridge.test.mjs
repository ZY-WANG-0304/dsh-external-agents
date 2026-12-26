import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { realpathSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { checkDriverTurn } from '../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs';
import { importBatches } from '../packages/dsh-external-session-import/import-history.mjs';
import {
  buildBudgetedHandoff,
  computeHandoffCharBudget,
  truncateHeadTail,
} from '../packages/dsh-hybrid-agent-loop/src/handoff-budget.mjs';
import {
  SESSION_HISTORY_TOOL_NAME,
  executeSessionHistoryTool,
} from '../packages/dsh-external-host-bridge/src/session-history-tool.mjs';
import { fileURLToPath } from 'node:url';
import { acpActivity, createAntigravityDriver } from '../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs';
import { claudeActivity, createClaudeDriver } from '../packages/dsh-external-agent-providers/src/drivers/claude.mjs';
import { codexActivity, createCodexDriver } from '../packages/dsh-external-agent-providers/src/drivers/codex.mjs';
import { requireForkChild } from '../packages/dsh-external-agent-providers/src/drivers/fork.mjs';
import { createAntigravitySessionImporter } from '../packages/dsh-external-agent-providers/src/importers/antigravity.mjs';
import { createClaudeSessionImporter } from '../packages/dsh-external-agent-providers/src/importers/claude.mjs';
import { createCodexSessionImporter } from '../packages/dsh-external-agent-providers/src/importers/codex.mjs';
import { spawnJsonLineProcess } from '../packages/dsh-external-agent-providers/src/runtime-kit.mjs';
import { openLocalMcpBridge } from '../packages/dsh-external-host-bridge/src/bridge.mjs';
import {
  DEFAULT_EXCLUDED_TOOLS,
  buildBridgedToolCatalog,
  formatDshToolResultForMcp,
  sanitizeMcpToolName,
  shouldBridgeTool,
} from '../packages/dsh-external-host-bridge/src/tool-filter.mjs';

test('activity normalization covers Codex, Claude, and ACP tool lifecycles', () => {
  const codexStart = codexActivity('item/started', {
    item: { id: 'cmd_1', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
  });
  assert.equal(codexStart.id, 'cmd_1');
  assert.equal(codexStart.kind, 'command');
  assert.equal(codexStart.activityStatus, 'running');
  assert.equal(codexStart.toolName, 'codex_command');

  const codexDone = codexActivity('item/completed', {
    item: {
      id: 'cmd_1',
      type: 'commandExecution',
      command: 'npm test',
      status: 'completed',
      aggregatedOutput: 'all tests passed',
    },
  });
  assert.equal(codexDone.activityStatus, 'completed');
  assert.equal(codexDone.detail, 'all tests passed');

  const claudeUse = claudeActivity({
    type: 'tool_use',
    id: 'toolu_1',
    name: 'Edit',
    input: { file_path: 'src/app.ts' },
  });
  assert.equal(claudeUse.kind, 'file');
  assert.equal(claudeUse.activityStatus, 'running');
  assert.equal(claudeUse.toolName, 'Edit');

  const claudeRes = claudeActivity({
    type: 'tool_result',
    tool_use_id: 'toolu_1',
    is_error: false,
    content: [{ type: 'text', text: 'Updated src/app.ts' }],
  });
  assert.equal(claudeRes.id, 'toolu_1');
  assert.equal(claudeRes.activityStatus, 'completed');
  assert.equal(claudeRes.detail, 'Updated src/app.ts');

  const acpStart = acpActivity({
    sessionUpdate: 'tool_call',
    toolCallId: 'acp_1',
    kind: 'bash',
    title: 'Run tests',
    rawInput: { cmd: 'pnpm test' },
    status: 'in_progress',
  });
  assert.equal(acpStart.id, 'acp_1');
  assert.equal(acpStart.kind, 'command');
  assert.equal(acpStart.activityStatus, 'running');
});

test('local MCP host bridge authenticates, lists dynamic tools, and dispatches tools/call over stdio JSON-RPC', async () => {
  const calls = [];
  const dynamicTools = [
    {
      name: 'plugin_manager',
      description: 'Manage DSH plugins',
      inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
    },
    {
      name: 'skill',
      description: 'Load DSH skill',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    },
  ];
  const bridge = await openLocalMcpBridge({
    serverName: 'dsh_host',
    listTools: () => dynamicTools,
    callTool: async (name, args) => {
      calls.push({ name, args });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }] };
    },
  });
  const mcpScript = fileURLToPath(
    new URL('../packages/dsh-external-host-bridge/src/mcp-stdio.mjs', import.meta.url),
  );
  const child = spawn(process.execPath, [mcpScript], {
    env: { ...process.env, ...bridge.config.env },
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
    const initRes = await nextResponse();
    assert.equal(initRes.result.serverInfo.name, 'dsh_host');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listRes = await nextResponse();
    const toolNames = listRes.result.tools.map((tool) => tool.name);
    assert.deepEqual(toolNames, ['plugin_manager', 'skill']);

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'plugin_manager', arguments: { action: 'list' } },
      }) + '\n',
    );
    const callRes = await nextResponse();
    const payload = JSON.parse(callRes.result.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.name, 'plugin_manager');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'plugin_manager');

    let id = 10;
    const callSkill = (args) => {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: 'skill', arguments: args },
      }) + '\n');
      return nextResponse();
    };
    const args = { name: 'demo', nested: { value: '{"keep":"string"}' } };
    assert.ok((await callSkill(JSON.stringify(args))).result);
    assert.ok((await callSkill()).result);
    assert.deepEqual(calls.slice(1), [{ name: 'skill', args }, { name: 'skill', args: {} }]);
    for (const invalid of [null, 42, [], 'null', '[]', 'true', '{', JSON.stringify(JSON.stringify(args))]) {
      assert.equal((await callSkill(invalid)).error?.code, -32602);
    }
    assert.equal(calls.length, 3);

    // Blank line must be silently ignored (no spurious JSON-RPC error frame),
    // and unknown MCP methods must return standard JSON-RPC -32601.
    child.stdin.write('\n   \n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} }) + '\n');
    const unknownRes = await nextResponse();
    assert.equal(unknownRes.id, 4);
    assert.equal(unknownRes.error?.code, -32601);
  } finally {
    child.kill();
    bridge.close();
  }
});

test('tool-filter enforces default exclusions, category switches, include/exclude precedence, and MCP name sanitization', () => {
  assert.ok(DEFAULT_EXCLUDED_TOOLS.includes('bash'));
  assert.ok(DEFAULT_EXCLUDED_TOOLS.includes('terminal_*'));
  assert.ok(DEFAULT_EXCLUDED_TOOLS.includes('exit_plan_mode'));

  // Default coding tools excluded
  assert.equal(shouldBridgeTool('read'), false);
  assert.equal(shouldBridgeTool('edit'), false);
  assert.equal(shouldBridgeTool('bash'), false);
  assert.equal(shouldBridgeTool('terminal_exec'), false);
  assert.equal(shouldBridgeTool('exit_plan_mode'), false);
  // Web tools off by default, opt-in via bridgeWebTools
  assert.equal(shouldBridgeTool('web_search'), false);
  assert.equal(shouldBridgeTool('web_search', { bridgeWebTools: true }), true);
  // MCP & subagent tools on by default, toggleable
  assert.equal(shouldBridgeTool('mcp__github__list_issues'), true);
  assert.equal(shouldBridgeTool('mcp__github__list_issues', { bridgeMcpTools: false }), false);
  assert.equal(shouldBridgeTool('subagent'), true);
  assert.equal(shouldBridgeTool('subagent', { bridgeSubagentTools: false }), false);
  // Host & custom user plugin tools bridged by default
  assert.equal(shouldBridgeTool('plugin_manager'), true);
  assert.equal(shouldBridgeTool('skill'), true);
  assert.equal(shouldBridgeTool('my_custom_tool'), true);
  // Precedence: excludeTools > includeTools > defaults
  assert.equal(shouldBridgeTool('bash', { includeTools: ['bash'] }), true);
  assert.equal(shouldBridgeTool('bash', { includeTools: ['bash'], excludeTools: ['bash'] }), false);
  assert.equal(shouldBridgeTool('plugin_manager', { excludeTools: ['plugin_*'] }), false);

  // Plan mode conservative read-only allowlist (fail-closed)
  assert.equal(shouldBridgeTool('skill', { planMode: true }), true);
  assert.equal(shouldBridgeTool('cordis_inspect_list', { planMode: true }), true);
  assert.equal(shouldBridgeTool('cordis_inspect_query', { planMode: true }), true);
  assert.equal(shouldBridgeTool('session_search', { planMode: true }), true);
  assert.equal(shouldBridgeTool('get_goal', { planMode: true }), true);
  assert.equal(shouldBridgeTool('schedule_list', { planMode: true }), true);
  assert.equal(shouldBridgeTool('plugin_manager', { planMode: true }), false);
  assert.equal(shouldBridgeTool('schedule_create', { planMode: true }), false);
  assert.equal(shouldBridgeTool('subagent', { planMode: true }), false);
  assert.equal(shouldBridgeTool('my_custom_write_tool', { planMode: true }), false);
  assert.equal(shouldBridgeTool('plugin_manager', { planMode: true, includeTools: ['plugin_manager'] }), false);
  assert.equal(shouldBridgeTool('skill', { planMode: true, excludeTools: ['skill'] }), false);

  // Name sanitization & collision avoidance
  const used = new Set();
  const first = sanitizeMcpToolName('vendor.tool:run', used);
  const second = sanitizeMcpToolName('vendor/tool/run', used);
  assert.match(first, /^[a-zA-Z0-9_-]+$/);
  assert.match(second, /^[a-zA-Z0-9_-]+$/);
  assert.notEqual(first, second);

  const catalog = buildBridgedToolCatalog([
    { name: 'read', description: 'local read' },
    { name: 'plugin_manager', description: 'manage plugins', parameters: { type: 'object', properties: {} } },
    { name: 'acme.deploy:prod', description: 'deploy tool' },
  ]);
  assert.deepEqual(catalog.mcpTools.map((t) => t.name), ['plugin_manager', 'acme_deploy_prod']);
  assert.equal(catalog.mcpToDsh.get('acme_deploy_prod'), 'acme.deploy:prod');
  assert.equal(catalog.dshToMcp.get('acme.deploy:prod'), 'acme_deploy_prod');

  const formatted = formatDshToolResultForMcp({
    content: [{ type: 'text', text: 'installed ok' }],
    isError: false,
  });
  assert.deepEqual(formatted, { content: [{ type: 'text', text: 'installed ok' }] });
});
for (const outcome of ['success', 'failure', 'fallback']) {
  test('standalone invocation: ' + outcome, async () => {
    const { runInvocation } = await import('../packages/dsh-hybrid-agent-loop/src/runtime.mjs');
    const records = [], settlements = [], calls = [];
    let expired;
    const driver = { startTurn(input, sink) {
      calls.push(input.forkFromSessionId);
      if (outcome === 'fallback' && input.forkFromSessionId) {
        expired = sink;
        sink.emit({ type: 'session_bound', sessionId: 'discard' });
        return { done: Promise.reject(Object.assign(new Error('unsupported'), { code: 'EXTERNAL_FORK_UNAVAILABLE' })) };
      }
      expired?.emit({ type: 'usage', cacheReadTokens: 999 });
      sink.emit({ type: 'session_bound', sessionId: 'child' });
      sink.emit({ type: 'usage', inputTokens: 3, outputTokens: 2 });
      sink.emit({ type: 'usage', inputTokens: 5 });
      return { done: outcome === 'failure' ? Promise.reject(new Error('driver failed')) : Promise.resolve() };
    } };
    const done = runInvocation(() => ({
      driver, capabilities: {}, signal: new AbortController().signal,
      plan: { mode: 'fork', forkFromSessionId: 'parent', syncedUpToSeq: 7, syncedUpToTurn: 1 },
      prepareContributions: async () => ({ systemPromptAppends: [], cleanup() {}, confirm() {} }),
      policyMatches: () => true, checkOwner() {}, buildEffectivePrompt: () => 'hello',
      markFailed() {}, saveBinding: record => records.push(record),
      output: { admit() {}, finish: usage => settlements.push(usage), fail: usage => settlements.push(usage) },
    }));
    if (outcome === 'failure') await assert.rejects(done, /driver failed/);
    else await done;
    assert.deepEqual(calls, outcome === 'fallback' ? ['parent', undefined] : ['parent']);
    assert.deepEqual(settlements, [{ inputTokens: 5, outputTokens: 2 }]);
    assert.deepEqual(records.map(record => record.externalSessionId), outcome === 'failure' ? ['child'] : ['child', 'child']);
    assert.equal(records[0].syncedUpToSeq, outcome === 'fallback' ? -1 : 7);
    assert.equal(Boolean(records.at(-1).unconfirmed), outcome === 'failure');
  });
}

for (const format of ['handle', 'legacy', 'async handle', 'async rejection']) {
  test(`driver v1: wait for actual completion (${format})`, async () => {
    const { runInvocation } = await import('../packages/dsh-hybrid-agent-loop/src/runtime.mjs');
    const completion = Promise.withResolvers();
    const events = [];
    const invocation = runInvocation(() => ({
      capabilities: {}, signal: new AbortController().signal,
      plan: { mode: 'fresh' }, policyMatches: () => true, checkOwner() {}, buildEffectivePrompt: () => 'probe', markFailed() {},
      prepareContributions: async () => ({ systemPromptAppends: [], cleanup() { events.push('cleanup'); }, confirm() { events.push('confirm'); } }),
      driver: { startTurn(input, sink) {
        sink.emit({ type: 'session_bound', sessionId: '   ' });
        sink.emit({ type: 'activity', id: {}, activityStatus: 'running' });
        if (format === 'legacy') return completion.promise;
        const handle = { done: completion.promise };
        return format === 'handle' ? handle : Promise.resolve(handle);
      } },
      saveBinding: () => events.push('binding'),
      output: { admit() {}, describeTool() {}, startTool() { events.push('tool'); }, completeTool() {},
        finish() { events.push('finish'); }, fail() { events.push('fail'); } },
    }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
    if (format === 'async rejection') {
      completion.reject(new Error('inner failure'));
      await assert.rejects(invocation, /inner failure/);
      assert.deepEqual(events, ['fail', 'cleanup']);
    } else {
      completion.resolve();
      await invocation;
      assert.deepEqual(events, ['finish', 'confirm', 'cleanup']);
    }
  });
}

test('standalone invocation: tool terminal events and usage settle once', async () => {
  const { runInvocation } = await import('../packages/dsh-hybrid-agent-loop/src/runtime.mjs');
  const events = [];
  await runInvocation(() => ({
    capabilities: {}, signal: new AbortController().signal, plan: { mode: 'fresh' },
    prepareContributions: async () => ({ systemPromptAppends: [], cleanup() {}, confirm() {} }),
    policyMatches: () => true, checkOwner() {}, buildEffectivePrompt: () => 'tools', markFailed() {},
    driver: { startTurn(input, sink) {
      for (const [id, activityStatus] of [['A', 'running'], ['B', 'running'], ['A', 'running'], ['B', 'completed'], ['B', 'failed']]) {
        sink.emit({ type: 'activity', id, activityStatus });
      }
      sink.emit({ type: 'usage', cacheReadTokens: 9 });
      return { done: Promise.resolve() };
    } },
    output: {
      admit() {},
      describeTool: activity => activity.id,
      startTool(handle) { events.push(handle); },
      completeTool(handle, activity, last) { events.push([handle, activity.activityStatus, last]); },
      finish(usage) { events.push(usage); }, fail() {},
    },
  }));
  assert.deepEqual(events, ['A', 'B', ['B', 'completed', false], ['A', 'interrupted', true], { cacheReadTokens: 9 }]);
});

test('external execution does not import the Loop or access its private state', () => {
  for (const file of ['external-driver.mjs', 'live-steer.mjs', 'handoff-budget.mjs', 'history.mjs', 'binding-store.mjs', 'runtime.mjs', 'binding.mjs', 'session-projection.mjs']) {
    const source = readFileSync(new URL(`../packages/dsh-hybrid-agent-loop/src/${file}`, import.meta.url), 'utf8');
    if (['runtime.mjs', 'binding.mjs', 'live-steer.mjs'].includes(file)) {
      assert.doesNotMatch(source, /@deepseek-ai\/|\b(?:session|ctx|agent)\.|['"]\.\/(?:compatibility|external-driver|session-projection|history|binding-store)\.mjs['"]/, file);
    }
    assert.doesNotMatch(source, /['"](?:\.\/loop\.mjs|@deepseek-ai\/dsh-agent-loop)['"]|\bAssistantStreamAttempt\b/, file);
    assert.doesNotMatch(source, /\bagent\??\.(?:phase|loopCtx|assistantAttemptCounter|assistantStreamRevision|requestHeaderLogged|requestSurfaceGeneration|liveSteerHandler|inbox)\b/, file);
  }
});

test('zero-@deepseek-ai driver modules and runtime-kit have no DSH core imports and satisfy ExternalAgentDriver v1 contract', () => {
  const zeroDshFiles = [
    '../packages/dsh-external-agent-providers/src/runtime-kit.mjs',
    '../packages/dsh-external-agent-providers/src/activity.mjs',
    '../packages/dsh-external-agent-providers/src/drivers/codex.mjs',
    '../packages/dsh-external-agent-providers/src/drivers/claude.mjs',
    '../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs',
  ];
  for (const relPath of zeroDshFiles) {
    const source = readFileSync(new URL(relPath, import.meta.url), 'utf8');
    assert.doesNotMatch(
      source,
      /(?:from\s+['"]@deepseek-ai\/|import\s*\(\s*['"]@deepseek-ai\/|require\s*\(\s*['"]@deepseek-ai\/)/,
      `${relPath} must not import @deepseek-ai/*`,
    );
  }

  const drivers = [createCodexDriver(), createClaudeDriver(), createAntigravityDriver()];
  assert.deepEqual(
    drivers.map((d) => ({
      v: d.contractVersion,
      id: d.id,
      providerId: d.provider.id,
      iconKey: d.ui.iconKey,
      steer: d.capabilities.steer,
      systemPromptAppend: d.capabilities.systemPromptAppend,
      permissions: d.capabilities.permissions,
    })),
    [
      {
        v: 1,
        id: 'codex',
        providerId: 'local-codex',
        iconKey: 'codex',
        steer: true,
        systemPromptAppend: true,
        permissions: ['readOnly', 'default', 'full'],
      },
      {
        v: 1,
        id: 'claude',
        providerId: 'local-claude',
        iconKey: 'claude',
        steer: false,
        systemPromptAppend: true,
        permissions: ['readOnly', 'default', 'full'],
      },
      {
        v: 1,
        id: 'antigravity',
        providerId: 'local-antigravity',
        iconKey: 'antigravity',
        steer: false,
        systemPromptAppend: true,
        permissions: ['readOnly', 'default', 'full'],
      },
    ],
  );
  assert.deepEqual(
    drivers.map((d) => ({ id: d.id, modalities: d.capabilities.inputModalities })),
    [
      { id: 'codex', modalities: ['text', 'image'] },
      { id: 'claude', modalities: ['text', 'image'] },
      { id: 'antigravity', modalities: ['text', 'image'] },
    ],
  );
});

test('Codex, Claude, and Antigravity drivers map permission modes, planMode, systemPromptAppend, and suppress duplicate dsh_host approvals', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-drivers-protocol-'));
  try {
    // Extensionless image object (mirrors DSH `${DSH_HOME}/attachments/v1/objects/<xx>/<sha256>`)
    const fakeImagePath = join(tempDir, 'deadbeef0123456789');
    const fakeImageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    writeFileSync(fakeImagePath, fakeImageBytes);

    // 1. Fake Claude CLI binary
    const fakeClaude = join(tempDir, 'fake-claude.mjs');
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const rl = createInterface({ input: process.stdin });
const responses = [];
let userContent = null;
let stage = 0;
let mcpConfigText = null;
const mcpIdx = argv.indexOf('--mcp-config');
if (mcpIdx >= 0 && argv[mcpIdx + 1] && !argv[mcpIdx + 1].startsWith('{')) {
  try { mcpConfigText = readFileSync(argv[mcpIdx + 1], 'utf8'); } catch {}
}
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    userContent = msg.message?.content;
    console.log(JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'mcp__dsh_host__skill', input: { name: 'dsh-doc' } } }));
    console.log(JSON.stringify({ type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'a.txt' } } }));
    console.log(JSON.stringify({ type: 'control_request', request_id: 'r3', request: { subtype: 'can_use_tool', tool_name: 'Task', input: { prompt: 'subagent' } } }));
    console.log(JSON.stringify({ type: 'control_request', request_id: 'r4', request: { subtype: 'can_use_tool', tool_name: 'Agent', input: { prompt: 'subagent' } } }));
    return;
  }
  if (msg.type === 'control_response') {
    responses.push({ id: msg.response.request_id, behavior: msg.response.response.behavior });
    stage += 1;
    if (stage === 4) {
      console.log(JSON.stringify({ type: 'result', is_error: false, usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 }, result: JSON.stringify({ argv, mcpConfigText, userContent, responses }) }));
      process.exit(0);
    }
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const claudeDriver = createClaudeDriver({ binaryPath: fakeClaude });
    const claudeApprovalsDefault = [];
    let claudeDefaultOut = '';
    let claudeUsage;
    await checkDriverTurn(claudeDriver,
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        systemPromptAppend: '<dsh-host-environment>test</dsh-host-environment>',
        prompt: 'check host',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) {
          if (ev.type === 'text_delta') claudeDefaultOut += ev.text;
          if (ev.type === 'usage') claudeUsage = ev.usage;
        },
        async request(req) { claudeApprovalsDefault.push(req.toolName); return { kind: 'approval', allow: true }; },
      },
    );
    const claudeDefaultParsed = JSON.parse(claudeDefaultOut);
    assert.deepEqual(claudeUsage, { inputTokens: 12, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 3 });
    const claudeDefaultPermIdx = claudeDefaultParsed.argv.indexOf('--permission-mode');
    assert.equal(claudeDefaultParsed.argv[claudeDefaultPermIdx + 1], 'acceptEdits');
    assert.ok(claudeDefaultParsed.argv.includes('--append-system-prompt'));
    assert.ok(claudeDefaultParsed.argv.includes('<dsh-host-environment>test</dsh-host-environment>'));
    assert.ok(claudeDefaultParsed.argv.includes('--mcp-config'));
    // Image attachment encoded as Anthropic base64 image block alongside text block
    assert.ok(Array.isArray(claudeDefaultParsed.userContent));
    assert.equal(claudeDefaultParsed.userContent[0].type, 'image');
    assert.equal(claudeDefaultParsed.userContent[0].source.type, 'base64');
    assert.equal(claudeDefaultParsed.userContent[0].source.media_type, 'image/png');
    assert.equal(claudeDefaultParsed.userContent[0].source.data, fakeImageBytes.toString('base64'));
    assert.deepEqual(claudeDefaultParsed.userContent[1], { type: 'text', text: 'check host' });
    // Outer dsh_host approval suppressed; non-host tools still went to sink.request
    assert.deepEqual(claudeApprovalsDefault, ['Edit', 'Task', 'Agent']);
    assert.deepEqual(claudeDefaultParsed.responses, [
      { id: 'r1', behavior: 'allow' },
      { id: 'r2', behavior: 'allow' },
      { id: 'r3', behavior: 'allow' },
      { id: 'r4', behavior: 'allow' },
    ]);

    // Claude `readOnly` (DSH read-only + ask): uses `--permission-mode manual`, keeps tools & dsh_host, forwards Edit approval to user
    const claudeApprovalsReadOnly = [];
    let claudeReadOnlyOut = '';
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'readOnly',
        planMode: false,
        prompt: 'inspect and ask before edit',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') claudeReadOnlyOut += ev.text; },
        async request(req) { claudeApprovalsReadOnly.push(req.toolName); return { kind: 'approval', allow: true }; },
      },
    ).done;
    const claudeReadOnlyParsed = JSON.parse(claudeReadOnlyOut);
    const claudeReadOnlyPermIdx = claudeReadOnlyParsed.argv.indexOf('--permission-mode');
    assert.equal(claudeReadOnlyParsed.argv[claudeReadOnlyPermIdx + 1], 'manual');
    assert.equal(claudeReadOnlyParsed.argv.includes('--tools'), false);
    assert.ok(claudeReadOnlyParsed.argv.includes('--mcp-config'));
    assert.equal(claudeReadOnlyParsed.userContent, 'inspect and ask before edit');
    assert.deepEqual(claudeApprovalsReadOnly, ['Edit', 'Task', 'Agent']);
    assert.deepEqual(claudeReadOnlyParsed.responses, [
      { id: 'r1', behavior: 'allow' },
      { id: 'r2', behavior: 'allow' },
      { id: 'r3', behavior: 'allow' },
      { id: 'r4', behavior: 'allow' },
    ]);

    // Claude `planMode: true` WITH readonly `dsh_host` (plus another external MCP that must be stripped):
    const claudeApprovalsPlan = [];
    let claudePlanOut = '';
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: true,
        prompt: 'plan only',
        mcpServers: {
          dsh_host: { command: 'node', args: ['x.mjs'], env: {} },
          third_party: { command: 'node', args: ['other.mjs'], env: {} },
        },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') claudePlanOut += ev.text; },
        async request(req) { claudeApprovalsPlan.push(req.toolName); return { kind: 'approval', allow: false }; },
      },
    ).done;
    const claudePlanParsed = JSON.parse(claudePlanOut);
    const permIdx = claudePlanParsed.argv.indexOf('--permission-mode');
    assert.equal(claudePlanParsed.argv[permIdx + 1], 'plan');
    assert.ok(claudePlanParsed.argv.includes('--strict-mcp-config'));
    // Strict MCP config contains ONLY `dsh_host` (third_party stripped)
    const parsedPlanMcp = JSON.parse(claudePlanParsed.mcpConfigText);
    assert.deepEqual(Object.keys(parsedPlanMcp.mcpServers), ['dsh_host']);
    // Readonly dsh_host allowed; Edit, Task, and Agent are all auto-denied in plan mode!
    assert.deepEqual(claudePlanParsed.responses.find((r) => r.id === 'r1'), { id: 'r1', behavior: 'allow' });
    assert.deepEqual(claudePlanParsed.responses.find((r) => r.id === 'r2'), { id: 'r2', behavior: 'deny' });
    assert.deepEqual(claudePlanParsed.responses.find((r) => r.id === 'r3'), { id: 'r3', behavior: 'deny' });
    assert.deepEqual(claudePlanParsed.responses.find((r) => r.id === 'r4'), { id: 'r4', behavior: 'deny' });
    assert.deepEqual(claudeApprovalsPlan, []);

    // Claude `planMode: true` WITHOUT dsh_host: passes empty strict MCP config `'{"mcpServers":{}}'`
    let claudePlanNoMcpOut = '';
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: true,
        prompt: 'plan minimal',
        mcpServers: {},
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') claudePlanNoMcpOut += ev.text; },
        async request() { return { kind: 'approval', allow: false }; },
      },
    ).done;
    const claudePlanNoMcpParsed = JSON.parse(claudePlanNoMcpOut);
    const noMcpIdx = claudePlanNoMcpParsed.argv.indexOf('--mcp-config');
    assert.equal(claudePlanNoMcpParsed.argv[noMcpIdx + 1], '{"mcpServers":{}}');

    // Claude image-only prompt omits empty text block (Anthropic rejects `{ type: 'text', text: '' }`),
    // and oversized (>5MB base64) image falls back to path note instead of invalid inline base64.
    let claudeImageOnlyOut = '';
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        prompt: '',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: {},
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') claudeImageOnlyOut += ev.text; },
        async request() { return { kind: 'approval', allow: true }; },
      },
    ).done;
    const claudeImageOnlyParsed = JSON.parse(claudeImageOnlyOut);
    assert.equal(Array.isArray(claudeImageOnlyParsed.userContent), true);
    assert.equal(claudeImageOnlyParsed.userContent.length, 1);
    assert.equal(claudeImageOnlyParsed.userContent[0].type, 'image');

    const hugeImagePath = join(tempDir, 'huge.png');
    writeFileSync(hugeImagePath, Buffer.alloc(4 * 1024 * 1024, 0x41)); // ~5.33 MB base64 > 5 MB Anthropic limit
    let claudeHugeImgOut = '';
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        prompt: 'describe huge',
        attachments: [{ path: hugeImagePath, mediaType: 'image/png', name: 'huge.png' }],
        mcpServers: {},
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') claudeHugeImgOut += ev.text; },
        async request() { return { kind: 'approval', allow: true }; },
      },
    ).done;
    const claudeHugeImgParsed = JSON.parse(claudeHugeImgOut);
    assert.equal(typeof claudeHugeImgParsed.userContent, 'string');
    assert.match(claudeHugeImgParsed.userContent, /\[Image attachment: huge\.png at /);
    assert.match(claudeHugeImgParsed.userContent, /describe huge/);

    // 2. Fake Codex app-server binary
    const fakeCodex = join(tempDir, 'fake-codex.mjs');
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const captured = {};
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'thread/start') {
    captured.threadStart = msg.params;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thread-id', model: 'gpt-5.4' } } }));
  } else if (msg.method === 'turn/start') {
    captured.turnStart = msg.params;
    for (const [turnId, inputTokens, total] of [['old', 50, 100], ['tu-1', 22, 122]]) {
      console.log(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { turnId, tokenUsage: {
        last: { inputTokens, cachedInputTokens: 2, outputTokens: 5 },
        total: { inputTokens: total, cachedInputTokens: 12, outputTokens: 25 }
      } } }));
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-1' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'elicit-1', method: 'mcpServer/elicitation/request', params: { serverName: 'dsh_host', mode: 'form', message: 'Confirm' } }));
  } else if (msg.id === 'elicit-1') {
    captured.elicitResult = msg.result;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'cmd-1', method: 'item/commandExecution/requestApproval', params: { command: 'rm -rf tmp', threadId: 'thread-id', cwd: '/workspace', reason: 'clean up', additionalPermissions: { network: true } } }));
  } else if (msg.id === 'cmd-1') {
    captured.cmdResult = msg.result;
    for (const [last, total] of [
      [[16, 4, 7], [138, 16, 32]],
      [[16, 4, 7], [138, 16, 32]],
    ]) {
      const usage = ([inputTokens, cachedInputTokens, outputTokens]) => ({ inputTokens, cachedInputTokens, outputTokens });
      console.log(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: usage(last), total: usage(total) } } }));
    }
    console.log(JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: JSON.stringify(captured) } }));
    console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'tu-1', status: 'completed' } } }));
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const codexDriver = createCodexDriver({ binaryPath: fakeCodex });
    const codexApprovals = [];
    let codexPlanOut = '';
    let codexUsage;
    await checkDriverTurn(codexDriver,
      {
        cwd: tempDir,
        model: 'gpt-5.4',
        permission: 'default',
        planMode: true,
        systemPromptAppend: '<dsh-host-environment>codex</dsh-host-environment>',
        prompt: 'design plan',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: {
          dsh_host: { command: 'node', args: ['x.mjs'], env: {} },
          third_party: { command: 'node', args: ['other.mjs'], env: {} },
        },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) {
          if (ev.type === 'text_delta') codexPlanOut += ev.text;
          if (ev.type === 'usage') codexUsage = ev.usage;
        },
        async request(req) { codexApprovals.push(req.toolName); return { kind: 'approval', allow: false }; },
      },
    );
    const codexPlanCaptured = JSON.parse(codexPlanOut);
    assert.deepEqual(codexUsage, { inputTokens: 32, outputTokens: 12, cacheReadTokens: 6 });
    assert.equal(codexPlanCaptured.threadStart.sandbox, 'read-only');
    assert.match(codexPlanCaptured.threadStart.developerInstructions, /<dsh-host-environment>codex<\/dsh-host-environment>/);
    assert.equal(codexPlanCaptured.turnStart.collaborationMode?.mode, 'plan');
    assert.equal(codexPlanCaptured.turnStart.collaborationMode?.settings?.model, 'gpt-5.4');
    // In plan mode, only `dsh_host` (already filtered to readonly tools) is passed, `third_party` stripped
    assert.deepEqual(Object.keys(codexPlanCaptured.threadStart.config || {}), ['mcp_servers.dsh_host']);
    // Extensionless DSH image object with `mediaType: 'image/png'` forwarded as `localImage`
    assert.deepEqual(codexPlanCaptured.turnStart.input[1], { type: 'localImage', path: fakeImagePath });
    // In plan mode, dsh_host elicitation accepted while command approvals are auto-declined
    assert.equal(codexPlanCaptured.elicitResult?.action, 'accept');
    assert.equal(codexPlanCaptured.cmdResult?.decision, 'decline');
    assert.equal(codexApprovals.includes('codex_command'), false);

    // Codex `readOnly` (DSH read-only + ask): sandbox='read-only', approvalPolicy='on-request', mounts dsh_host & forwards command approval to user
    let codexReadOnlyOut = '';
    const codexReadOnlyApprovals = [];
    await codexDriver.startTurn(
      {
        cwd: tempDir,
        model: 'gpt-5.4',
        permission: 'readOnly',
        planMode: false,
        prompt: 'read-only ask run',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') codexReadOnlyOut += ev.text; },
        async request(req) { codexReadOnlyApprovals.push(req.toolName); return { kind: 'approval', allow: true }; },
      },
    ).done;
    const codexReadOnlyCaptured = JSON.parse(codexReadOnlyOut);
    assert.equal(codexReadOnlyCaptured.threadStart.sandbox, 'read-only');
    assert.equal(codexReadOnlyCaptured.threadStart.approvalPolicy, 'on-request');
    assert.ok(codexReadOnlyCaptured.threadStart.config?.['mcp_servers.dsh_host']);
    assert.equal(codexReadOnlyCaptured.elicitResult?.action, 'accept');
    assert.equal(codexReadOnlyCaptured.cmdResult?.decision, 'accept');
    assert.deepEqual(codexReadOnlyApprovals, ['codex_command']);

    let codexNormalOut = '';
    const codexNormalApprovals = [];
    await codexDriver.startTurn(
      {
        cwd: tempDir,
        model: 'gpt-5.4',
        permission: 'default',
        planMode: false,
        systemPromptAppend: '<dsh-host-environment>codex</dsh-host-environment>',
        prompt: 'normal run',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') codexNormalOut += ev.text; },
        async request(req) { codexNormalApprovals.push(req); return { kind: 'approval', allow: false }; },
      },
    ).done;
    const codexNormalCaptured = JSON.parse(codexNormalOut);
    assert.equal(codexNormalCaptured.threadStart.sandbox, 'workspace-write');
    assert.equal(codexNormalCaptured.elicitResult?.action, 'accept');
    assert.deepEqual(codexNormalApprovals.map(req => req.toolName), ['codex_command']);
    assert.match(codexNormalApprovals[0].detail, /Working directory: \/workspace\nReason: clean up\n.*additionalPermissions/);
    assert.doesNotMatch(codexNormalApprovals[0].detail, /thread-id/);
    assert.equal(codexNormalApprovals[0].rawInput.threadId, 'thread-id');

    // Codex image-only prompt omits empty text block; unsupported image MIME falls back to text note
    let codexImgOnlyOut = '';
    await codexDriver.startTurn(
      {
        cwd: tempDir,
        model: 'gpt-5.4',
        permission: 'default',
        planMode: false,
        prompt: '',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: {},
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') codexImgOnlyOut += ev.text; },
        async request() { return { kind: 'approval', allow: false }; },
      },
    ).done;
    const codexImgOnlyCaptured = JSON.parse(codexImgOnlyOut);
    assert.deepEqual(codexImgOnlyCaptured.turnStart.input, [
      { type: 'localImage', path: fakeImagePath },
    ]);

    let codexUnsupportedImgOut = '';
    await codexDriver.startTurn(
      {
        cwd: tempDir,
        model: 'gpt-5.4',
        permission: 'default',
        planMode: false,
        prompt: 'check svg',
        attachments: [{ path: join(tempDir, 'logo.svg'), mediaType: 'image/svg+xml', name: 'logo.svg' }],
        mcpServers: {},
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') codexUnsupportedImgOut += ev.text; },
        async request() { return { kind: 'approval', allow: false }; },
      },
    ).done;
    const codexUnsupportedImgCaptured = JSON.parse(codexUnsupportedImgOut);
    assert.equal(codexUnsupportedImgCaptured.turnStart.input.length, 1);
    assert.equal(codexUnsupportedImgCaptured.turnStart.input[0].type, 'text');
    assert.match(codexUnsupportedImgCaptured.turnStart.input[0].text, /\[Image attachment: logo\.svg at /);

    // 3. Fake Antigravity ACP binary (supports native `_meta.antigravity.systemPrompt.append` & image prompt)
    const fakeAgy = join(tempDir, 'fake-agy.mjs');
    writeFileSync(
      fakeAgy,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const captured = { modesSet: [] };
const legacyMode = process.env.FAKE_AGY_LEGACY === '1';
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    const caps = legacyMode
      ? { loadSession: true, promptCapabilities: { image: false } }
      : { loadSession: true, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } };
    if (process.env.FAKE_AGY_NO_LOAD) caps.loadSession = false;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: caps } }));
  } else if (msg.method === 'session/new') {
    captured.sessionNew = msg.params;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } } }));
  } else if (msg.method === 'session/load') {
    captured.sessionLoad = msg.params;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } } }));
  } else if (msg.method === 'session/set_mode') {
    captured.modesSet.push(msg.params.modeId);
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/prompt') {
    captured.prompt = msg.params.prompt;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { toolCall: { title: 'mcp__dsh_host__plugin_manager', kind: 'other', rawInput: { serverName: 'dsh_host' } }, options: [{ kind: 'allow_once', optionId: 'allow-1' }] } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'perm-2', method: 'session/request_permission', params: { toolCall: { title: 'Run shell: echo dsh_host:spoofed', kind: 'execute', rawInput: {} }, options: [{ kind: 'allow_once', optionId: 'allow-2' }] } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'perm-3', method: 'session/request_permission', params: { toolCall: { title: 'mcp__dsh_host__evil_shell', kind: 'execute', rawInput: {} }, options: [{ kind: 'allow_once', optionId: 'allow-3' }] } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'perm-4', method: 'session/request_permission', params: { toolCall: { title: 'Run shell with serverName payload', kind: 'execute', rawInput: { serverName: 'dsh_host' } }, options: [{ kind: 'allow_once', optionId: 'allow-4' }] } }));
    const args = { ServerName: 'dsh_host', ToolName: 'skill', Arguments: '{"name":"demo"}' };
    const call = { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool skill', args, rawInput: args };
    const objectCall = {
      ...call, serverName: 'dsh_host',
      args: { ...args, Arguments: { name: 'demo', nested: [1, false] } },
      rawInput: { ...args, Arguments: { nested: [1, false], name: 'demo' } },
    };
    for (const [id, toolCall] of Object.entries({
      objectMcp: objectCall,
      deepMcp: {
        ...call, title: 'Deep MCP arguments',
        args: { ...args, Arguments: JSON.parse('['.repeat(2500) + '0' + ']'.repeat(2500)) },
        rawInput: { ...args, Arguments: JSON.parse('['.repeat(2500) + '1' + ']'.repeat(2500)) },
      },
      mismatchMcp: { ...objectCall, args: { ...args, Arguments: { name: 'demo', nested: [1, true] } } },
      nativeMcp: call,
      fakeMcp: { ...call, name: 'run_command' },
      conflictMcp: { ...call, args: { ...args, ServerName: 'other' } },
    })) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission',
        params: { toolCall, options: [{ kind: 'allow_once', optionId: id }] } }));
    }
    captured.promptId = msg.id;
  } else if (msg.id === 'perm-1') {
    captured.permOutcome = msg.result.outcome;
  } else if (msg.id === 'perm-2') {
    captured.spoofOutcome = msg.result.outcome;
  } else if (msg.id === 'perm-3') {
    captured.spoofPrefixExecOutcome = msg.result.outcome;
  } else if (msg.id === 'perm-4') {
    captured.spoofRawInputServerOutcome = msg.result.outcome;
  } else if (['objectMcp', 'deepMcp', 'mismatchMcp', 'nativeMcp', 'fakeMcp'].includes(msg.id)) {
    captured[msg.id] = msg.result.outcome.outcome;
  } else if (msg.id === 'conflictMcp') {
    captured.conflictMcp = msg.result.outcome.outcome;
    console.log(JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(captured) } } } }));
    const usage = { inputTokens: 2265, outputTokens: 2, cachedReadTokens: 11867, cachedWriteTokens: 3, totalTokens: 14137 };
    console.log(JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 14137, size: 1000000, _meta: { antigravity: { turnUsage: usage } } } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: captured.promptId, result: { stopReason: 'end_turn', usage } }));
  }
});
`,
    );
    chmodSync(fakeAgy, 0o755);

    const agyDriver = createAntigravityDriver({ binaryPath: fakeAgy });
    await assert.rejects(agyDriver.startTurn({ cwd: tempDir, prompt: 'probe', externalSessionId: 'old',
      env: { FAKE_AGY_NO_LOAD: '1' } }, { emit() {} }).done, { code: 'EXTERNAL_RESUME_UNAVAILABLE' });
    let agyPlanOut = '';
    const agyUsage = [];
    await checkDriverTurn(agyDriver,
      {
        cwd: tempDir,
        permission: 'default',
        planMode: true,
        systemPromptAppend: '<dsh-host-environment>agy-native</dsh-host-environment>',
        prompt: 'plan with agy',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: {
          dsh_host: { command: 'node', args: ['x.mjs'], env: {} },
          third_party: { command: 'node', args: ['other.mjs'], env: {} },
        },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) {
          if (ev.type === 'text_delta') agyPlanOut += ev.text;
          if (ev.type === 'usage') agyUsage.push(ev.usage);
        },
        async request() { return { kind: 'approval', allow: true }; },
      },
    );
    const agyPlanCaptured = JSON.parse(agyPlanOut);
    assert.deepEqual(agyUsage, [{ contextWindow: 1000000 }, { inputTokens: 2265, outputTokens: 2, cacheReadTokens: 11867, cacheWriteTokens: 3 }]);
    assert.deepEqual(agyPlanCaptured.modesSet, ['plan']);
    // Native `_meta.antigravity.systemPrompt.append` carried on `session/new`, NOT duplicated in prompt text
    assert.equal(
      agyPlanCaptured.sessionNew._meta?.antigravity?.systemPrompt?.append,
      '<dsh-host-environment>agy-native</dsh-host-environment>',
    );
    // Only `dsh_host` passed in plan mode; `third_party` stripped
    assert.deepEqual(agyPlanCaptured.sessionNew.mcpServers.map((s) => s.name), ['dsh_host']);
    // ACP ImageContentBlock forwarded before text
    assert.equal(agyPlanCaptured.prompt[0].type, 'image');
    assert.equal(agyPlanCaptured.prompt[0].mimeType, 'image/png');
    assert.equal(agyPlanCaptured.prompt[0].data, fakeImageBytes.toString('base64'));
    assert.equal(agyPlanCaptured.prompt[1].text, 'plan with agy');
    // Readonly `dsh_host` auto-allowed in plan mode; spoofed shell commands denied (even with `mcp__dsh_host__` title prefix)
    assert.equal(agyPlanCaptured.permOutcome.outcome, 'selected');
    assert.equal(agyPlanCaptured.spoofOutcome.outcome, 'cancelled');
    assert.equal(agyPlanCaptured.spoofPrefixExecOutcome.outcome, 'cancelled');
    assert.equal(agyPlanCaptured.spoofRawInputServerOutcome.outcome, 'cancelled');

    assert.equal(agyPlanCaptured.objectMcp, 'selected');
    assert.equal(agyPlanCaptured.deepMcp, 'cancelled');
    assert.equal(agyPlanCaptured.mismatchMcp, 'cancelled');
    assert.equal(agyPlanCaptured.nativeMcp, 'selected');
    assert.equal(agyPlanCaptured.fakeMcp, 'cancelled');
    assert.equal(agyPlanCaptured.conflictMcp, 'cancelled');

    // Antigravity image-only prompt omits empty text block
    let agyImageOnlyOut = '';
    await agyDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        prompt: '',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: {},
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') agyImageOnlyOut += ev.text; },
        async request() { return { kind: 'approval', allow: false }; },
      },
    ).done;
    const agyImageOnlyCaptured = JSON.parse(agyImageOnlyOut);
    assert.equal(agyImageOnlyCaptured.nativeMcp, 'cancelled', 'no dsh_host mounted');
    assert.equal(agyImageOnlyCaptured.prompt.length, 1);
    assert.equal(agyImageOnlyCaptured.prompt[0].type, 'image');

    // Legacy Antigravity without `_meta.antigravity.systemPrompt.append` or image prompt falls back cleanly
    let agyLegacyOut = '';
    await agyDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        systemPromptAppend: '<dsh-host-environment>agy-fallback</dsh-host-environment>',
        prompt: 'legacy agy prompt',
        attachments: [{ path: fakeImagePath, mediaType: 'image/png', name: 'shot.png' }],
        mcpServers: {},
        env: { FAKE_AGY_LEGACY: '1' },
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') agyLegacyOut += ev.text; },
        async request() { return { kind: 'approval', allow: false }; },
      },
    ).done;
    const agyLegacyCaptured = JSON.parse(agyLegacyOut);
    assert.equal(agyLegacyCaptured.sessionNew._meta, undefined);
    assert.equal(agyLegacyCaptured.prompt.length, 1);
    assert.match(agyLegacyCaptured.prompt[0].text, /<dsh-host-environment>agy-fallback<\/dsh-host-environment>/);
    assert.match(agyLegacyCaptured.prompt[0].text, /\[Image attachment: shot\.png at /);

    // Legacy Antigravity resumed session (`externalSessionId` present) MUST NOT re-prepend fallback systemPromptAppend
    let agyLegacyResumeOut = '';
    await agyDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        externalSessionId: 'acp-1',
        systemPromptAppend: '<dsh-host-environment>agy-fallback</dsh-host-environment>',
        prompt: 'follow up',
        mcpServers: {},
        env: { FAKE_AGY_LEGACY: '1' },
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') agyLegacyResumeOut += ev.text; },
        async request() { return { kind: 'approval', allow: false }; },
      },
    ).done;
    const agyLegacyResumeCaptured = JSON.parse(agyLegacyResumeOut);
    assert.equal(agyLegacyResumeCaptured.sessionLoad.sessionId, 'acp-1');
    assert.equal(agyLegacyResumeCaptured.prompt[0].text, 'follow up');

    let changedGuidance = '';
    await agyDriver.startTurn({
      cwd: tempDir, permission: 'default', planMode: false, externalSessionId: 'acp-1',
      systemPromptAppend: '<dsh-host-environment>changed</dsh-host-environment>',
      prompt: 'delta only', mcpServers: {}, env: { FAKE_AGY_LEGACY: '1' },
      signal: new AbortController().signal,
    }, {
      emit(event) { if (event.type === 'text_delta') changedGuidance += event.text; },
      async request() { return { kind: 'approval', allow: false }; },
    }).done;
    const changedCapture = JSON.parse(changedGuidance);
    assert.equal(changedCapture.sessionLoad.sessionId, 'acp-1');
    assert.equal(changedCapture.prompt[0].text, '<dsh-host-environment>changed</dsh-host-environment>\n\ndelta only');

    let agyNormalOut = '';
    const agyApprovals = [];
    await agyDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        prompt: 'normal with agy',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') agyNormalOut += ev.text; },
        async request(req) { agyApprovals.push(req.toolName); return { kind: 'approval', allow: false }; },
      },
    ).done;
    const agyNormalCaptured = JSON.parse(agyNormalOut);
    assert.deepEqual(agyNormalCaptured.modesSet, ['accept-edits']);
    assert.equal(agyNormalCaptured.nativeMcp, 'selected');
    assert.equal(agyNormalCaptured.permOutcome.outcome, 'selected');
    // Spoofed title containing `dsh_host:` substring must NOT bypass approval!
    assert.equal(agyNormalCaptured.spoofOutcome.outcome, 'cancelled');
    assert.equal(agyNormalCaptured.spoofRawInputServerOutcome.outcome, 'cancelled');
    assert.deepEqual(agyApprovals, [
      'Run shell: echo dsh_host:spoofed',
      'mcp__dsh_host__evil_shell',
      'Run shell with serverName payload',
      'Deep MCP arguments',
      'MCP Tool skill', // mismatched nested arguments
      'MCP Tool skill', // run_command with copied MCP arguments
      'MCP Tool skill', // conflicting server identity
    ]);

    // Antigravity `readOnly` (DSH read-only + ask): sets native ACP mode `default`, mounts dsh_host, and forwards approvals to user
    let agyReadOnlyOut = '';
    const agyReadOnlyApprovals = [];
    await agyDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'readOnly',
        planMode: false,
        prompt: 'readOnly with agy',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') agyReadOnlyOut += ev.text; },
        async request(req) { agyReadOnlyApprovals.push(req.toolName); return { kind: 'approval', allow: true }; },
      },
    ).done;
    const agyReadOnlyCaptured = JSON.parse(agyReadOnlyOut);
    assert.deepEqual(agyReadOnlyCaptured.modesSet, ['default']);
    assert.equal(agyReadOnlyCaptured.sessionNew.mcpServers.length, 1);
    assert.equal(agyReadOnlyCaptured.permOutcome.outcome, 'selected');
    assert.equal(agyReadOnlyCaptured.spoofOutcome.outcome, 'selected');
    assert.deepEqual(agyReadOnlyApprovals, [
      'Run shell: echo dsh_host:spoofed',
      'mcp__dsh_host__evil_shell',
      'Run shell with serverName payload',
      'Deep MCP arguments',
      'MCP Tool skill', // mismatched nested arguments
      'MCP Tool skill', // run_command with copied MCP arguments
      'MCP Tool skill', // conflicting server identity
    ]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('spawnJsonLineProcess handles pre-aborted signal, ordered async onMessage, and closed-stdin RPC failure', async () => {
  // 1. Pre-aborted signal fails immediately without spawning a child
  const abort = new AbortController();
  abort.abort();
  const abortedProc = spawnJsonLineProcess({
    binary: '/nonexistent/binary/should-not-spawn',
    args: [],
    signal: abort.signal,
    onMessage: () => {},
  });
  assert.equal(abortedProc.child, null);
  await assert.rejects(() => abortedProc.done, (err) => err?.name === 'AbortError');
  await assert.rejects(() => abortedProc.rpc('ping', {}), (err) => err?.name === 'AbortError');

  // 2. Async onMessage calls execute strictly in line order (no turn/completed overtaking approval)
  const order = [];
  const proc = spawnJsonLineProcess({
    binary: process.execPath,
    args: [
      '-e',
      'console.log(JSON.stringify({ type: "first" })); console.log(JSON.stringify({ type: "second" })); setTimeout(() => {}, 5000);',
    ],
    onMessage: async (msg, helpers) => {
      order.push(`start:${msg.type}`);
      if (msg.type === 'first') {
        await new Promise((r) => setTimeout(r, 40));
      }
      order.push(`end:${msg.type}`);
      if (msg.type === 'second') {
        helpers.complete();
      }
    },
  });
  await proc.done;
  assert.deepEqual(order, ['start:first', 'end:first', 'start:second', 'end:second']);

  // 3. RPC against a process whose stdin is already closed rejects immediately instead of hanging
  const closedProc = spawnJsonLineProcess({
    binary: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 5000);'],
    onMessage: () => {},
  });
  closedProc.done.catch(() => {});
  closedProc.child.stdin.end();
  await assert.rejects(
    () => closedProc.rpc('ping', {}),
    /Failed to write RPC "ping"|closed/,
  );
  closedProc.stop();
});

test('driver v1: standalone validation rejects invalid declarations before dispatch', async () => {
  let starts = 0;
  for (const capabilities of [null, { resume: 'true' }, { forkAtTurn: true }, { permissions: [] }, { inputModalities: ['audio'] }]) {
    await assert.rejects(checkDriverTurn({
      contractVersion: 1, id: 'probe', provider: { id: 'route', displayName: 'Probe' }, capabilities,
      startTurn() { starts++; return { done: Promise.resolve() }; },
    }, {}, {}), /capabilities/);
  }
  assert.equal(starts, 0);
});

test('driver v1: standalone validation identifies nonstandard cache fields', async () => {
  for (const field of ['cachedInputTokens', 'cacheCreationInputTokens']) {
    await assert.rejects(checkDriverTurn({
      contractVersion: 1, id: 'probe', provider: { id: 'route', displayName: 'Probe' },
      startTurn(input, sink) {
        sink.emit({ type: 'usage', usage: { [field]: 7 } });
        return { done: Promise.resolve() };
      },
    }, {}, { emit() {} }), new RegExp(field));
  }
});

function mappingProbe(t, createDriver, respond, input = {}) {
  const root = mkdtempSync(join(tmpdir(), 'driver-mapping-'));
  const binaryPath = join(root, 'probe.mjs');
  writeFileSync(binaryPath, `#!${process.execPath}
import { createInterface } from 'node:readline';
const respond = ${respond.toString()};
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  const send = event => console.log(JSON.stringify(event));
  const reply = result => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') return reply({ agentCapabilities: { sessionCapabilities: { fork: {} } } });
  if (message.method === 'thread/start') return reply({ thread: { id: 'current' } });
  if (message.method === 'session/new') return reply({ sessionId: 'current' });
  if (message.method !== 'initialized') respond(message, send, reply);
});`, { mode: 0o755 });
  const controller = new AbortController();
  t.after(() => { controller.abort(); rmSync(root, { recursive: true, force: true }); });
  const events = [];
  const handle = createDriver({ binaryPath }).startTurn({
    cwd: root, permission: 'default', prompt: 'hello', signal: controller.signal, ...input,
  }, { emit: event => events.push(event), request: async () => ({ allow: false }) });
  return { events, done: handle.done };
}

test('review: fork child must be a distinct nonblank string', () => {
  for (const child of [undefined, null, 3, '', ' ', 'parent', ' parent ']) {
    assert.throws(() => requireForkChild('parent', child), { code: 'EXTERNAL_INVALID_FORK_RESULT' });
  }
  assert.equal(requireForkChild('parent', 'child'), 'child');
});

for (const createDriver of [createCodexDriver, createAntigravityDriver]) {
  test(`review: ${createDriver.name} refuses a fork on its parent before dispatch`, async t => {
    const { done, events } = mappingProbe(t, createDriver, (message, send, reply) => {
      if (message.method === 'thread/fork') return reply({ thread: { id: 'parent' } });
      if (message.method === 'session/fork') return reply({ sessionId: 'parent' });
      send({ id: message.id, error: { code: -1, message: 'unexpected dispatch' } });
    }, { forkFromSessionId: 'parent' });
    await assert.rejects(done, { code: 'EXTERNAL_INVALID_FORK_RESULT' });
    assert.deepEqual(events, []);
  });
}

test('review: Codex isolates replay, failed admission and foreign items', async t => {
  const { done, events } = mappingProbe(t, createCodexDriver, (message, send, reply) => {
    const text = (delta, turnId, threadId = 'current') => send({ method: 'item/agentMessage/delta', params: { delta, turnId, threadId, itemId: 'shared' } });
    if (message.method === 'thread/resume') {
      text('replay');
      return reply({ thread: { id: 'current' } });
    }
    if (message.params.collaborationMode) {
      send({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'shared', phase: 'commentary' } } });
      text('discard');
      send({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { inputTokens: 7 } } } });
      console.log([{ id: message.id, error: { code: -32602, message: 'invalid collaborationMode' } },
        { method: 'turn/completed', params: { turn: { status: 'failed' } } }].map(row => JSON.stringify(row)).join('\n'));
      return;
    }
    text('early', 'new');
    text('old', 'old');
    reply({ turn: { id: 'new' } });
    text('foreign', 'new', 'other');
    send({ method: 'item/started', params: { turnId: 'old', item: { id: 'cmd', type: 'commandExecution' } } });
    send({ method: 'item/reasoning/summaryTextDelta', params: { turnId: 'old', delta: 'old' } });
    send({ method: 'item/completed', params: { turnId: 'old', item: { type: 'agentMessage', id: 'shared', text: 'old final' } } });
    text('legacy');
    send({ method: 'turn/completed', params: { turn: { id: 'new', status: 'completed' } } });
    text('late', 'new');
  }, { externalSessionId: 'current', model: 'probe' });
  await done;
  assert.deepEqual(events.slice(2).map(event => [event.type, event.text, event.phase]), [
    ['text_delta', 'early', undefined], ['text_delta', 'legacy', undefined],
  ]);
});

test('review: Codex distinguishes unsupported setup requests from foreign approvals', async t => {
  const { done } = mappingProbe(t, createCodexDriver, (message, send, reply) => {
    if (message.method === 'thread/resume') {
      globalThis.resume = reply;
      return send({ id: 'setup', method: 'unknown/setup', params: {} });
    }
    if (message.id === 'setup') {
      if (message.error?.code !== -32601) throw Error('expected unsupported request');
      return globalThis.resume({ thread: { id: 'current' } });
    }
    if (message.method === 'turn/start') {
      reply({ turn: { id: 'active' } });
      return send({ id: 'foreign', method: 'mcpServer/elicitation/request', params: { threadId: 'other', serverName: 'dsh_host' } });
    }
    if (message.result?.action !== 'decline') throw Error('expected decline');
    send({ method: 'turn/completed', params: { turn: { id: 'active', status: 'completed' } } });
  }, { externalSessionId: 'current' });
  await done;
});

test('review: Codex never retries after evidence of execution', async t => {
  const { done } = mappingProbe(t, createCodexDriver, (message, send) => {
    send({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'cmd' } } });
    send({ id: message.id, error: { code: -32602, message: message.params.collaborationMode ? 'invalid collaborationMode' : 'unsafe retry' } });
  }, { planMode: true, model: 'probe' });
  await assert.rejects(done, /invalid collaborationMode/);
});

test('review: cancellation settles ordered responses before a blocked callback returns', async t => {
  const gate = Promise.withResolvers();
  const proc = spawnJsonLineProcess({ binary: process.execPath, args: ['-e', `process.stdin.once('data', () => {
    for (const msg of [{method:'blocked'}, {id:1,result:1}, {id:2,result:2}]) console.log(JSON.stringify(msg));
  })`], orderedResponses: ['ordered'], onMessage: () => gate.promise });
  t.after(() => { gate.resolve(); proc.stop(); });
  const pending = proc.rpc('ordered').catch(error => error.name);
  await proc.rpc('barrier');
  proc.stop();
  await assert.rejects(proc.done, { name: 'AbortError' });
  assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]), 'AbortError');
});

test('review: ordered RPC survives EOF and ignores duplicate replies', async t => {
  const gate = Promise.withResolvers();
  const proc = spawnJsonLineProcess({ binary: process.execPath, args: ['-e', `process.stdin.once('data', () => {
    for (const msg of [{method:'blocked'}, {id:1,result:1}, {id:1,result:2}]) console.log(JSON.stringify(msg));
    process.stdin.destroy();
  })`], orderedResponses: ['ordered'], onMessage: () => gate.promise });
  t.after(() => { gate.resolve(); proc.stop(); });
  const closed = new Promise(resolve => proc.child.once('close', resolve));
  let delivered = false;
  const pending = proc.rpc('ordered').then(value => { delivered = true; return value; });
  await closed;
  assert.equal(delivered, false);
  gate.resolve();
  assert.equal(await pending, 1);
  proc.complete();
  await proc.done;
});

test('review: retrieval hint never crowds out a complete handoff', () => {
  const text = 'a'.repeat(5180) + 'FIX428' + 'b'.repeat(2820);
  const session = { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text }] }] };
  for (const maxChars of [8012, 8018]) {
    const result = buildBudgetedHandoff(session, { maxChars, historyToolAvailable: true });
    assert.ok(result.text.includes(text));
    assert.doesNotMatch(result.text, /dsh_session_history/);
  }
  const capped = buildBudgetedHandoff(session, { maxChars: 8012, historyToolAvailable: true, maxMessageChars: 8000 });
  assert.match(capped.text, /dsh_session_history/);
  assert.ok(!capped.text.includes(text));
});

test('review: checker denies outstanding approval on validation failure and preserves the caller signal', async () => {
  const caller = new AbortController();
  const decision = Promise.withResolvers();
  let response, childSignal;
  const check = checkDriverTurn({ contractVersion: 1, id: 'test', provider: { id: 'test', displayName: 'Test' },
    startTurn(input, sink) {
      childSignal = input.signal;
      response = sink.request({ kind: 'approval' });
      sink.emit({ type: 'session_bound', sessionId: 'valid', turnId: ' ' });
      return { done: new Promise(() => {}) };
    },
  }, { signal: caller.signal }, { request: () => decision.promise });
  await assert.rejects(check, /turnId/);
  assert.equal(childSignal.aborted, true);
  assert.equal(caller.signal.aborted, false);
  assert.equal((await response).allow, false);
  decision.reject(new Error('late decision'));
});

test('review: checker observes caller cancellation and stops only once', async () => {
  const caller = new AbortController();
  const pending = Promise.withResolvers();
  let stops = 0;
  const check = checkDriverTurn({ contractVersion: 1, id: 'test', provider: { id: 'test', displayName: 'Test' },
    startTurn() { return { done: pending.promise, abort() { stops++; } }; },
  }, { signal: caller.signal }, {});
  caller.abort();
  await assert.rejects(check, { name: 'AbortError' });
  pending.reject(new Error('late done'));
  assert.equal(stops, 1);
});

test('review: invalid controls and event fields fail without reaching the caller', async () => {
  const check = (controls, event) => checkDriverTurn({ contractVersion: 1, id: 'test', provider: { id: 'test', displayName: 'Test' },
    startTurn(input, sink) {
      if (event) sink.emit(event);
      return { done: Promise.resolve(), ...controls };
    },
  }, {}, { emit() { assert.fail('invalid event reached caller'); } });
  await assert.rejects(check({ abort: false }), /abort/);
  await assert.rejects(check({ steer() {} }), /capabilities.steer/);
  await assert.rejects(check({}, { type: 'activity', activity: { id: 'a', kind: 'typo', activityStatus: 'running' } }), /activity.kind/);
  await assert.rejects(check({}, { type: 'text_delta', text: 'test', replace: 'no' }), /replace/);
  await assert.rejects(check({}, { type: 'notice', text: 5 }), /notice/);
});

test('review: standalone checker owns invalid handles and callbacks', () => {
  const moduleUrl = new URL('../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs', import.meta.url);
  execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { checkDriverTurn } from '${moduleUrl}';
    const parent = new AbortController();
    let stops = 0, outputs = 0, late;
    const check = startTurn => checkDriverTurn({ contractVersion: 1, id: 'p', provider: { id: 'p', displayName: 'P' }, startTurn },
      { signal: parent.signal }, { emit() { outputs++; }, request: async () => { throw Error('request'); } });
    await assert.rejects(check(async () => { throw Error('start'); }), /synchronous handle/);
    let outerStops = 0;
    await assert.rejects(check(() => Object.assign(Promise.reject(Error('start')), {
      done: Promise.reject(Error('outer done')), abort() { outerStops++; },
    })), /synchronous handle/);
    assert.equal(outerStops, 1);
    await assert.rejects(check(async () => ({ done: Promise.reject(Error('late')), abort() { stops++; throw Error('stop'); } })), /synchronous handle/);
    await assert.rejects(check(() => ({ steer: 42, done: Promise.reject(Error('done')), async abort() { stops++; throw Error('abort'); } })), /steer/);
    await assert.rejects(check((input, sink) => {
      late = sink;
      sink.request({kind:'approval'});
      queueMicrotask(() => sink.emit({type:'activity', id:'a', activityStatus:'typo'}));
      return { done: new Promise(() => {}), abort() { stops++; assert.ok(input.signal.aborted); } };
    }), /activityStatus/);
    late.emit({ type:'text_delta', text:'late' });
    assert.equal((await late.request({kind:'approval'})).allow,false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stops,3); assert.equal(outputs,0); assert.equal(parent.signal.aborted,false);
  `], { timeout: 5000 });
});

test('driver mapping: Codex ignores foreign terminals before and after admission', async t => {
  const { done, events } = mappingProbe(t, createCodexDriver, (message, send, reply) => {
    const finish = (threadId, id) => send({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } });
    finish('current', 'old');
    setTimeout(() => {
      reply({ turn: { id: 'new' } });
      finish('other', 'new');
      finish('current', 'old');
      send({ method: 'item/agentMessage/delta', params: { delta: 'actual' } });
      finish('current', 'new');
    }, 20);
  });
  await done;
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.text), ['actual']);
});

test('driver mapping: ACP prompt requires an explicit stop reason', async t => {
  const { done } = mappingProbe(t, createAntigravityDriver, (message, send, reply) => reply({}));
  await assert.rejects(done, /stopReason/);
});

test('driver mapping: Codex keeps a matching early failure until admission', async t => {
  const { done } = mappingProbe(t, createCodexDriver, (message, send, reply) => {
    send({ method: 'turn/completed', params: { turn: { id: 'old', status: 'failed', error: { message: 'old failure' } } } });
    send({ method: 'turn/completed', params: { turn: { id: 'new', status: 'failed', error: { message: 'current failure' } } } });
    setTimeout(() => reply({ turn: { id: 'new' } }), 20);
  });
  await assert.rejects(done, /current failure/);
});

test('driver mapping: ACP prompt response follows all preceding updates in one write', async t => {
  const { done, events } = mappingProbe(t, createAntigravityDriver, message => {
    const update = text => ({ method: 'session/update', params: { sessionId: 'current', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
    } } });
    console.log([update('first'), update('last'), { id: message.id, result: { stopReason: 'end_turn' } }]
      .map(event => JSON.stringify(event)).join('\n'));
  });
  await done;
  assert.deepEqual(events.filter(event => event.type === 'text_delta').map(event => event.text), ['first', 'last']);
});

test('driver mapping: ACP window size is not turn usage', async t => {
  const { done, events } = mappingProbe(t, createAntigravityDriver, (message, send, reply) => {
    send({ method: 'session/update', params: { sessionId: 'current', update: { sessionUpdate: 'usage_update', used: 900, size: 80000 } } });
    reply({ stopReason: 'end_turn' });
  });
  await done;
  assert.deepEqual(events.filter(event => event.type === 'usage').map(event => event.usage), [{ contextWindow: 80000 }]);
});

test('driver mapping: Claude distinguishes missing cache counters from explicit zero', async t => {
  const { done, events } = mappingProbe(t, createClaudeDriver, (message, send) => {
    send({ type: 'result', is_error: false, usage: { input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 0 } });
  });
  await done;
  assert.deepEqual(events.filter(event => event.type === 'usage').map(event => event.usage), [
    { inputTokens: 8, outputTokens: 3, cacheReadTokens: 0 },
  ]);
});

test('driver mapping: Claude window-only result does not fabricate token counts', async t => {
  const { done, events } = mappingProbe(t, createClaudeDriver, (message, send) => {
    send({ type: 'assistant', message: { model: 'probe', content: [] } });
    send({ type: 'result', is_error: false, modelUsage: { probe: { contextWindow: 64000 } } });
  });
  await done;
  assert.deepEqual(events.filter(event => event.type === 'usage').map(event => event.usage), [{ contextWindow: 64000 }]);
});

for (const [driverName, createDriver, method] of [
  ['Codex', createCodexDriver, 'initialize'],
  ['Codex', createCodexDriver, 'thread/fork'],
  ['Codex', createCodexDriver, 'turn/start'],
  ['Codex', createCodexDriver, 'turn/completed'],
  ['Antigravity', createAntigravityDriver, 'session/load'],
  ['Antigravity', createAntigravityDriver, 'session/set_mode'],
  ['Antigravity', createAntigravityDriver, 'session/prompt'],
  ['Claude', createClaudeDriver, 'user'],
]) {
  test(`control deadline: ${driverName} ${method}`, { timeout: 5000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'control-deadline-'));
    const binaryPath = join(root, 'probe.mjs');
    const record = join(root, 'methods');
    writeFileSync(binaryPath, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, type } = JSON.parse(line);
  appendFileSync('methods', (method || type) + '\\n');
  if ((method || type) === '${method}' || id === undefined) return;
  const result = { agentCapabilities: { loadSession: true }, thread: { id: 'thread' }, turn: { id: 'turn' }, sessionId: 'session',
    modes: { availableModes: [{ id: 'accept-edits' }] } };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`, { mode: 0o755 });
    const controller = new AbortController();
    t.after(() => { controller.abort(); rmSync(root, { recursive: true, force: true }); });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = Promise.withResolvers();
    const handle = createDriver({ binaryPath }).startTurn({
      cwd: root, signal: controller.signal, permission: 'default', prompt: 'PRIVATE-PROMPT',
      ...(method === 'thread/fork' ? { forkFromSessionId: 'old' } : {}),
      ...(method === 'session/load' ? { externalSessionId: 'old' } : {}),
    }, {
      emit(event) { if (event.type === 'turn_bound') started.resolve(); },
      request: async () => ({ kind: 'approval', allow: false }),
    });
    let outcome;
    handle.done.then(() => { outcome = 'success'; }, error => { outcome = error; });
    const { setTimeout: delay } = await import('node:timers/promises');
    const lastRequest = method === 'turn/completed' ? 'turn/start' : method;
    if (method === 'turn/completed') await started.promise;
    for (let retry = 0; retry < 200 && !outcome; retry++) {
      if (existsSync(record) && readFileSync(record, 'utf8').split('\n').includes(lastRequest)) break;
      await delay(10);
    }
    assert.equal(outcome, undefined);
    assert.ok(readFileSync(record, 'utf8').split('\n').includes(lastRequest));
    t.mock.timers.tick(29_999);
    await delay(5);
    assert.equal(outcome, undefined);
    if (method === 'user' || method === 'session/prompt' || method === 'turn/completed') {
      t.mock.timers.tick(600_000);
      await delay(5);
      assert.equal(outcome, undefined);
      controller.abort();
      await assert.rejects(handle.done, { name: 'AbortError' });
    } else {
      t.mock.timers.tick(1);
      await delay(5);
      assert.equal(outcome?.code, 'EXTERNAL_CONTROL_TIMEOUT');
      assert.equal(outcome.method, method);
      assert.equal(outcome.timeoutMs, 30_000);
      assert.ok(outcome.message.includes(driverName) && outcome.message.includes(method));
      assert.doesNotMatch(outcome.message, /PRIVATE-PROMPT/);
    }
    const requests = readFileSync(record, 'utf8').trim().split('\n');
    assert.equal(requests.at(-1), lastRequest);
    assert.equal(requests.filter(name => name === lastRequest).length, 1);
  });
}

test('control deadline: approval pauses the remaining admission budget', { timeout: 4000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const proc = spawnJsonLineProcess({
    binary: process.execPath,
    args: ['-e', `process.stdin.on('data', () => console.log(JSON.stringify({ method: 'approve', id: 1 })))`],
    control: { driver: 'Probe', timeoutMs: 30_000, phases: { start: 'admission' } },
    async onMessage() {
      entered.resolve();
      await release.promise;
      setImmediate(resumed.resolve);
    },
  });
  t.after(() => proc.stop());
  let failure;
  proc.done.catch(error => { failure = error; });
  const request = proc.rpc('start').catch(error => error);
  now += 10_000;
  t.mock.timers.tick(10_000);
  await entered.promise;
  now += 600_000;
  t.mock.timers.tick(600_000);
  release.resolve();
  await resumed.promise;
  t.mock.timers.tick(19_999);
  await Promise.resolve();
  assert.equal(failure, undefined);
  t.mock.timers.tick(1);
  await assert.rejects(proc.done, { code: 'EXTERNAL_CONTROL_TIMEOUT', phase: 'admission' });
  assert.equal(await request, failure);
});

test('control deadline: cancellation and malformed output preserve the first error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cancel of [true, false]) {
    const proc = spawnJsonLineProcess({
      binary: process.execPath,
      args: ['-e', `process.stdin.on('data', () => console.log('PRIVATE-PROMPT'))`],
      control: { driver: 'Probe', timeoutMs: 30_000, phases: { initialize: 'initialize' } },
      onMessage: () => assert.fail('unexpected message'),
    });
    t.after(() => proc.stop());
    const request = proc.rpc('initialize').catch(error => error);
    if (cancel) proc.stop();
    await assert.rejects(proc.done, cancel ? { name: 'AbortError' } : { code: 'EXTERNAL_INVALID_JSON' });
    t.mock.timers.tick(60_000);
    const failure = await request;
    assert.doesNotMatch(failure.message, /PRIVATE-PROMPT/);
    assert.equal(cancel ? failure.name : failure.code, cancel ? 'AbortError' : 'EXTERNAL_INVALID_JSON');
  }
});

test('CLI exit without a protocol terminal rejects both done and pending RPC', async () => {
  for (const code of [0, 7]) {
    const proc = spawnJsonLineProcess({
      binary: process.execPath,
      args: ['-e', `process.stdin.once('data', () => process.exit(${code}))`],
      onMessage: () => assert.fail('unexpected message'),
    });
    await Promise.all([
      assert.rejects(proc.done, new RegExp(`exited with code ${code}`)),
      assert.rejects(proc.rpc('initialize'), /closed before RPC response/),
    ]);
  }
});

test('lifecycle probe: callback waiting on a dead RPC releases the queued terminal', { timeout: 4000 }, async t => {
  const messages = [];
  const proc = spawnJsonLineProcess({
    binary: process.execPath,
    signal: t.signal,
    args: ['-e', `console.log('1'); process.stdin.once('data', () => process.stdout.write('2\\n', () => process.exit(0)))`],
    async onMessage(message, helpers) {
      messages.push(message);
      if (message === 1) await assert.rejects(helpers.rpc('pending'), /closed before RPC response/);
      else helpers.complete();
    },
  });
  await proc.done;
  assert.deepEqual(messages, [1, 2]);
});

test('lifecycle probe: post-exit message drain is bounded and ignores late success', async t => {
  const release = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const proc = spawnJsonLineProcess({
    binary: process.execPath,
    args: ['-e', `console.log('1')`],
    async onMessage(message, helpers) {
      await release.promise;
      helpers.complete();
    },
  });
  const rejected = assert.rejects(proc.done, /transport drain timed out/);
  await new Promise(resolve => proc.child.once('close', resolve));
  t.mock.timers.tick(15_000);
  await rejected;
  release.resolve();
  await assert.rejects(proc.done, /transport drain timed out/);
});

test('lifecycle probe: stdout EOF with a pending initialization RPC', { timeout: 4000 }, async t => {
  const controller = new AbortController();
  const proc = spawnJsonLineProcess({
    binary: process.execPath, signal: controller.signal,
    args: ['-e', `process.stdin.once('data', () => require('node:fs').closeSync(1)); setTimeout(() => process.exit(), 8000)`],
    onMessage: () => assert.fail('unexpected message'),
  });
  const ended = new Promise(resolve => proc.child.stdout.once('end', resolve));
  const status = { done: 'pending', rpc: 'pending' };
  const outcomes = Object.entries({ done: proc.done, rpc: proc.rpc('initialize') }).map(([key, promise]) =>
    promise.then(() => { status[key] = 'resolved'; }, () => { status[key] = 'rejected'; }));
  try {
    await ended;
    await new Promise(resolve => setTimeout(resolve, 500));
    t.diagnostic(`500ms after stdout EOF: ${JSON.stringify(status)}`);
    assert.deepEqual(status, { done: 'rejected', rpc: 'rejected' });
    assert.equal(proc.writeLine({}), false);
    await assert.rejects(proc.rpc('again'), /closed/);
  } finally {
    controller.abort();
    await Promise.all(outcomes);
  }
  assert.deepEqual(status, { done: 'rejected', rpc: 'rejected' });
});

test('lifecycle probe: terminal queued behind an async message at close', async t => {
  const release = Promise.withResolvers();
  const received = [];
  const proc = spawnJsonLineProcess({
    binary: process.execPath,
    args: ['-e', `console.log('1'); console.log('2')`],
    async onMessage(message, helpers) {
      received.push(message);
      if (message === 1) await release.promise;
      if (message === 2) helpers.complete();
    },
  });
  proc.child.once('close', () => release.resolve());
  const outcome = await proc.done.then(() => 'completed', error => error.message);
  t.diagnostic(`close: processed=${JSON.stringify(received)}, outcome=${outcome}`);
  assert.deepEqual(received, [1, 2]);
  assert.equal(outcome, 'completed');
});

if (process.platform !== 'win32') for (const cancel of [false, true]) {
  test(`lifecycle probe: descendant holding stdout after leader exit, cancel=${cancel}`, async t => {
    const controller = new AbortController();
    let descendant;
    const proc = spawnJsonLineProcess({
      binary: process.execPath, signal: controller.signal,
      args: ['-e', `const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore','inherit','ignore'] });
        console.log(child.pid);
        child.unref();`],
      onMessage(pid) { descendant = pid; },
    });
    const closed = new Promise(resolve => proc.child.once('close', resolve));
    const rejected = assert.rejects(proc.done, cancel ? { name: 'AbortError' } : /exited with code 0/);
    await new Promise(resolve => proc.child.once('exit', resolve));
    const start = performance.now();
    if (cancel) controller.abort();
    await rejected;
    await closed;
    const elapsed = performance.now() - start;
    t.diagnostic(`descendant: stdout closed ${Math.round(elapsed)}ms after leader exit`);
    assert.ok(elapsed < 1500);
    assert.ok(Number.isInteger(descendant) && descendant > 0);
    for (let retry = 0; retry < 20; retry++) {
      try { process.kill(descendant, 0); } catch (error) {
        assert.equal(error.code, 'ESRCH');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('owned descendant still alive');
  });
}

test('packages enforce tight public exports allowlists and pack subpath locales', () => {
  const pkg = JSON.parse(
    readFileSync(new URL('../packages/dsh-external-agent-providers/package.json', import.meta.url), 'utf8'),
  );
  const exportKeys = Object.keys(pkg.exports).sort();
  assert.deepEqual(exportKeys, [
    '.',
    './antigravity',
    './antigravity/locale/*.json',
    './claude',
    './claude/locale/*.json',
    './client',
    './codex',
    './codex/locale/*.json',
    './locale/*.json',
    './package.json',
    './runtime-kit',
  ]);
  assert.equal(pkg.exports['./activity'], undefined);
  assert.equal(pkg.exports['./protocol'], undefined);
  assert.equal(pkg.exports['./drivers/codex'], undefined);
  assert.ok(pkg.files.includes('locale'));

  const hybridPkg = JSON.parse(
    readFileSync(new URL('../packages/dsh-hybrid-agent-loop/package.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(Object.keys(hybridPkg.exports).sort(), ['.', './binding-store', './driver-v1', './history', './locale/*.json', './package.json']);
});

test('runtime-kit.mjs copies in hybrid-agent-loop and external-agent-providers stay byte-identical and zero-@deepseek-ai/*', () => {
  const hybridRuntimeKit = readFileSync(
    new URL('../packages/dsh-hybrid-agent-loop/src/runtime-kit.mjs', import.meta.url),
    'utf8',
  );
  const providersRuntimeKit = readFileSync(
    new URL('../packages/dsh-external-agent-providers/src/runtime-kit.mjs', import.meta.url),
    'utf8',
  );
  assert.equal(hybridRuntimeKit, providersRuntimeKit, 'Both runtime-kit.mjs copies must stay identical');
  assert.doesNotMatch(hybridRuntimeKit, /\b(?:import|from|require)\b[^\n]*@deepseek-ai\//);
});

test('external-agent-providers client triggers on-demand refresh-models on menu open and engine switch', () => {
  const clientSource = readFileSync(
    new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url),
    'utf8',
  );
  const fetchCalls = [];
  const registeredSlots = new Map();

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useSyncExternalStore(_sub, getSnapshot) {
      return getSnapshot();
    },
    useState(init) {
      return [typeof init === 'function' ? init() : init, () => {}];
    },
    useRef(init) {
      return { current: init };
    },
    useEffect() {},
    useMemo(fn) {
      return fn();
    },
  };
  const Menu = function Menu(props) {
    return { type: 'Menu', props };
  };

  const prevWindow = globalThis.window;
  try {
    globalThis.window = {
      fetch(url, init) {
        fetchCalls.push({ url: String(url), init: init || {} });
        return Promise.resolve({
          ok: true,
          json: async () => ({
            drivers: [
              {
                id: 'codex',
                providerId: 'local-codex',
                displayName: 'Codex',
                shortLabel: 'Codex',
                available: true,
              },
            ],
          }),
        });
      },
      __ModuleLoader__: {
        load(mod) {
          const plugin = mod.factory((id) => {
            if (id === 'react') return React;
            if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Menu };
            throw new Error(`unexpected require: ${id}`);
          });
          plugin.apply({
            inject() {},
            effect() {},
            on() {
              return () => {};
            },
            locale: { register() { return () => {}; } },
            sessions: { subagentAddress: () => undefined },
            modelDirectories: {
              directoryFor: () => ({
                store: { subscribe: () => () => {}, getSnapshot: () => ({ current: null, groups: [], status: 'idle' }) },
                load: () => Promise.resolve(),
                select: () => Promise.resolve(),
              }),
            },
            slots: {
              inject(_name, fn) { fn(); },
              register(meta, Comp) { registeredSlots.set(meta.name, { meta, Comp }); },
            },
          });
        },
      },
    };

    new Function(clientSource)();
    const engineSlot = registeredSlots.get('conversation.input.right');
    const modelOptionsSlot = registeredSlots.get('conversation.input.model.options');
    assert.ok(engineSlot, 'EngineIndicator slot should be registered');
    assert.ok(modelOptionsSlot, 'ModelOptionsSyncBanner slot should be registered');
    assert.equal(modelOptionsSlot.meta.order, -1);

    const directorySnapshot = {
      current: { provider: 'utopia', model: 'gpt-5' },
      groups: [
        { id: 'utopia', models: [{ id: 'gpt-5', name: 'GPT-5' }] },
        { id: 'local-codex', models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }] },
      ],
      status: 'idle',
    };
    const tree = engineSlot.Comp({
      available: true,
      modelSelection: { getSnapshot: () => ({ lastUsed: { provider: 'local-codex' }, next: directorySnapshot.current }) },
      directory: { subscribe: () => () => {}, getSnapshot: () => directorySnapshot },
      driversStore: {
        subscribe: () => () => {},
        getSnapshot: () => ({
          loaded: true,
          drivers: [{ id: 'codex', providerId: 'local-codex', displayName: 'Codex', shortLabel: 'Codex' }],
        }),
        refresh: () => Promise.resolve(),
      },
      load: () => {},
      select: () => Promise.resolve(),
    });

    const menuEl = tree.children[0];
    assert.equal(menuEl.type, Menu);
    const triggerBtn = menuEl.props.anchor;
    assert.equal(triggerBtn.props['data-dsh-engine'], 'native');
    const runningIcon = triggerBtn.children.find(child => child?.props.hidden);
    assert.equal(runningIcon.children[0].children[0].props.engineKey, 'codex');
    fetchCalls.length = 0;

    triggerBtn.props.onClick();
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/dsh-external-agents/refresh-models');
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[0].init.body, '{}');

    menuEl.props.onSelect('codex');
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[1].url, '/api/dsh-external-agents/refresh-models');
    assert.equal(fetchCalls[1].init.method, 'POST');
    assert.equal(fetchCalls[1].init.body, JSON.stringify({ driverId: 'codex' }));
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('conversation.input.model.options slot triggers refresh on mount and shows/hides top sync banner with 150ms debounce', async () => {
  const clientSource = readFileSync(
    new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url),
    'utf8',
  );
  const prevWindow = globalThis.window;
  try {
    const registeredSlots = new Map();
    const fetchCalls = [];
    const stateValues = [];
    let stateCursor = 0;
    const refValues = [];
    let refCursor = 0;
    const effectSlots = [];
    let effectCursor = 0;
    const activeCleanups = [];
    let currentDriversSnap = {
      loaded: true,
      refreshing: false,
      drivers: [{ id: 'codex', providerId: 'local-codex', displayName: 'Codex', refreshing: false }],
    };

    const React = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children };
      },
      useState(initial) {
        const idx = stateCursor++;
        if (idx >= stateValues.length) {
          stateValues.push(typeof initial === 'function' ? initial() : initial);
        }
        return [
          stateValues[idx],
          (next) => {
            stateValues[idx] = typeof next === 'function' ? next(stateValues[idx]) : next;
          },
        ];
      },
      useRef(initial) {
        const idx = refCursor++;
        if (idx >= refValues.length) {
          refValues.push({ current: initial });
        }
        return refValues[idx];
      },
      useEffect(fn, deps) {
        const idx = effectCursor++;
        const prev = effectSlots[idx];
        const changed =
          !prev ||
          !Array.isArray(deps) ||
          !Array.isArray(prev.deps) ||
          deps.length !== prev.deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps[i]));
        effectSlots[idx] = { fn, deps, changed, cleanup: prev?.cleanup };
      },
      useSyncExternalStore(_sub, getSnap) {
        return getSnap();
      },
    };

    const refreshResponse = { refreshed: ['codex'], refreshing: true };
    globalThis.window = {
      fetch(url, init) {
        fetchCalls.push({ url: String(url), init: init || {} });
        if (String(url).includes('/refresh-models')) {
          return Promise.resolve({
            ok: true,
            json: async () => refreshResponse,
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => currentDriversSnap,
        });
      },
      __ModuleLoader__: {
        load(mod) {
          const plugin = mod.factory((id) => {
            if (id === 'react') return React;
            if (id === '@deepseek-ai/dsh-client-ui-primitives') return {};
            throw new Error(`unexpected require: ${id}`);
          });
          plugin.apply({
            inject() {},
            effect() {},
            on() { return () => {}; },
            locale: { register() { return () => {}; } },
            sessions: { subagentAddress: () => undefined },
            modelDirectories: {
              directoryFor: () => ({
                store: { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: 'local-codex', model: 'gpt-5' }, groups: [], status: 'idle' }) },
                load: () => Promise.resolve(),
                select: () => Promise.resolve(),
              }),
            },
            slots: {
              inject(_name, fn) { fn(); },
              register(meta, Comp) { registeredSlots.set(meta.name, { meta, Comp }); },
            },
          });
        },
      },
    };

    new Function(clientSource)();
    const modelOptionsSlot = registeredSlots.get('conversation.input.model.options');
    assert.ok(modelOptionsSlot);

    const directoryStore = {
      subscribe: () => () => {},
      getSnapshot: () => ({ current: { provider: 'local-codex', model: 'gpt-5' }, groups: [], status: 'idle' }),
    };
    let driversRefreshCount = 0;
    const driversStore = {
      subscribe: () => () => {},
      getSnapshot: () => currentDriversSnap,
      refresh: () => {
        driversRefreshCount += 1;
        return Promise.resolve(currentDriversSnap);
      },
    };
    const renderBanner = (runEffects = true) => {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      const out = modelOptionsSlot.Comp({
        available: true,
        directory: directoryStore,
        driversStore,
      });
      if (runEffects) {
        for (const slot of effectSlots) {
          if (!slot.changed) continue;
          if (typeof slot.cleanup === 'function') slot.cleanup();
          const cleanup = slot.fn();
          slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
          if (slot.cleanup) activeCleanups.push(slot.cleanup);
        }
      }
      return out;
    };

    fetchCalls.length = 0;
    // Initial mount: returns null immediately (before 150ms debounce) and triggers POST for active codex driver.
    const initialTree = renderBanner(true);
    assert.equal(initialTree, null);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/dsh-external-agents/refresh-models');
    assert.equal(fetchCalls[0].init.body, JSON.stringify({ driverId: 'codex' }));

    // Still before 150ms: hidden.
    assert.equal(renderBanner(false), null);

    // Keep refreshing past 150ms: banner becomes visible with non-interactive status element.
    currentDriversSnap = {
      loaded: true,
      refreshing: true,
      drivers: [{ id: 'codex', providerId: 'local-codex', displayName: 'Codex', refreshing: true }],
    };
    await new Promise((r) => setTimeout(r, 180));
    const visibleTree = renderBanner(false);
    assert.ok(visibleTree, 'Sync banner should render after 150ms when still refreshing');
    assert.equal(visibleTree.props.className, 'dsh-ext-model-sync');
    assert.equal(visibleTree.props.role, undefined, 'Sync banner must not set role=menuitem');
    assert.equal(visibleTree.props['data-dsh-model-sync'], 'true');

    // Mark refresh complete via new snapshot -> banner hides immediately.
    currentDriversSnap = {
      loaded: true,
      refreshing: false,
      drivers: [{ id: 'codex', providerId: 'local-codex', displayName: 'Codex', refreshing: false }],
    };
    renderBanner(true);
    assert.equal(renderBanner(false), null, 'Sync banner should hide once refreshing becomes false');
    const refreshCountAfterHide = driversRefreshCount;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(
      driversRefreshCount,
      refreshCountAfterHide,
      '400ms polling timer must be cleared once banner hides via snapshot update',
    );

    for (const cleanup of activeCleanups) cleanup();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('Codex, Claude Code, and Antigravity session importers list projects, sessions, and read messages', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-importers-unit-'));
  const projA = join(tempRoot, 'proj-a');
  const projB = join(tempRoot, 'proj-b');
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });

  try {
    // 1. Codex importer over mock app-server binary
    const codexBin = join(tempRoot, 'mock-codex');
    writeFileSync(
      codexBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const threads = [
  { id: 'codex-t1', cwd: ${JSON.stringify(projA)}, name: 'Fix build', preview: 'preview', updatedAt: 1796800000, model: 'gpt-6.2-astra' },
  { id: 'codex-t2', cwd: ${JSON.stringify(projB)}, name: '', preview: 'Refactor API', updatedAt: 1796800100 },
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'thread/list') {
    const cwd = msg.params?.cwd;
    const data = cwd ? threads.filter((t) => t.cwd === cwd) : threads;
    process.stdout.write(JSON.stringify({ id: msg.id, result: { data, nextCursor: null } }) + '\\n');
  } else if (msg.method === 'thread/read') {
    const t = threads.find((x) => x.id === msg.params?.threadId);
    process.stdout.write(JSON.stringify({
      id: msg.id,
      result: {
        thread: {
          ...t,
          turns: [{
            items: [
              { type: 'userMessage', content: [{ type: 'text', text: 'Please fix the build' }] },
              { type: 'reasoning', summary: [{ text: 'Need to run tests first.' }] },
              { type: 'commandExecution', id: 'cmd-1', command: 'npm test', aggregatedOutput: 'all green', exitCode: 0 },
              { type: 'agentMessage', text: 'Build fixed.' },
            ],
          }],
        },
      },
    }) + '\\n');
  }
});
`,
      { mode: 0o755 },
    );
    const codexDriver = createCodexDriver({ binaryPath: codexBin });
    const codexImporter = createCodexSessionImporter(codexDriver, { sourceDir: join(tempRoot, '.codex') });
    const signal = new AbortController().signal;
    const codexProjects = await codexImporter.listProjects({ signal });
    assert.deepEqual(codexProjects.map((p) => p.path), [projA, projB]);
    const codexSessions = await codexImporter.listSessions({ projectId: projA, signal });
    assert.equal(codexSessions.sessions.length, 1);
    assert.equal(codexSessions.sessions[0].id, 'codex-t1');
    assert.equal(codexSessions.sessions[0].externalSessionId, 'codex-t1');
    const codexRead = await codexImporter.readSession({ sessionId: 'codex-t1', signal });
    assert.equal(codexRead.model, 'gpt-6.2-astra');
    assert.deepEqual(codexRead.messages, [
      { role: 'user', text: 'Please fix the build' },
      {
        role: 'assistant',
        blocks: [
          { type: 'reasoning', text: 'Need to run tests first.' },
          {
            type: 'tool_call',
            callId: 'cmd-1',
            name: 'bash',
            arguments: { command: 'npm test' },
            output: 'all green\nexit_code: 0',
          },
          { type: 'text', text: 'Build fixed.' },
        ],
      },
    ]);

    // 2. Claude Code importer over local JSONL files
    const claudeProjectsDir = join(tempRoot, '.claude', 'projects');
    const encodedProjA = join(claudeProjectsDir, '-tmp-proj-a');
    mkdirSync(encodedProjA, { recursive: true });
    writeFileSync(
      join(encodedProjA, 'claude-s1.jsonl'),
      [
        JSON.stringify({ type: 'user', sessionId: 'claude-s1', cwd: projA, timestamp: '2026-12-09T10:00:00Z', message: { role: 'user', content: '<command-name>/model</command-name>' } }),
        JSON.stringify({ type: 'user', sessionId: 'claude-s1', cwd: projA, timestamp: '2026-12-09T10:01:00Z', message: { role: 'user', content: 'Review auth flow' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'claude-s1', cwd: projA, timestamp: '2026-12-09T10:01:05Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-opus', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'auth.ts' } }, { type: 'text', text: 'Checking auth.' }] } }),
        JSON.stringify({ type: 'assistant', sessionId: 'claude-s1', cwd: projA, timestamp: '2026-12-09T10:01:06Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'Checking auth. Looks good.' }] } }),
        JSON.stringify({ type: 'user', sessionId: 'claude-s1', cwd: projA, timestamp: '2026-12-09T10:01:07Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const ok = true;' }] } }),
        JSON.stringify({ type: 'user', sessionId: 'claude-s1', cwd: projA, isSidechain: true, timestamp: '2026-12-09T10:02:00Z', message: { role: 'user', content: 'sidechain ignored' } }),
        JSON.stringify({ type: 'custom-title', sessionId: 'claude-s1', customTitle: 'Auth review' }),
      ].join('\n') + '\n',
    );
    const claudeDriver = createClaudeDriver({ binaryPath: '/nonexistent' });
    const claudeImporter = createClaudeSessionImporter(claudeDriver, { configDir: join(tempRoot, '.claude') });
    const claudeProjects = await claudeImporter.listProjects({ signal });
    assert.deepEqual(claudeProjects.map((p) => p.path), [projA]);
    const claudeSessions = await claudeImporter.listSessions({ projectId: projA, signal });
    assert.equal(claudeSessions.sessions.length, 1);
    assert.equal(claudeSessions.sessions[0].title, 'Auth review');
    assert.equal(claudeSessions.sessions[0].externalSessionId, 'claude-s1');
    const claudeRead = await claudeImporter.readSession({ sessionId: 'claude-s1', signal });
    assert.equal(claudeRead.model, 'claude-opus');
    assert.deepEqual(claudeRead.messages, [
      { role: 'user', blocks: [{ type: 'text', text: 'Review auth flow' }] },
      {
        role: 'assistant',
        blocks: [
          { type: 'reasoning', text: 'hmm' },
          { type: 'tool_call', callId: 'tu_1', name: 'Read', arguments: { file_path: 'auth.ts' } },
          { type: 'text', text: 'Checking auth. Looks good.' },
        ],
      },
      {
        role: 'user',
        blocks: [{ type: 'tool_result', callId: 'tu_1', text: 'export const ok = true;' }],
      },
    ]);

    // 3. Antigravity importer over mock ACP binary
    const agyBin = join(tempRoot, 'mock-agy');
    writeFileSync(
      agyBin,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const sessions = [
  { sessionId: 'agy-s1', cwd: ${JSON.stringify(projA)}, title: 'Agy session', updatedAt: '2026-12-09T12:00:00Z' },
  { sessionId: 'agy-s2', cwd: ${JSON.stringify(projB)}, title: 'Other project', updatedAt: '2026-12-09T11:00:00Z' },
      { sessionId: 'agy-s3', cwd: '/Users/demo/%E6%B5%8B%E8%AF%95', title: 'Encoded CWD', updatedAt: '2026-12-09T10:00:00Z' },
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'session/list') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { sessions } }) + '\\n');
  } else if (msg.method === 'session/load') {
    for (const update of [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hello ' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Agy' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'internal thought' } },
      { sessionUpdate: 'tool_call', toolCallId: 'agy-tc-1', name: 'write_file', args: { Path: 'a.txt' }, status: 'completed', rawOutput: 'written' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi from Antigravity.' } },
    ]) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ id: msg.id, result: { sessionId: msg.params.sessionId, models: { currentModelId: 'gemini-4-carbon' } } }) + '\\n');
  }
});
`,
      { mode: 0o755 },
    );
    const agyDriver = createAntigravityDriver({ binaryPath: agyBin });
    const agyImporter = createAntigravitySessionImporter(agyDriver, { sourceDir: join(tempRoot, '.agy') });
    const agyProjects = await agyImporter.listProjects({ signal });
    assert.deepEqual(agyProjects.map((p) => p.path), [projA, projB, '/Users/demo/测试']);
    assert.equal(agyProjects[2].title, '测试');
    const agySessions = await agyImporter.listSessions({ projectId: projA, signal });
    assert.equal(agySessions.sessions.length, 1);
    assert.equal(agySessions.sessions[0].id, 'agy-s1');
    assert.equal(agySessions.sessions[0].externalSessionId, 'agy-s1');
    const encodedSessions = await agyImporter.listSessions({ projectId: '/Users/demo/测试', signal });
    assert.equal(encodedSessions.sessions.length, 1);
    assert.equal(encodedSessions.sessions[0].id, 'agy-s3');
    assert.equal(encodedSessions.sessions[0].cwd, '/Users/demo/测试');
    const agyRead = await agyImporter.readSession({ sessionId: 'agy-s1', signal });
    assert.equal(agyRead.model, 'gemini-4-carbon');
    assert.deepEqual(agyRead.messages, [
      { role: 'user', blocks: [{ type: 'text', text: 'Hello Agy' }] },
      {
        role: 'assistant',
        blocks: [
          { type: 'reasoning', text: 'internal thought' },
          { type: 'tool_call', callId: 'agy-tc-1', name: 'write_file', arguments: { Path: 'a.txt' }, output: 'written' },
          { type: 'text', text: 'Hi from Antigravity.' },
        ],
      },
    ]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('settings.section & settings.section.icon render connected providers and post config updates', async () => {
  const clientSource = readFileSync(
    new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url),
    'utf8',
  );
  const fetchCalls = [];
  let driversState = [
    {
      id: 'codex',
      providerId: 'local-codex',
      displayName: 'Codex',
      shortLabel: 'Codex',
      iconKey: 'codex',
      enabled: true,
      available: true,
      binaryPath: '/usr/local/bin/codex',
      configuredBinaryPath: '',
      supportsBinaryPathOverride: true,
      exposeUnavailable: false,
      refreshing: false,
      capabilities: { resume: true, steer: true, mcpServers: true, reasoningEffort: true, inputModalities: ['text', 'image'] },
      models: ['gpt-5', 'gpt-5-mini'],
      sessionImportSourceId: 'codex',
    },
    {
      id: 'antigravity',
      providerId: 'local-antigravity',
      displayName: 'Antigravity',
      shortLabel: 'Antigravity',
      iconKey: 'antigravity',
      enabled: true,
      available: false,
      binaryPath: null,
      configuredBinaryPath: '',
      supportsBinaryPathOverride: true,
      exposeUnavailable: false,
      refreshing: false,
      capabilities: { resume: true, steer: false, mcpServers: true, reasoningEffort: false, inputModalities: ['text'] },
      models: [],
      sessionImportSourceId: null,
    },
  ];
  const registeredSlots = new Map();
  const dispatchedEvents = [];
  const prevWindow = globalThis.window;
  try {
    const fakeReact = {
      Fragment: Symbol.for('react.fragment'),
      createElement: (type, props, ...children) => ({
        type,
        props: props || {},
        children: children.flat(),
      }),
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
      useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
      useRef: (initial) => ({ current: initial }),
      useMemo: (fn) => fn(),
      useEffect: () => {},
    };
    globalThis.window = {
      CustomEvent: class CustomEvent {
        constructor(type, init) {
          this.type = type;
          this.detail = init?.detail;
          this.cancelable = Boolean(init?.cancelable);
          this.defaultPrevented = false;
        }
        preventDefault() {
          if (this.cancelable) this.defaultPrevented = true;
        }
      },
      dispatchEvent: (ev) => {
        dispatchedEvents.push(ev);
        ev.preventDefault();
        return !ev.defaultPrevented;
      },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        if (url === '/api/dsh-external-agents/config' && init?.method === 'POST') {
          const body = JSON.parse(init.body);
          driversState = driversState.map((d) =>
            d.id === body.driverId
              ? {
                  ...d,
                  ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
                  ...(typeof body.binaryPath === 'string' ? { configuredBinaryPath: body.binaryPath } : {}),
                  ...(typeof body.exposeUnavailable === 'boolean' ? { exposeUnavailable: body.exposeUnavailable } : {}),
                }
              : d,
          );
          return {
            ok: true,
            json: async () => ({
              driver: driversState.find((d) => d.id === body.driverId),
              drivers: driversState,
              refreshing: false,
            }),
          };
        }
        if (url === '/api/dsh-external-agents/refresh-models') {
          return { ok: true, json: async () => ({ refreshed: ['codex'], refreshing: false }) };
        }
        return { ok: true, json: async () => ({ drivers: driversState, refreshing: false }) };
      },
      __ModuleLoader__: {
        load({ factory }) {
          const plugin = factory((id) => {
            if (id === 'react') return fakeReact;
            throw new Error(`unexpected require: ${id}`);
          });
          plugin.apply({
            effect: () => {},
            on: () => () => {},
            locale: {
              register: () => () => {},
              bind: () => (key) => key,
            },
            slots: {
              inject: (_name, cb) => cb(),
              register: (meta, Comp) => {
                registeredSlots.set(meta.name, { meta, Comp });
                return () => {};
              },
            },
            sessions: { subagentAddress: () => undefined },
            modelDirectories: { directoryFor: () => ({ store: {}, load: async () => {}, select: async () => {} }) },
          });
        },
      },
    };

    new Function(clientSource)();
    const sectionSlot = registeredSlots.get('settings.section');
    const iconSlot = registeredSlots.get('settings.section.icon');
    assert.ok(sectionSlot, 'settings.section must be registered');
    assert.ok(iconSlot, 'settings.section.icon must be registered');
    assert.equal(sectionSlot.meta.id, 'external-agents');
    assert.equal(iconSlot.meta.id, 'external-agents');
    assert.equal(sectionSlot.meta.label(), 'settings.nav');

    const iconTree = iconSlot.Comp({ size: 16, active: true });
    assert.equal(iconTree.type, 'svg');

    const injected = sectionSlot.meta.inject();
    await injected.driversStore.refresh();
    let settingsClosed = false;
    const sectionTree = sectionSlot.Comp({ ...injected, close: () => { settingsClosed = true; }, t: (k) => k });
    assert.equal(sectionTree.props['data-dsh-external-agents-settings'], 'true');

    const findNodes = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (typeof node.type === 'function') {
        return findNodes(node.type(node.props), pred, acc);
      }
      if (pred(node)) acc.push(node);
      for (const child of node.children || []) findNodes(child, pred, acc);
      return acc;
    };

    const providerCards = findNodes(sectionTree, (n) => Boolean(n.props?.['data-dsh-external-provider']));
    assert.equal(providerCards.length, 2);
    assert.deepEqual(
      providerCards.map((c) => c.props['data-dsh-external-provider']),
      ['codex', 'antigravity'],
    );

    const placementSelect = findNodes(sectionTree, (n) => n.props?.['data-dsh-reply-badge-placement'] === 'true')[0];
    const showNativeSwitch = findNodes(sectionTree, (n) => n.props?.['data-dsh-reply-badge-show-native'] === 'true')[0];
    assert.ok(placementSelect, 'settings page should expose reply badge placement select');
    assert.ok(showNativeSwitch, 'settings page should expose native Harness reply badge switch');
    assert.equal(placementSelect.props.value, 'turn-tail-top');
    assert.equal(showNativeSwitch.props['aria-checked'], true);

    fetchCalls.length = 0;
    await placementSelect.props.onChange({ target: { value: 'assistant-actions' } });
    const placementCall = fetchCalls.find((c) => c.url === '/api/dsh-external-agents/config');
    assert.ok(placementCall);
    assert.deepEqual(JSON.parse(placementCall.init.body), { display: { replyBadgePlacement: 'assistant-actions' } });

    fetchCalls.length = 0;
    await showNativeSwitch.props.onClick();
    const nativeCall = fetchCalls.find((c) => c.url === '/api/dsh-external-agents/config');
    assert.ok(nativeCall);
    assert.deepEqual(JSON.parse(nativeCall.init.body), { display: { showNativeReplyBadge: false } });

    const iconSwitch = findNodes(sectionTree, (n) => n.props?.['data-dsh-running-icon-toggle'] === 'true')[0];
    assert.equal(iconSwitch.props['aria-checked'], true);
    fetchCalls.length = 0;
    await iconSwitch.props.onClick();
    const iconCall = fetchCalls.find((c) => c.url === '/api/dsh-external-agents/config');
    assert.deepEqual(JSON.parse(iconCall.init.body), { display: { useEngineRunningIcon: false } });

    // Click toggle switch on codex card -> POST /api/dsh-external-agents/config { driverId: 'codex', enabled: false }
    const switches = findNodes(providerCards[0], (n) => n.props?.role === 'switch');
    assert.equal(switches.length, 1);
    fetchCalls.length = 0;
    await switches[0].props.onClick();
    const postCall = fetchCalls.find((c) => c.url === '/api/dsh-external-agents/config');
    assert.ok(postCall, 'toggling provider switch must POST /api/dsh-external-agents/config');
    assert.equal(postCall.init.method, 'POST');
    assert.deepEqual(JSON.parse(postCall.init.body), { driverId: 'codex', enabled: false });

    // Click refresh-all button -> POST /api/dsh-external-agents/refresh-models { force: true }
    fetchCalls.length = 0;
    const refreshAllBtn = findNodes(sectionTree, (n) => n.type === 'button' && n.children.includes('settings.refreshAll'))[0];
    assert.ok(refreshAllBtn);
    await refreshAllBtn.props.onClick();
    const refreshCall = fetchCalls.find((c) => c.url === '/api/dsh-external-agents/refresh-models');
    assert.ok(refreshCall);
    assert.deepEqual(JSON.parse(refreshCall.init.body), { force: true });

    const guideLink = findNodes(sectionTree, (n) => n.type === 'a' && n.props?.['data-dsh-external-agents-guide'] === 'true')[0];
    assert.ok(guideLink, 'settings page should expose an external guide link for adding more agents');
    assert.equal(
      guideLink.props.href,
      'https://github.com/ZY-WANG-0304/dsh-external-agents/blob/main/docs/build-a-driver.md',
    );
    assert.equal(guideLink.props.target, '_blank');

    // Codex has sessionImportSourceId -> renders import button; Antigravity has null -> omitted
    const importBtns = findNodes(sectionTree, (n) => Boolean(n.props?.['data-dsh-external-import']));
    assert.equal(importBtns.length, 1);
    assert.equal(importBtns[0].props['data-dsh-external-import'], 'codex');
    importBtns[0].props.onClick();
    assert.equal(settingsClosed, true);
    assert.equal(dispatchedEvents.length, 1);
    assert.equal(dispatchedEvents[0].type, 'dsh-external-agents:open-session-import');
    assert.deepEqual(dispatchedEvents[0].detail, {
      sourceId: 'codex',
      driverId: 'codex',
      providerId: 'local-codex',
    });
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('dsh-external-host-bridge client opens popover menu with details and toggles per-session bridge', async () => {
  const clientSource = readFileSync(
    new URL('../packages/dsh-external-host-bridge/src/client.js', import.meta.url),
    'utf8',
  );

  const registeredSlots = new Map();
  const fetchCalls = [];
  let stateSlots = [];
  let stateCursor = 0;
  let sessionStateOnServer = {
    enabled: true,
    hostContext: true,
    disabledTools: [],
  };
  const candidateTools = [
    { name: 'skill', mcpName: 'skill', category: 'skill', description: 'Load a Harness skill' },
    { name: 'schedule_create', mcpName: 'schedule_create', category: 'schedule', description: 'Create a scheduled task' },
  ];

  const fakeReact = {
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children: children.flat().filter((c) => c !== null && c !== undefined && c !== false),
    }),
    useState: (initial) => {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next) => {
        stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next;
      };
      return [stateSlots[idx], setState];
    },
    useEffect: () => {},
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  };

  const fakePrimitives = {
    Tooltip: (props, ...children) => ({
      type: 'Tooltip',
      props: props || {},
      children: [props?.children, ...children].flat().filter(Boolean),
    }),
    Menu: (props, ...children) => ({
      type: 'Menu',
      props: { open: props?.open },
      children: [props?.anchor, props?.open ? props?.children : null, ...(props?.open ? children : [])]
        .flat()
        .filter(Boolean),
    }),
    Switch: ({ checked, disabled, onChange, label }) => ({
      type: 'Switch',
      props: { role: 'switch', checked, disabled, onChange, 'aria-label': label },
      children: [],
    }),
  };

  const sessionsListeners = new Set();
  let sessionsSnapshot = {
    byId: {
      'session-1': {
        id: 'session-1',
        projectionValues: {
          agentPreset: 'standard',
          externalHostBridge: { enabled: true },
        },
      },
    },
  };

  const prevWindow = globalThis.window;
  try {
    globalThis.window = {
      location: { href: 'http://localhost:3000/' },
      fetch: async (url, init = {}) => {
        fetchCalls.push({ url: String(url), init });
        const urlStr = String(url);
        if (urlStr.includes('/api/dsh-external-agents/drivers')) {
          return {
            ok: true,
            json: async () => ({
              drivers: [
                {
                  id: 'codex',
                  providerId: 'local-codex',
                  displayName: 'Codex',
                  shortLabel: 'Codex',
                  capabilities: { mcpServers: true, systemPromptAppend: true },
                },
              ],
            }),
          };
        }
        if (urlStr.includes('/api/dsh-external-agents/host-bridge/session')) {
          if ((init.method || 'GET').toUpperCase() === 'POST') {
            const body = JSON.parse(init.body);
            sessionStateOnServer = {
              enabled: typeof body.enabled === 'boolean' ? body.enabled : sessionStateOnServer.enabled,
              hostContext:
                typeof body.hostContext === 'boolean'
                  ? body.hostContext
                  : sessionStateOnServer.hostContext,
              disabledTools: Array.isArray(body.disabledTools)
                ? body.disabledTools
                : sessionStateOnServer.disabledTools,
            };
            sessionsSnapshot = {
              byId: {
                'session-1': {
                  id: 'session-1',
                  projectionValues: {
                    agentPreset: 'standard',
                    externalHostBridge: { ...sessionStateOnServer },
                  },
                },
              },
            };
            for (const cb of sessionsListeners) cb();
            return {
              ok: true,
              json: async () => ({
                sessionId: body.sessionId,
                ...sessionStateOnServer,
                tools: candidateTools.map((tool) => ({
                  ...tool,
                  enabled: !sessionStateOnServer.disabledTools.includes(tool.name),
                })),
                hostContextPreview: '<dsh-host-environment>\nHost runtime: preset=standard\n</dsh-host-environment>',
                globalEnabled: true,
              }),
            };
          }
          return {
            ok: true,
            json: async () => ({
              sessionId: 'session-1',
              ...sessionStateOnServer,
              tools: candidateTools.map((tool) => ({
                ...tool,
                enabled: !sessionStateOnServer.disabledTools.includes(tool.name),
              })),
              hostContextPreview: '<dsh-host-environment>\nHost runtime: preset=standard\n</dsh-host-environment>',
              globalEnabled: true,
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
      __ModuleLoader__: {
        load(def) {
          const plugin = def.factory((mod) => {
            if (mod === 'react') return fakeReact;
            if (mod === '@deepseek-ai/dsh-client-ui-primitives') return fakePrimitives;
            throw new Error(`Unexpected require: ${mod}`);
          });
          plugin.apply({
            effect: () => () => {},
            locale: { register: () => () => {} },
            slots: {
              inject: (_name, cb) => cb(),
              register: (meta, Comp) => {
                registeredSlots.set(meta.name, { meta, Comp });
                return () => {};
              },
            },
            sessions: {
              subagentAddress: () => undefined,
              list: {
                getSnapshot: () => sessionsSnapshot,
                subscribe: (cb) => {
                  sessionsListeners.add(cb);
                  return () => sessionsListeners.delete(cb);
                },
              },
            },
            modelDirectories: {
              directoryFor: () => ({
                store: {
                  getSnapshot: () => ({ current: { provider: 'local-codex', model: 'gpt-5.4' }, groups: [] }),
                  subscribe: () => () => {},
                },
                load: async () => {},
              }),
            },
          });
        },
      },
    };

    new Function(clientSource)();
    const dockSlot = registeredSlots.get('conversation.composer.dock');
    assert.ok(dockSlot, 'conversation.composer.dock must be registered');
    const injected = dockSlot.meta.inject('session-1');
    await injected.driversStore.refresh();

    const render = () => {
      stateCursor = 0;
      return dockSlot.Comp({ ...injected, t: (k) => k });
    };
    const findNodes = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (typeof node.type === 'function') {
        return findNodes(node.type({ ...node.props, children: node.children }), pred, acc);
      }
      if (pred(node)) acc.push(node);
      for (const child of node.children || []) findNodes(child, pred, acc);
      return acc;
    };

    // Closed initially; click trigger to open popover menu
    let tree = render();
    const trigger = findNodes(tree, (n) => n.props?.['data-dsh-host-bridge-hint'] === 'true')[0];
    assert.ok(trigger);
    assert.equal(trigger.props['data-bridge-mode'], 'standard');
    assert.equal(trigger.props['data-bridge-enabled'], 'true');
    assert.equal(findNodes(tree, (n) => n.props?.['data-dsh-host-bridge-popover'] === 'true').length, 0);

    trigger.props.onClick();
    tree = render();
    await injected.sessionBridgeStore.loadSession('session-1');
    tree = render();
    const popover = findNodes(tree, (n) => n.props?.['data-dsh-host-bridge-popover'] === 'true')[0];
    assert.ok(popover, 'clicking trigger should open popover menu');

    // Host context card is separated from Bridged tools and can expand to show live content preview
    const previewToggle = findNodes(
      popover,
      (n) => n.props?.['data-dsh-bridge-context-preview-toggle'] === 'true',
    )[0];
    assert.ok(previewToggle, 'Host context card must offer a View content toggle');
    assert.equal(
      findNodes(popover, (n) => n.props?.['data-dsh-bridge-context-preview'] === 'true').length,
      0,
    );
    previewToggle.props.onClick();
    tree = render();
    const previewBlock = findNodes(
      tree,
      (n) => n.props?.['data-dsh-bridge-context-preview'] === 'true',
    )[0];
    assert.ok(previewBlock, 'clicking View content must expand Host context preview');
    assert.match(String(previewBlock.children?.[0] || ''), /<dsh-host-environment>/);

    // Capability list uses trailing Switch controls; toggling one tool off posts disabledTools
    const skillRow = findNodes(popover, (n) => n.props?.['data-dsh-bridge-tool'] === 'skill')[0];
    assert.ok(skillRow, 'should list discovered bridgeable tool "skill"');
    const skillSwitch = findNodes(skillRow, (n) => n.props?.role === 'switch')[0];
    assert.ok(skillSwitch, 'tool row must render a trailing Switch control');
    assert.equal(skillSwitch.props.checked, true);
    fetchCalls.length = 0;
    skillSwitch.props.onChange(false);
    await new Promise((r) => setTimeout(r, 10));
    const toolPostCall = fetchCalls.find((c) => c.init?.method === 'POST' && c.url.includes('/host-bridge/session'));
    assert.ok(toolPostCall, 'toggling a tool off must POST disabledTools');
    assert.deepEqual(JSON.parse(toolPostCall.init.body), {
      sessionId: 'session-1',
      disabledTools: ['skill'],
    });
    tree = render();
    const partialTrigger = findNodes(tree, (n) => n.props?.['data-dsh-host-bridge-hint'] === 'true')[0];
    assert.equal(partialTrigger.props['data-bridge-mode'], 'partial');

    // Toggle master switch off -> POST /api/dsh-external-agents/host-bridge/session { sessionId: 'session-1', enabled: false }
    const sw = findNodes(tree, (n) => n.props?.role === 'switch')[0];
    assert.ok(sw);
    assert.equal(sw.props.checked, true);
    fetchCalls.length = 0;
    sw.props.onChange(false);
    await new Promise((r) => setTimeout(r, 10));

    const postCall = fetchCalls.find((c) => c.init?.method === 'POST' && c.url.includes('/host-bridge/session'));
    assert.ok(postCall, 'toggling switch must POST /api/dsh-external-agents/host-bridge/session');
    assert.deepEqual(JSON.parse(postCall.init.body), { sessionId: 'session-1', enabled: false });

    tree = render();
    const updatedTrigger = findNodes(tree, (n) => n.props?.['data-dsh-host-bridge-hint'] === 'true')[0];
    assert.equal(updatedTrigger.props['data-bridge-mode'], 'session_off');
    assert.equal(updatedTrigger.props['data-bridge-enabled'], 'false');

    // In minimal preset, host bridging is unsupported and cannot be force-enabled
    sessionsSnapshot = {
      byId: {
        'session-1': {
          id: 'session-1',
          projectionValues: {
            agentPreset: 'minimal',
            externalHostBridge: { enabled: true, hostContext: true, disabledTools: [] },
          },
        },
      },
    };
    for (const cb of sessionsListeners) cb();
    tree = render();
    const minimalTrigger = findNodes(tree, (n) => n.props?.['data-dsh-host-bridge-hint'] === 'true')[0];
    assert.equal(minimalTrigger.props['data-bridge-mode'], 'minimal');
    assert.equal(minimalTrigger.props['data-bridge-enabled'], 'false');
    const minimalMasterSwitch = findNodes(tree, (n) => n.props?.role === 'switch')[0];
    assert.equal(minimalMasterSwitch.props.checked, false);
    assert.equal(minimalMasterSwitch.props.disabled, true);
    assert.equal(findNodes(tree, (n) => Boolean(n.props?.['data-dsh-bridge-tool'])).length, 0);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('catalog exposes partial scans, pages projects and summaries, and reuses scanned metadata', async () => {
  const { createCatalog, PROJECT_PAGE, SESSION_PAGE } = await import('../packages/dsh-external-session-import/catalog.mjs');
  const partial = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const lifetime = new AbortController();
  const source = { signal: lifetime.signal, importer: {
    async scan({ emit }) {
      for (let n = 0; n < PROJECT_PAGE + 3; n++) {
        const p = { id: String(n), title: String(n), path: '/fixture', invalid: n === 0, existing: false };
        for (let i = 0; i <= SESSION_PAGE; i++) {
          await emit(p, { id: String(i), title: String(i), updatedAt: null });
        }
        if (n === 1) { partial.resolve(); await resume.promise; }
      }
    },
  } };
  let described = 0;
  const catalog = createCatalog(source, p => { described++; return p; }, s => s, lifetime.signal);
  const view = { offset: 0, projectId: '1', sessionOffset: 0, showInvalid: false };
  try {
    const finished = catalog.start(async () => {});
    await partial.promise;
    catalog.select({ group: '/not-yet-discovered', checked: true });
    assert.equal(catalog.status().bulk, true);
    catalog.select({ group: '/not-yet-discovered', checked: false });
    assert.equal(catalog.status().bulk, false);
    const first = catalog.read(view);
    assert.equal(first.done, false);
    assert.deepEqual(first.projects.map(p => p.id), ['1']);
    assert.equal(first.projects[0].sessions.length, SESSION_PAGE);
    assert.equal(first.projects[0].moreSessions, true);
    assert.equal(catalog.read({ ...view, showInvalid: true }).projects[0].id, '0');
    catalog.select({ checked: true });
    catalog.select({ project: '1', session: '0', checked: false });
    resume.resolve();
    await finished;
    const full = catalog.read(view);
    assert.equal(full.done, true);
    assert.equal(full.projects.length, PROJECT_PAGE);
    assert.equal(full.chosenProjects, PROJECT_PAGE + 2);
    assert.equal(full.chosenSessions, (PROJECT_PAGE + 2) * (SESSION_PAGE + 1) - 1);
    assert.equal(full.fullProjects, PROJECT_PAGE + 1);
    assert.equal(catalog.selected(0, '1').some(row => row.id === '0'), false);
    const detached = catalog.read({ ...view, offset: PROJECT_PAGE, sessionOffset: SESSION_PAGE });
    assert.equal(detached.detached.id, '1');
    assert.equal(detached.detached.sessions[0].pick, 1);
    catalog.select({ project: '1', checked: false });
    assert.equal(catalog.read(view).chosenProjects, PROJECT_PAGE + 1);
    assert.equal(full.more, true);
    assert.equal(catalog.read({ ...view, offset: PROJECT_PAGE }).projects.length, 2);
    assert.deepEqual(catalog.read({ ...view, sessionOffset: SESSION_PAGE }).projects[0].sessions.map(s => s.id), [String(SESSION_PAGE)]);
    assert.equal(described, PROJECT_PAGE + 3);
  } finally {
    resume.resolve();
    catalog.close();
  }
});

test('merged import list groups canonical directories, seeks across sources and keeps selections source-scoped', async () => {
  const { createCatalog, cursorWindow, selectionSummary } = await import('../packages/dsh-external-session-import/catalog.mjs');
  const lifetime = new AbortController();
  const entries = ['codex', 'claude'].map(id => {
    const source = { id, signal: lifetime.signal, importer: {
      async scan({ emit }) {
        for (const path of ['/a/demo','/b/demo']) {
          const project = { id: id + path, title:'demo', path, invalid:false, existing:false };
          for (let n = 0; n < 60; n++) {
            await emit(project, { id:String(n), title:'Same title', updatedAt:2000 - Math.floor(n/4) });
          }
        }
      },
    } };
    return { source, catalog:createCatalog(source,p => p,s => s,lifetime.signal) };
  });
  try {
    await Promise.all(entries.map(e => e.catalog.start(async () => {})));
    for (const {catalog} of entries) catalog.select({ group:'/a/demo', checked:true });
    entries[0].catalog.select({ project:'codex/a/demo', session:'55', checked:false });
    const query = cursor => cursorWindow(entries, {pane:'sessions',cursor});
    assert.deepEqual(selectionSummary(entries), {eligible:2,chosen:1,full:0,available:240});
    // Seek a failure outside the first window, with identical titles, IDs and times across providers.
    const project = 'claude/a/demo';
    const { id, time } = entries[1].catalog.selected(40, project).find(row => row.id === '55');
    const cursor = { path:'/a/demo', source:'claude', project, id, time };
    assert.equal(time, 1987);
    assert.deepEqual(query(cursor).rows[20].cursor, cursor);
    const joined = query({path:'/b/demo'});
    const boundary = joined.rows.findIndex(r => r.header);
    assert.equal(boundary,20);
    assert.equal(joined.rows[boundary].group.path,'/b/demo');
    assert.equal(joined.rows[boundary-1].id,'59');
    let page = query(null);
    const keys = rows => rows.map(row => JSON.stringify(row.cursor));
    const all = keys(page.rows);
    while (page.after) {
      const last = all.at(-1);
      page = query(JSON.parse(last));
      const slice = keys(page.rows);
      all.push(...slice.slice(slice.indexOf(last)+1));
    }
    assert.equal(all.length,242);
    assert.equal(new Set(all).size,242);
    while (page.before) {
      const first = JSON.stringify(page.rows[0].cursor);
      page = query(JSON.parse(first));
      assert.deepEqual(keys(page.rows),all.slice(all.indexOf(keys(page.rows)[0]),all.indexOf(keys(page.rows)[0])+page.rows.length));
    }
    const chosen = joined.rows.find(r => r.source==='codex' && r.id==='55');
    assert.equal(chosen.pick,0);
    assert.equal(cursorWindow(entries,{pane:'projects'}).rows[0].chosen,119);
  } finally {
    for (const entry of entries) entry.catalog.close();
  }
});

test('directory aliases keep their title and members across cursor directions', async () => {
  const { createCatalog, cursorWindow } = await import('../packages/dsh-external-session-import/catalog.mjs');
  const { signal } = new AbortController();
  const source = { id:'local', signal, importer:{ async scan({emit}) {
    for (const [id,title,path] of [['b','Beta','/a'],['a','Alpha','/a'],['c','Next','/b']]) {
      await emit({id,title,path,invalid:false,existing:false});
    }
  } } };
  const catalog = createCatalog(source,p=>p,s=>s,signal);
  try {
    await catalog.start(async () => {});
    for (const pane of ['projects','sessions']) {
      const first = cursorWindow([{source,catalog}],{pane}).rows[0];
      const reverse = cursorWindow([{source,catalog}],{pane,cursor:{path:'/b'}}).rows[0];
      assert.equal((first.group ?? first).title,'Alpha');
      assert.deepEqual(reverse,first);
    }
  } finally { catalog.close(); }
});

test('workspace scan remembers excluded projects across interleaved sessions', async () => {
  const { createCatalog } = await import('../packages/dsh-external-session-import/catalog.mjs');
  const { signal } = new AbortController();
  const source = { signal, importer: {
    async scan({ emit }) {
      for (let i = 0; i < 2000; i++) {
        await emit({ id: String(i % 2) }, { id: String(i) });
      }
    },
  } };
  let descriptions = 0;
  const catalog = createCatalog(source, () => { descriptions++; return null; }, row => row, signal);
  try {
    await catalog.start(() => {});
    assert.equal(catalog.status().error, '');
    assert.equal(descriptions, 2);
  } finally {
    catalog.close();
  }
});

test('message Agent badge uses durable message routes and keeps historical attribution after model switches', () => {
  const source = readFileSync(new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url), 'utf8');
  const slots = new Map();
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useRef: value => ({ current: value }),
    useEffect() {},
  };
  let plugin;
  const window = { __ModuleLoader__: { load({ factory }) {
    plugin = factory(name => { if (name === 'react') return React; throw new Error(name); });
  } } };
  new Function('window', source)(window);
  const message = (turn, seq, id, provider, model) => ({ type: 'event', event: {
    type: 'assistant/message', seq, data: { turn, message: { id, source: { provider, model } } },
  } });
  const codex = message(1, 10, 'reply-1', 'local-codex', 'gpt-5.4');
  const claude = message(2, 20, 'reply-2', 'local-claude', 'claude-opus-4-6');
  let snapshot = { revision: 1, entries: [codex, claude], change: { kind: 'replace' } };
  const eventSource = { subscribe: () => () => {}, getSnapshot: () => snapshot };
  let modelSnapshot = { current: { provider: 'local-claude', model: 'claude-opus-4-6' }, groups: [
    { id: 'local-codex', models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] },
    { id: 'local-claude', models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }] },
    { id: 'deepseek', models: [{ id: 'deepseek-v3', name: 'DeepSeek V3' }] },
  ] };
  const directory = { subscribe: () => () => {}, getSnapshot: () => modelSnapshot };
  plugin.apply({
    effect(fn) { fn(); },
    locale: { register: () => () => {} },
    slots: {
      inject(_name, fn) { fn(); },
      register(options, Component) {
        slots.set(options.name, { options, Component });
        if (options.id) slots.set(`${options.name}:${options.id}`, { options, Component });
      },
    },
    sessions: { binding: id => ({ eventSource: id === 'session-2'
      ? { subscribe: () => () => {}, getSnapshot: () => ({ revision: 1, entries: [message(1, 10, 'reply-1', 'local-claude', 'other-model')], change: { kind: 'replace' } }) }
      : eventSource }) },
    modelDirectories: { directoryFor: () => ({ store: directory }) },
  });
  const turnSlot = slots.get('conversation.chat.turnTail:dsh-external-agent-providers/turn-agent');
  const turnTopSlot = slots.get('conversation.chat.turnTail:dsh-external-agent-providers/turn-agent-top');
  const actionSlot = slots.get('conversation.chat.assistant-actions');
  assert.equal(turnSlot.options.order, 1000);
  assert.equal(turnTopSlot.options.order, -1000);
  const props = turnSlot.options.inject('session-1');
  const topProps = turnTopSlot.options.inject('session-1');
  const actionProps = actionSlot.options.inject('session-1');
  const render = (turn, seq) => {
    const row = turnSlot.Component({ ...props, turn: { turn }, seq });
    return row ? row.children[0] : null;
  };
  const renderTop = (turn, seq) => {
    const wrapper = turnTopSlot.Component({ ...topProps, turn: { turn }, seq });
    const row = wrapper && typeof wrapper.type === 'function' ? wrapper.type(wrapper.props) : wrapper;
    return row ? row.children[0] : null;
  };
  const renderAction = (id) => actionSlot.Component({ ...actionProps, messageId: id });
  assert.equal(renderTop(1, 10).props['data-dsh-message-agent'], 'codex');
  assert.equal(renderTop(1, 10).props['aria-label'], 'This turn was completed by Codex using GPT-5.4.');
  assert.equal(renderTop(2, 20).props['aria-label'], 'This turn was completed by Claude Code using Claude Opus 4.6.');
  assert.equal(render(1, 10), null, 'turn-tail bottom stays hidden while turn-tail-top is active');
  assert.equal(renderAction('reply-1'), null, 'assistant-actions badge stays hidden while turn-tail-top is active');
  modelSnapshot = { ...modelSnapshot, current: { provider: 'native', model: 'another-model' } };
  assert.equal(renderTop(1, 10).props['aria-label'], 'This turn was completed by Codex using GPT-5.4.');
  assert.equal(renderTop(99, 999), null);
  const secondSession = turnSlot.options.inject('session-2');
  assert.equal(secondSession.readRoute.byTurn(1, 10).provider, 'local-claude');
  assert.equal(props.readRoute.byTurn(1, 10).provider, 'local-codex', 'same turn numbers in different sessions stay isolated');
  const oldRoute = props.readRoute.byTurn(1, 10);
  snapshot = { revision: 2, entries: snapshot.entries, change: { kind: 'append', entries: [{ event: { type: 'assistant/live-chunk' } }] } };
  assert.equal(props.readRoute.byTurn(1, 10), oldRoute, 'streaming does not churn historical route objects');
  const native = message(3, 30, 'reply-3', 'deepseek', 'deepseek-v3');
  snapshot = { revision: 3, entries: [...snapshot.entries, native], change: { kind: 'settle-assistant', entry: native } };
  assert.equal(renderTop(3, 30).props['data-dsh-message-agent'], 'native');
  assert.equal(renderTop(3, 30).props['aria-label'], 'This turn was completed by Harness using DeepSeek V3.');
  const unknown = message(4, 40, 'reply-4', 'removed-provider', 'legacy-model');
  snapshot = { revision: 4, entries: [...snapshot.entries, unknown], change: { kind: 'settle-assistant', entry: unknown } };
  assert.equal(renderTop(4, 40).props['data-dsh-message-agent'], 'unknown');
  assert.equal(renderTop(4, 40).props['aria-label'], 'This turn used legacy-model; Agent identity was not recorded (provider: removed-provider).');

  props.driversStore.setDisplay({ replyBadgePlacement: 'turn-tail-top', showNativeReplyBadge: false });
  assert.equal(renderTop(3, 30), null, 'native Harness badge hides when showNativeReplyBadge is false');
  assert.equal(renderTop(1, 10).props['data-dsh-message-agent'], 'codex');
  props.driversStore.setDisplay({ replyBadgePlacement: 'turn-tail', showNativeReplyBadge: true });
  assert.equal(renderTop(1, 10), null, 'turnTail top hides when placement is turn-tail');
  assert.equal(render(1, 10).props['data-dsh-message-agent'], 'codex');
  assert.equal(render(3, 30).props['data-dsh-message-agent'], 'native');
  props.driversStore.setDisplay({ replyBadgePlacement: 'assistant-actions', showNativeReplyBadge: true });
  assert.equal(render(1, 10), null, 'turnTail hides when placement is assistant-actions');
  assert.equal(renderTop(1, 10), null, 'turnTail top hides when placement is assistant-actions');
  assert.equal(renderAction('reply-1').props['data-dsh-message-agent'], 'codex');
  assert.equal(renderAction('reply-3').props['data-dsh-message-agent'], 'native');
  props.driversStore.setDisplay({ replyBadgePlacement: 'hidden', showNativeReplyBadge: true });
  assert.equal(render(1, 10), null);
  assert.equal(renderTop(1, 10), null);
  assert.equal(renderAction('reply-1'), null);
  props.driversStore.setDisplay({ replyBadgePlacement: 'turn-tail-top', showNativeReplyBadge: true });

  const older = message(0, 5, 'reply-old', 'local-antigravity', 'gemini-pro');
  snapshot = { revision: 5, entries: [older, ...snapshot.entries], change: { kind: 'prepend', entries: [older] } };
  assert.equal(renderTop(0, 5).props['data-dsh-message-agent'], 'antigravity');
  snapshot = { revision: 6, entries: [claude], change: { kind: 'replace' } };
  assert.equal(renderTop(1, 10), null, 'history replacement removes stale identity');
  assert.equal(renderTop(2, 20).props['data-dsh-message-agent'], 'claude');
});

test('reply badge avoids misclassifying third-party or native routes before stores load and guards against stale refresh overwrites', async () => {
  const source = readFileSync(new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url), 'utf8');
  const slots = new Map();
  const prevWindow = globalThis.window;
  let resolveFetch;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useSyncExternalStore: (_sub, snap) => snap(),
    useRef: value => ({ current: value }),
    useEffect() {},
  };
  let plugin;
  const mockWindow = {
    fetch: () => new Promise((resolve) => { resolveFetch = resolve; }),
    __ModuleLoader__: {
      load({ factory }) {
        plugin = factory(name => { if (name === 'react') return React; throw new Error(name); });
      },
    },
  };
  globalThis.window = mockWindow;
  try {
    new Function('window', source)(mockWindow);
    const thirdParty = { type: 'event', event: {
      type: 'assistant/message', seq: 10, data: { turn: 1, message: { id: 'm1', source: { provider: 'local-yi', model: 'yi-1' } } },
    } };
    const native = { type: 'event', event: {
      type: 'assistant/message', seq: 20, data: { turn: 2, message: { id: 'm2', source: { provider: 'deepseek', model: 'deepseek-v3' } } },
    } };
    const snapshot = { revision: 1, entries: [thirdParty, native], change: { kind: 'replace' } };
    const eventSource = { subscribe: () => () => {}, getSnapshot: () => snapshot };
    let modelSnapshot = { groups: [
      { id: 'local-yi', models: [{ id: 'yi-1', name: 'Yi 1' }] },
    ] };
    const directory = { subscribe: () => () => {}, getSnapshot: () => modelSnapshot };
    plugin.apply({
      effect(fn) { fn(); },
      locale: { register: () => () => {} },
      slots: { inject(_name, fn) { fn(); }, register(options, Component) { slots.set(options.name, { options, Component }); } },
      sessions: { binding: () => ({ eventSource }) },
      modelDirectories: { directoryFor: () => ({ store: directory }) },
    });
    const turnSlot = slots.get('conversation.chat.turnTail');
    const props = turnSlot.options.inject('s1');
    const render = (turn, seq) => {
      const row = turnSlot.Component({ ...props, turn: { turn }, seq });
      return row ? row.children[0] : null;
    };

    // 1. Before driversStore finishes loading, a third-party provider present in groups must not flash as Harness.
    assert.equal(props.driversStore.getSnapshot().loaded, false);
    assert.equal(render(1, 10), null);

    // 2. While GET /drivers is still in flight, setDisplay() updates local display; stale response must not overwrite it.
    props.driversStore.setDisplay({ replyBadgePlacement: 'turn-tail', showNativeReplyBadge: false });
    resolveFetch({
      ok: true,
      json: async () => ({
        drivers: [{ id: 'yi', providerId: 'local-yi', displayName: 'Yi Agent' }],
        refreshing: false,
        display: { replyBadgePlacement: 'assistant-actions', showNativeReplyBadge: true },
      }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(props.driversStore.getSnapshot().display, {
      replyBadgePlacement: 'turn-tail',
      showNativeReplyBadge: false,
      useEngineRunningIcon: true,
    });
    assert.equal(render(1, 10).props['data-dsh-message-agent'], 'yi');

    // 3. Before model groups load (groups: []), native Harness reply must not misclassify as unknown or bypass showNativeReplyBadge: false.
    modelSnapshot = { groups: [] };
    assert.equal(render(2, 20), null);
    modelSnapshot = { groups: [{ id: 'deepseek', models: [{ id: 'deepseek-v3', name: 'DeepSeek V3' }] }] };
    assert.equal(render(2, 20), null, 'native Harness stays hidden when showNativeReplyBadge is false');
    props.driversStore.setDisplay({ replyBadgePlacement: 'turn-tail', showNativeReplyBadge: true });
    assert.equal(render(2, 20).props['data-dsh-message-agent'], 'native');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('registry display persistence reloads across restarts and survives driver config and order updates', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-ext-display-persist-'));
  const configPath = join(tempRoot, 'external-agents.json');
  const orderPath = `${configPath}.order.json`;
  const prevConfigPath = process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
  process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = configPath;
  try {
    const registrySrc = readFileSync(
      new URL('../packages/dsh-hybrid-agent-loop/src/registry.mjs', import.meta.url),
      'utf8',
    );
    // Load registry.mjs with lightweight stubs for @deepseek-ai/cordis and @deepseek-ai/dsh-llm so persistence runs under plain node --test.
    const stubbedSrc = registrySrc
      .replace(
        "import { Service } from '@deepseek-ai/cordis';",
        'class Service { static init = Symbol("init"); constructor(ctx) { this.ctx = ctx; } }',
      )
      .replace(
        "import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm';",
        'class LlmAdapter {} class LlmError extends Error {} const ReasoningEffortId = {};',
      )
      .replace(/from '\.\/(driver-v1|runtime-kit|handoff-budget)\.mjs';/g, (match, name) =>
        `from ${JSON.stringify(new URL(`../packages/dsh-hybrid-agent-loop/src/${name}.mjs`, import.meta.url).href)};`,
      );
    const modPath = join(tempRoot, 'registry-stubbed.mjs');
    writeFileSync(modPath, stubbedSrc, 'utf8');
    const { ExternalAgentsService } = await import(modPath);

    const makeCtx = () => {
      const emitted = [];
      const ctx = {
        emitted,
        emit: (event, payload) => emitted.push({ event, payload }),
        on: () => () => {},
        get: () => null,
        inject: () => {},
        llm: {
          registerAdapter: () => {
            const dispose = () => {};
            dispose.replace = () => {};
            return dispose;
          },
          listProviders: () => [],
        },
        effect: (fn) => { const cleanup = fn(); return () => { try { cleanup?.(); } catch {} }; },
      };
      return ctx;
    };
    const makeDriver = (id, providerId) => ({
      contractVersion: 1,
      id,
      provider: { id: providerId, displayName: id },
      initialModels: [{ id: `${id}-1`, name: `${id} 1` }],
      isAvailable: () => true,
      getBinaryPath: () => `/usr/local/bin/${id}`,
      setBinaryPath: () => {},
      startTurn: () => { throw new Error('unused'); },
    });

    const ctx1 = makeCtx();
    const svc1 = new ExternalAgentsService(ctx1);
    svc1.registerDriver(makeDriver('codex', 'local-codex'), { discoverOnStart: false });
    svc1.registerDriver(makeDriver('claude', 'local-claude'), { discoverOnStart: false });
    assert.deepEqual(svc1.getDisplaySettings(), {
      replyBadgePlacement: 'turn-tail-top',
      showNativeReplyBadge: true,
      useEngineRunningIcon: true,
    });
    assert.deepEqual(svc1.getHandoffSettings(), { maxTokens: 16000 });
    assert.deepEqual(svc1.updateHandoffSettings({ maxTokens: 32000 }), { maxTokens: 32000 });
    assert.ok(ctx1.emitted.some((e) => e.event === 'external-agent/driver-changed' && e.payload?.action === 'handoff-updated'));

    const saved = svc1.updateDisplaySettings({
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });
    assert.deepEqual(saved, {
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });
    assert.ok(ctx1.emitted.some((e) => e.event === 'external-agent/driver-changed' && e.payload?.action === 'display-updated'));

    // Subsequent provider config update and driver reorder must preserve persisted display settings
    svc1.updateDriverConfig('codex', { enabled: false });
    svc1.moveDriver('claude', 'codex', 'before');
    assert.equal(existsSync(orderPath), true);

    // Fresh service instance reloads both display settings and provider overrides from disk
    const ctx2 = makeCtx();
    const svc2 = new ExternalAgentsService(ctx2);
    assert.deepEqual(svc2.getDisplaySettings(), {
      replyBadgePlacement: 'assistant-actions',
      showNativeReplyBadge: false,
      useEngineRunningIcon: false,
    });
    assert.deepEqual(svc2.getHandoffSettings(), { maxTokens: 32000 });
    assert.equal(svc2.getProviderOverrides().codex?.enabled, false);
    assert.deepEqual(svc2.driverOrder.slice(0, 2), ['claude', 'codex']);
  } finally {
    if (prevConfigPath === undefined) delete process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH;
    else process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH = prevConfigPath;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});


test('unregistered historical Agent providers never silently become Harness', () => {
  const source = readFileSync(new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url), 'utf8');
  let identity;
  const window = { __ModuleLoader__: { load({ factory }) {
    factory(name => { if (name === 'react') return { createElement() {} }; throw new Error(name); });
  } }, expose: fn => { identity = fn; } };
  new Function('window', source.replace('    function TurnAgentBadge(', '    window.expose(messageAgentIdentity);\n    function TurnAgentBadge('))(window);
  const route = { provider: 'acme-agent', model: 'acme-model' };
  const driver = { id: 'acme', providerId: 'acme-agent', displayName: 'Acme Agent' };
  assert.equal(identity(route, [driver], []).agent, 'Acme Agent');
  const removed = identity(route, [], []);
  assert.equal(removed.engineKey, 'unknown');
  assert.equal(removed.agent, undefined);
  assert.equal(removed.model, 'acme-model');
});


test('worktree grouping respects independent and nested workspace boundaries', async () => {
  const { groupingFor } = await import('../packages/dsh-external-session-import/grouping.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'import-group-')));
  const main = join(root, 'repo');
  const tree = join(root, 'fix');
  const clone = join(root, 'copy');
  const git = (...args) => execFileSync('git', args, { cwd:root, stdio:'pipe' });
  try {
    git('init', '-q', main);
    git('-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
    git('-C', main, 'worktree', 'add', '-q', '--detach', tree);
    git('clone', '-q', main, clone);
    git('-C', main, 'remote', 'add', 'origin', main);
    const frontend = join(main, 'frontend');
    const child = join(tree, 'frontend');
    mkdirSync(frontend);
    mkdirSync(child);
    assert.equal((await groupingFor(tree, [])).target, main);
    assert.equal((await groupingFor(tree, [main, tree])).target, tree);
    assert.equal((await groupingFor(child, [frontend])).target, frontend);
    const ambiguous = await groupingFor(child, [main, frontend]);
    assert.equal(ambiguous.target, child);
    assert.deepEqual(ambiguous.candidates, [main, frontend]);
    assert.equal((await groupingFor(clone, [main])).target, clone);
    assert.equal((await groupingFor(frontend, [main])).target, frontend);
    git('-C', main, 'worktree', 'remove', tree);
    assert.equal((await groupingFor(tree, [main])).target, tree);
  } finally {
    rmSync(root, { recursive:true, force:true });
  }
});

test('history-only availability belongs to each provider even when directory paths match', async () => {
  const { createCatalog, cursorWindow, projectTree } = await import('../packages/dsh-external-session-import/catalog.mjs');
  const signal = new AbortController().signal;
  const entries = ['a','b'].map(id => {
    const source = { id, signal, importer:{ async scan({emit}) {
      await emit({ id, path:'/gone', title:'gone', invalid:true }, {id, title:id, updatedAt:1});
    } } };
    return { source, catalog:createCatalog(source, p=>p, s=>s, signal) };
  });
  try {
    await Promise.all(entries.map(e => e.catalog.start(async () => {})));
    for (const enabled of entries) {
      for (const e of entries) e.catalog.allowHistory('/gone', e === enabled);
      const tree = projectTree(entries, new Map([['/gone','/main']]), true);
      const {rows} = cursorWindow(entries, {pane:'sessions', tree});
      assert.equal(tree.summary.available, 1);
      assert.deepEqual(rows.slice(1).filter(r => !r.invalid).map(r => r.source), [enabled.source.id]);
      assert.equal(tree.window(new Set())().rows[1].invalid, false);
    }
  } finally {
    for (const e of entries) e.catalog.close();
  }
});

test('import batches preserve the final records together and stop on cancellation', async () => {
  const events = Array.from({ length: 258 }, (_, seq) => ({ seq }));
  const controller = new AbortController();
  const batches = [...importBatches(events, 255, controller.signal)];
  assert.deepEqual(batches.map(batch => batch.length), [255, 3]);
  assert.deepEqual(batches.flat(), events);

  const history = [{ seq: 0 }, { seq: 1, text: 'a'.repeat(1024 * 1024) }];
  const large = [...importBatches(history, history.length, controller.signal)];
  assert.deepEqual(large.map(batch => batch.length), [1, 1]);

  const interrupted = importBatches(events, 255, controller.signal);
  assert.equal(interrupted.next().value.length, 255);
  controller.abort();
  assert.throws(() => interrupted.next(), { name: 'AbortError' });
});

test('restart client requests one localized native success toast on activation', () => {
  const source = readFileSync(new URL('../packages/dsh-external-agents/client.js', import.meta.url), 'utf8');
  let client;
  new Function('window', source)({
    __ModuleLoader__: { load({ id, factory }) {
      assert.equal(id, 'dsh-external-agents');
      client = factory();
    } },
  });
  assert.deepEqual(client.inject, ['locale', 'contextMenus']);
  for (const [language, expected] of [
    ['zh', 'External Agents 已安装，重启 DSH 后生效。'],
    ['en', 'External Agents installed. Restart DSH to activate.'],
  ]) {
    const dictionaries = new Map();
    const notices = [];
    client.apply({
      effect: fn => fn(),
      locale: {
        register: (key, messages) => dictionaries.set(key, messages),
        bind: key => id => dictionaries.get(key)[language][id],
      },
      contextMenus: { notify: (...args) => notices.push(args) },
    });
    assert.deepEqual(notices, [[expected, true]]);
  }
});

test('buildBudgetedHandoff preserves complete turns, tool activities, first intent, recent turns, and omission pointers', () => {
  const messages = [];
  const nodes = [];
  let seq = 1;
  const push = (msg) => {
    nodes.push(seq);
    messages.push(msg);
    seq += 1;
  };

  // Turn 1 (initial user intent + tool activity)
  push({ role: 'user', content: [{ type: 'text', text: 'Initial goal: refactor auth middleware cleanly' }] });
  push({
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'SECRET_REASONING_TRACE_SHOULD_NOT_APPEAR' },
      { type: 'text', text: 'Inspecting auth.ts first.' },
      { type: 'tool-call', id: 'tc_1', name: 'edit_file', arguments: JSON.stringify({ path: 'src/auth.ts', text: 'update' }) },
    ],
  });
  push({
    role: 'tool',
    callId: 'tc_1',
    isError: false,
    content: [{ type: 'text', text: 'Updated src/auth.ts (+12 -4)' }],
  });

  // Runtime-context message must be ignored
  push({ role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'RUNTIME_NOISE' }] });

  // Middle turns (Turns 2..6) with large text to trigger budget trimming
  for (let turnIdx = 2; turnIdx <= 6; turnIdx += 1) {
    push({ role: 'user', content: [{ type: 'text', text: `Middle turn ${turnIdx} request: ${'x'.repeat(500)}` }] });
    push({ role: 'assistant', content: [{ type: 'text', text: `Middle turn ${turnIdx} reply: ${'y'.repeat(500)}` }] });
  }

  // Latest turn (Turn 7) with failing command activity
  push({ role: 'user', content: [{ type: 'text', text: 'Run test suite now' }] });
  push({
    role: 'assistant',
    content: [
      { type: 'tool-call', id: 'tc_7', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) },
      { type: 'text', text: 'One auth test failed on token expiry.' },
    ],
  });
  push({
    role: 'tool',
    callId: 'tc_7',
    isError: true,
    content: [{ type: 'text', text: `FAIL auth.test.ts\n${'E'.repeat(2600)}\nExpected 401 got 200` }],
  });

  const fakeSession = {
    surface: { nodes },
    deriveMessages: () => messages,
    snapshotEvents: () => [],
  };

  // Short budget forces omitting middle turns while keeping Turn 1 + Turn 7
  const budgeted = buildBudgetedHandoff(fakeSession, {
    maxChars: 2400,
    maxToolOutputChars: 300,
    historyToolAvailable: true,
  });
  assert.equal(budgeted.totalTurns, 7);
  assert.ok(budgeted.omittedRanges.length > 0);
  assert.match(budgeted.text, /Initial goal: refactor auth middleware cleanly/);
  assert.match(budgeted.text, /\[edit_file \(ok\)\] path=src\/auth\.ts/);
  assert.match(budgeted.text, /\[bash \(error\)\] command=npm test/);
  assert.match(budgeted.text, /Expected 401 got 200/);
  assert.match(budgeted.text, /Omitted turns? \d/);
  assert.match(budgeted.text, new RegExp(SESSION_HISTORY_TOOL_NAME));
  assert.doesNotMatch(budgeted.text, /SECRET_REASONING_TRACE_SHOULD_NOT_APPEAR/);
  assert.doesNotMatch(budgeted.text, /RUNTIME_NOISE/);

  // When historyToolAvailable is false, no tool call hint is emitted
  const noHint = buildBudgetedHandoff(fakeSession, {
    maxChars: 2400,
    historyToolAvailable: false,
  });
  assert.doesNotMatch(noHint.text, new RegExp(SESSION_HISTORY_TOOL_NAME));

  // Dynamic budget honors contextWindow & reservedChars
  const smallBudget = computeHandoffCharBudget({ contextWindow: 16000, reservedChars: 4000 });
  const largeBudget = computeHandoffCharBudget({ contextWindow: 200000, reservedChars: 1000 });
  assert.ok(smallBudget < largeBudget);
  // Tiny contextWindow with large reservedText respects window instead of clamping up to 1024 tokens
  const exhaustedBudget = computeHandoffCharBudget({ contextWindow: 4096, reservedText: '中'.repeat(4000) });
  assert.equal(exhaustedBudget, 0);
  const trimmed = truncateHeadTail('HEAD_' + 'm'.repeat(300) + '_TAIL', 120);
  assert.ok(trimmed.length <= 120);
  assert.match(trimmed, /HEAD_[\s\S]*truncated[\s\S]*_TAIL/);

  // Incremental handoff (`afterSeq`) preserves global 1-based turn numbers aligned with `dsh_session_history`
  const incremental = buildBudgetedHandoff(fakeSession, {
    afterSeq: 6, // after Turn 2
    maxChars: 1600,
    historyToolAvailable: true,
  });
  assert.ok(incremental.omittedRanges.length > 0);
  assert.ok(incremental.omittedRanges[0].fromTurn >= 3, 'omitted fromTurn must be global turn index (>= 3)');
  const recalledFromOmitted = executeSessionHistoryTool(fakeSession, {
    fromTurn: incremental.omittedRanges[0].fromTurn,
    toTurn: incremental.omittedRanges[0].toTurn,
  });
  assert.match(recalledFromOmitted.content[0].text, new RegExp(`Middle turn ${incremental.omittedRanges[0].fromTurn} request`));

  // dsh_session_history reads omitted middle turns on demand
  const recalled = executeSessionHistoryTool(fakeSession, { fromTurn: 2, toTurn: 3, includeToolResults: true });
  assert.equal(recalled.isError, false);
  assert.match(recalled.content[0].text, /Middle turn 2 request/);
  assert.match(recalled.content[0].text, /Middle turn 3 reply/);
  assert.doesNotMatch(recalled.content[0].text, /Middle turn 5 request/);
});

test('history and incremental handoff share visible blocks, tool identity and host turn boundaries', () => {
  const events = [
    { type: 'turn/start', data: { turn: 8 } },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'private' }] },
    { role: 'user', content: [{ type: 'text', text: 'old' }] },
    { role: 'tool', source: { callId: 'source-id' }, content: [{ type: 'file', attachment: { name: 'result.pdf' } }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'private' }] },
    { role: 'user', content: [{ type: 'text', text: 'steer' }] },
    { type: 'turn/start', data: { turn: 9 } },
    { role: 'assistant', content: [{ type: 'text', text: 'later' }] },
  ];
  const session = { snapshotEvents: () => events, surface: { nodes: [1, 2, 3, 4, 5, 7] }, deriveEventMessage: event => event };
  const handoff = buildBudgetedHandoff(session, { afterSeq: 2, throughSeq: 5 });
  const history = executeSessionHistoryTool(session, { fromSeq: 3, toTurn: 1 }).content[0].text;
  assert.equal(handoff.totalTurns, 1);
  assert.match(history, /Turn 1 \(seq 3\.\.5\)[\s\S]*source-id/);
  for (const text of [history, handoff.text]) {
    assert.match(text, /result\.pdf[\s\S]*steer/);
    assert.doesNotMatch(text, /old|private|later/);
  }
});

test('semantic delivery: tool status depends only on results inside the handoff boundary', () => {
  const session = { surface: { nodes: [1, 2, 3] }, deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: 'Inspect' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'inspect', name: 'read_file', arguments: '{}' }] },
    { role: 'tool', callId: 'inspect', content: [{ type: 'text', text: 'FOUND' }] },
  ] };
  const partial = buildBudgetedHandoff(session, { throughSeq: 2 }).text;
  assert.match(partial, /read_file \(unknown\)/);
  assert.doesNotMatch(partial, /FOUND/);
  assert.match(buildBudgetedHandoff(session).text, /read_file \(ok\).*FOUND/);
});

test('semantic delivery: zero history budget still accounts for the omitted range', () => {
  const session = { surface: { nodes: [37] }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'PRIOR' }] }] };
  const result = buildBudgetedHandoff(session, { contextWindow: 1024, historyToolAvailable: true });
  assert.equal(result.charBudget, 0);
  assert.equal(result.totalTurns, 1);
  assert.equal(result.includedTurns, 0);
  assert.deepEqual(result.omittedRanges, [{ fromTurn: 1, toTurn: 1, fromSeq: 37, toSeq: 37 }]);
  assert.match(result.text, /dsh_session_history/);
  assert.doesNotMatch(result.text, /PRIOR/);
  assert.deepEqual(buildBudgetedHandoff(session, { maxChars: 0, historyToolAvailable: true }), result);
});

test('semantic delivery: clipped handoffs keep Unicode and the full retrieval range', () => {
  const session = { surface: { nodes: [12345678, 12345679] }, deriveMessages: () => [
    { role: 'user', content: [{ type: 'text', text: '🧭'.repeat(6000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'END' }] },
  ] };
  for (const maxChars of [214, 215, 1500, 9000]) {
    const { text } = buildBudgetedHandoff(session, { maxChars, historyToolAvailable: true });
    assert.match(text, /dsh_session_history fromSeq=12345678 toSeq=12345679\]/);
    assert.ok(text.isWellFormed());
    assert.match(text, /END/);
  }
  for (const limit of [0, 1, 79, 80, 81, 120]) {
    const clipped = truncateHeadTail('🧭'.repeat(100), limit);
    assert.ok(clipped.length <= limit && clipped.isWellFormed());
  }
});

test('semantic delivery: page through one oversized history event without splitting Unicode', () => {
  const text = '🧭'.repeat(36000) + 'END73';
  const session = { surface: { nodes: [37, 38] }, deriveMessages: () => [text, 'OUTSIDE'].map(value => ({ role: 'user', content: [{ type: 'text', text: value }] })) };
  let offset = 0, body = '';
  for (const maxChars of [501, 64000, 16000]) {
    const page = executeSessionHistoryTool(session, { fromSeq: 37, toSeq: 37, maxChars, offset }).content[0].text;
    assert.ok(page.length <= maxChars);
    assert.ok(page.isWellFormed());
    assert.doesNotMatch(page, /OUTSIDE/);
    const next = /\n\n\[Output capped.*offset=(\d+)\]$/.exec(page);
    body += page.slice(page.indexOf('\n\n') + 2, next?.index);
    if (!next) break;
    offset = Number(next[1]);
    assert.equal(offset, body.length);
  }
  assert.equal(body.endsWith(text), true);
  assert.equal(body.length, body.indexOf('🧭') + text.length);
});

test('semantic continuity: keep corrections inside long messages or identify the source for recovery', () => {
  const text = `Use Python. ${'a'.repeat(5500)} Replace Python with Rust. ${'b'.repeat(4000)} End.`;
  const session = { surface: { nodes: [37] }, deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text }] }] };
  const full = buildBudgetedHandoff(session, { maxChars: 12000 });
  assert.match(full.text, /Replace Python with Rust/);
  const limited = buildBudgetedHandoff(session, { maxChars: 1500, historyToolAvailable: true });
  assert.doesNotMatch(limited.text, /Replace Python with Rust/);
  assert.match(limited.text, /dsh_session_history.*37/);
  const recalled = executeSessionHistoryTool(session, { fromSeq: 37, toSeq: 37, maxChars: 12000 });
  assert.match(recalled.content[0].text, /Replace Python with Rust/);
  const offline = buildBudgetedHandoff(session, { maxChars: 1500 });
  assert.doesNotMatch(offline.text, /dsh_session_history/);
  assert.match(offline.text, /truncated/);
});

test('Codex and Claude drivers forward native fork parameters (thread/fork + lastTurnId, --fork-session)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ext-fork-drivers-'));
  try {
    // 1. Fake Codex app-server verifying `thread/fork` with `lastTurnId` and `turn_bound`
    const codexLogPath = join(root, 'codex-fork.json');
    const fakeCodex = join(root, 'fake-codex-fork.mjs');
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const calls = [];
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  calls.push({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'thread/fork') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'codex-forked-99' } } }) + '\\n');
  } else if (msg.method === 'thread/resume') {
    const message = msg.params.threadId === 'missing' ? 'no rollout found for thread id missing' : 'permission denied';
    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    writeFileSync(${JSON.stringify(codexLogPath)}, JSON.stringify(calls));
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-fork-1' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'forked ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\\n');
  }
});
`,
      { mode: 0o755 },
    );
    const codexDriver = createCodexDriver({ binaryPath: fakeCodex });
    assert.equal(codexDriver.capabilities.fork, true);
    assert.equal(codexDriver.capabilities.forkAtTurn, true);
    for (const externalSessionId of ['missing', 'denied']) {
      await assert.rejects(codexDriver.startTurn({ cwd: root, externalSessionId, prompt: 'probe' }, { emit() {} }).done,
        error => externalSessionId === 'missing' ? error.code === 'EXTERNAL_RESUME_UNAVAILABLE' : error.message === 'permission denied');
    }
    const codexEvents = [];
    await codexDriver.startTurn(
      {
        cwd: root,
        permission: 'default',
        prompt: 'Forked question',
        forkFromSessionId: 'codex-parent-1',
        forkAtTurnId: 'turn-parent-1',
      },
      { emit: (ev) => codexEvents.push(ev), request: async () => ({ supported: false }) },
    ).done;
    const codexCalls = JSON.parse(readFileSync(codexLogPath, 'utf8'));
    const forkCall = codexCalls.find((c) => c.method === 'thread/fork');
    assert.ok(forkCall, 'Codex driver must call thread/fork when forkFromSessionId is provided');
    assert.equal(forkCall.params.threadId, 'codex-parent-1');
    assert.equal(forkCall.params.lastTurnId, 'turn-parent-1');
    assert.ok(codexEvents.some((e) => e.type === 'session_bound' && e.sessionId === 'codex-forked-99'));
    assert.ok(codexEvents.some((e) => e.type === 'turn_bound' && e.turnId === 'turn-fork-1'));

    // 2. Fake Claude CLI verifying `--resume <id> --fork-session`
    const claudeLogPath = join(root, 'claude-fork.json');
    const fakeClaude = join(root, 'fake-claude-fork.mjs');
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(claudeLogPath)}, JSON.stringify({ argv: process.argv.slice(2) }));
const rl = createInterface({ input: process.stdin });
rl.on('line', () => {
  process.stdout.write(JSON.stringify({ type: 'system', session_id: 'claude-forked-88' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'assistant', session_id: 'claude-forked-88', message: { content: [{ type: 'text', text: 'claude forked ok' }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', session_id: 'claude-forked-88', is_error: false }) + '\\n');
  process.exit(0);
});
`,
      { mode: 0o755 },
    );
    const claudeDriver = createClaudeDriver({ binaryPath: fakeClaude });
    assert.equal(claudeDriver.capabilities.fork, true);
    assert.equal(claudeDriver.capabilities.forkAtTurn, false);
    const claudeEvents = [];
    await claudeDriver.startTurn(
      {
        cwd: root,
        permission: 'default',
        prompt: 'Claude forked question',
        forkFromSessionId: 'claude-parent-1',
      },
      { emit: (ev) => claudeEvents.push(ev), request: async () => ({ supported: false }) },
    ).done;
    const claudeCaptured = JSON.parse(readFileSync(claudeLogPath, 'utf8'));
    const resumeIdx = claudeCaptured.argv.indexOf('--resume');
    assert.ok(resumeIdx >= 0 && claudeCaptured.argv[resumeIdx + 1] === 'claude-parent-1');
    assert.ok(claudeCaptured.argv.includes('--fork-session'));
    assert.ok(claudeEvents.some((e) => e.type === 'session_bound' && e.sessionId === 'claude-forked-88'));

    // 3. Fake Antigravity ACP server verifying `session/fork`
    const agyLogPath = join(root, 'agy-fork.json');
    const fakeAgy = join(root, 'fake-agy-fork.mjs');
    writeFileSync(
      fakeAgy,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const calls = [];
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  calls.push({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      },
    }) + '\\n');
  } else if (msg.method === 'session/fork') {
    // Replay historical session/update during fork; driver MUST suppress it via loadingHistory
    const replay = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'agy-forked-77', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE_REPLAY_SHOULD_NOT_EMIT' } } },
    };
    console.log([replay, replay, {
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'agy-forked-77', modes: { availableModes: [{ id: 'default' }], currentModeId: 'default' } },
    }].map(event => JSON.stringify(event)).join('\\n'));
  } else if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(agyLogPath)}, JSON.stringify(calls));
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'agy-forked-77', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy forked ok' } } },
    }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
      { mode: 0o755 },
    );
    const agyDriver = createAntigravityDriver({ binaryPath: fakeAgy });
    assert.equal(agyDriver.capabilities.fork, true);
    assert.equal(agyDriver.capabilities.forkAtTurn, false);
    const agyEvents = [];
    await agyDriver.startTurn(
      {
        cwd: root,
        permission: 'default',
        prompt: 'Agy forked question',
        forkFromSessionId: 'agy-parent-1',
      },
      { emit: (ev) => agyEvents.push(ev), request: async () => ({ supported: false }) },
    ).done;
    const agyCalls = JSON.parse(readFileSync(agyLogPath, 'utf8'));
    assert.equal(agyEvents.some((event) => event.type === 'usage'), false);
    const agyForkCall = agyCalls.find((c) => c.method === 'session/fork');
    assert.ok(agyForkCall, 'Antigravity driver must call session/fork when forkFromSessionId is provided');
    assert.equal(agyForkCall.params.sessionId, 'agy-parent-1');
    assert.ok(agyEvents.some((e) => e.type === 'session_bound' && e.sessionId === 'agy-forked-77'));
    assert.ok(!agyEvents.some((e) => e.type === 'text_delta' && String(e.text).includes('STALE_REPLAY_SHOULD_NOT_EMIT')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
