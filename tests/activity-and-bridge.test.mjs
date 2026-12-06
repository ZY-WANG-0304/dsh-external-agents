import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acpActivity,
  claudeActivity,
  codexActivity,
} from '../packages/dsh-external-agent-providers/src/activity.mjs';
import { openLocalMcpBridge } from '../packages/dsh-external-subagent-bridge/src/bridge.mjs';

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

test('local MCP orchestrator bridge authenticates and dispatches tools over stdio JSON-RPC', async () => {
  const calls = [];
  const bridge = await openLocalMcpBridge(async (name, args) => {
    calls.push({ name, args });
    return { sessionId: 'child-1', status: 'running', title: args.title };
  });
  const mcpScript = fileURLToPath(
    new URL('../packages/dsh-external-subagent-bridge/src/mcp-stdio.mjs', import.meta.url),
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
    assert.equal(initRes.result.serverInfo.name, 'dsh-orchestrator');

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listRes = await nextResponse();
    const toolNames = listRes.result.tools.map((tool) => tool.name);
    assert.deepEqual(toolNames, [
      'delegate_task',
      'task_status',
      'task_result',
      'task_cancel',
      'task_wait',
    ]);

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'delegate_task', arguments: { title: 'Audit', task: 'Inspect tests' } },
      }) + '\n',
    );
    const callRes = await nextResponse();
    const payload = JSON.parse(callRes.result.content[0].text);
    assert.equal(payload.sessionId, 'child-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'delegate_task');
  } finally {
    child.kill();
    bridge.close();
  }
});
import { readFileSync } from 'node:fs';
import { createAntigravityDriver } from '../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs';
import { createClaudeDriver } from '../packages/dsh-external-agent-providers/src/drivers/claude.mjs';
import { createCodexDriver } from '../packages/dsh-external-agent-providers/src/drivers/codex.mjs';
import { spawnJsonLineProcess } from '../packages/dsh-external-agent-providers/src/runtime-kit.mjs';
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
      permissions: d.capabilities.permissions,
    })),
    [
      {
        v: 1,
        id: 'codex',
        providerId: 'local-codex',
        iconKey: 'codex',
        steer: true,
        permissions: ['readOnly', 'default', 'full'],
      },
      {
        v: 1,
        id: 'claude',
        providerId: 'local-claude',
        iconKey: 'claude',
        steer: false,
        permissions: ['readOnly', 'default', 'full'],
      },
      {
        v: 1,
        id: 'antigravity',
        providerId: 'local-antigravity',
        iconKey: 'antigravity',
        steer: false,
        permissions: ['default', 'full'],
      },
    ],
  );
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
