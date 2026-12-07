import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acpActivity,
  claudeActivity,
  codexActivity,
} from '../packages/dsh-external-agent-providers/src/activity.mjs';
import { createAntigravityDriver } from '../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs';
import { createClaudeDriver } from '../packages/dsh-external-agent-providers/src/drivers/claude.mjs';
import { createCodexDriver } from '../packages/dsh-external-agent-providers/src/drivers/codex.mjs';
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
        systemPromptAppend: false,
        permissions: ['default', 'full'],
      },
    ],
  );
});

test('Codex, Claude, and Antigravity drivers map planMode, systemPromptAppend, and suppress duplicate dsh_host approvals', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-drivers-protocol-'));
  try {
    // 1. Fake Claude CLI binary
    const fakeClaude = join(tempDir, 'fake-claude.mjs');
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
const rl = createInterface({ input: process.stdin });
const responses = [];
let stage = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    console.log(JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'mcp__dsh_host__plugin_manager', input: { action: 'list' } } }));
    console.log(JSON.stringify({ type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'a.txt' } } }));
    return;
  }
  if (msg.type === 'control_response') {
    responses.push({ id: msg.response.request_id, behavior: msg.response.response.behavior });
    stage += 1;
    if (stage === 2) {
      console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({ argv, responses }) }));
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
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: false,
        systemPromptAppend: '<dsh-host-environment>test</dsh-host-environment>',
        prompt: 'check host',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') claudeDefaultOut += ev.text; },
        async request(req) { claudeApprovalsDefault.push(req.toolName); return { kind: 'approval', allow: true }; },
      },
    ).done;
    const claudeDefaultParsed = JSON.parse(claudeDefaultOut);
    assert.ok(claudeDefaultParsed.argv.includes('--append-system-prompt'));
    assert.ok(claudeDefaultParsed.argv.includes('<dsh-host-environment>test</dsh-host-environment>'));
    assert.ok(claudeDefaultParsed.argv.includes('--mcp-config'));
    // Outer dsh_host approval suppressed, Edit still went to sink.request
    assert.deepEqual(claudeApprovalsDefault, ['Edit']);
    assert.deepEqual(claudeDefaultParsed.responses, [
      { id: 'r1', behavior: 'allow' },
      { id: 'r2', behavior: 'allow' },
    ]);

    const claudeApprovalsPlan = [];
    let claudePlanOut = '';
    await claudeDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: true,
        prompt: 'plan only',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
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
    const mcpIdx = claudePlanParsed.argv.indexOf('--mcp-config');
    assert.equal(claudePlanParsed.argv[mcpIdx + 1], '{"mcpServers":{}}');
    // Non-readonly tools (both Edit and external MCP) auto-denied in plan mode without bothering user
    assert.deepEqual(claudePlanParsed.responses.find((r) => r.id === 'r1'), { id: 'r1', behavior: 'deny' });
    assert.deepEqual(claudePlanParsed.responses.find((r) => r.id === 'r2'), { id: 'r2', behavior: 'deny' });
    assert.deepEqual(claudeApprovalsPlan, []);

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
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1', model: 'gpt-5.4' } } }));
  } else if (msg.method === 'turn/start') {
    captured.turnStart = msg.params;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-1' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'elicit-1', method: 'mcpServer/elicitation/request', params: { serverName: 'dsh_host', mode: 'form', message: 'Confirm' } }));
  } else if (msg.id === 'elicit-1') {
    captured.elicitResult = msg.result;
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
    await codexDriver.startTurn(
      {
        cwd: tempDir,
        model: 'gpt-5.4',
        permission: 'default',
        planMode: true,
        systemPromptAppend: '<dsh-host-environment>codex</dsh-host-environment>',
        prompt: 'design plan',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') codexPlanOut += ev.text; },
        async request(req) { codexApprovals.push(req.toolName); return { kind: 'approval', allow: false }; },
      },
    ).done;
    const codexPlanCaptured = JSON.parse(codexPlanOut);
    assert.equal(codexPlanCaptured.threadStart.sandbox, 'read-only');
    assert.match(codexPlanCaptured.threadStart.developerInstructions, /<dsh-host-environment>codex<\/dsh-host-environment>/);
    assert.equal(codexPlanCaptured.turnStart.collaborationMode?.mode, 'plan');
    assert.equal(codexPlanCaptured.turnStart.collaborationMode?.settings?.model, 'gpt-5.4');
    assert.equal(codexPlanCaptured.threadStart.config, undefined);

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
        async request(req) { codexNormalApprovals.push(req.toolName); return { kind: 'approval', allow: false }; },
      },
    ).done;
    const codexNormalCaptured = JSON.parse(codexNormalOut);
    assert.equal(codexNormalCaptured.threadStart.sandbox, 'workspace-write');
    assert.equal(codexNormalCaptured.elicitResult?.action, 'accept');
    assert.deepEqual(codexNormalApprovals, []);

    // 3. Fake Antigravity ACP binary
    const fakeAgy = join(tempDir, 'fake-agy.mjs');
    writeFileSync(
      fakeAgy,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const captured = { modesSet: [] };
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
  } else if (msg.method === 'session/new') {
    captured.sessionNew = msg.params;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] } } }));
  } else if (msg.method === 'session/set_mode') {
    captured.modesSet.push(msg.params.modeId);
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/prompt') {
    captured.prompt = msg.params.prompt;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { toolCall: { title: 'mcp__dsh_host__plugin_manager', kind: 'other', rawInput: { serverName: 'dsh_host' } }, options: [{ kind: 'allow_once', optionId: 'allow-1' }] } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 'perm-2', method: 'session/request_permission', params: { toolCall: { title: 'Run shell: echo dsh_host:spoofed', kind: 'execute', rawInput: {} }, options: [{ kind: 'allow_once', optionId: 'allow-2' }] } }));
    captured.promptId = msg.id;
  } else if (msg.id === 'perm-1') {
    captured.permOutcome = msg.result.outcome;
  } else if (msg.id === 'perm-2') {
    captured.spoofOutcome = msg.result.outcome;
    console.log(JSON.stringify({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(captured) } } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: captured.promptId, result: { stopReason: 'end_turn' } }));
  }
});
`,
    );
    chmodSync(fakeAgy, 0o755);

    const agyDriver = createAntigravityDriver({ binaryPath: fakeAgy });
    let agyPlanOut = '';
    await agyDriver.startTurn(
      {
        cwd: tempDir,
        permission: 'default',
        planMode: true,
        prompt: 'plan with agy',
        mcpServers: { dsh_host: { command: 'node', args: ['x.mjs'], env: {} } },
        env: {},
        signal: new AbortController().signal,
      },
      {
        emit(ev) { if (ev.type === 'text_delta') agyPlanOut += ev.text; },
        async request() { return { kind: 'approval', allow: true }; },
      },
    ).done;
    const agyPlanCaptured = JSON.parse(agyPlanOut);
    assert.deepEqual(agyPlanCaptured.modesSet, ['plan']);
    assert.equal(agyPlanCaptured.sessionNew.mcpServers.length, 0);
    assert.equal(agyPlanCaptured.permOutcome.outcome, 'cancelled');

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
    assert.equal(agyNormalCaptured.permOutcome.outcome, 'selected');
    // Spoofed title containing `dsh_host:` substring must NOT bypass approval!
    assert.equal(agyNormalCaptured.spoofOutcome.outcome, 'cancelled');
    assert.deepEqual(agyApprovals, ['Run shell: echo dsh_host:spoofed']);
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
  assert.deepEqual(Object.keys(hybridPkg.exports).sort(), ['.', './locale/*.json', './package.json']);
});
