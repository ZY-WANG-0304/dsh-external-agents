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
