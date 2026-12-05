/**
 * Lightweight stdio MCP server launched by external CLIs (`codex`, `claude`, `agy`).
 * Proxies `delegate_task`, `task_status`, `task_result`, `task_wait`, and `task_cancel`
 * over a per-turn authenticated Unix domain socket / Windows named pipe to the
 * DSH host's `dsh-external-subagent-bridge` service.
 */

import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const stringSchema = { type: 'string' };
const toolDefinitions = {
  delegate_task: [
    {
      title: stringSchema,
      task: stringSchema,
      provider: stringSchema,
      model: stringSchema,
      reasoning: stringSchema,
      mode: { enum: ['async', 'wait'] },
      timeoutMs: { type: 'integer' },
    },
    ['title', 'task'],
    'Delegate a coding sub-task to a native DSH subagent (supports both DSH LLM and local CLI routes) and return its child sessionId.',
  ],
  task_status: [
    { sessionId: stringSchema },
    ['sessionId'],
    'Inspect the current status of a delegated child subagent.',
  ],
  task_result: [
    { sessionId: stringSchema },
    ['sessionId'],
    'Read the final assistant output of a delegated child subagent.',
  ],
  task_cancel: [
    { sessionId: stringSchema },
    ['sessionId'],
    'Interrupt a running delegated child subagent.',
  ],
  task_wait: [
    {
      sessionIds: { type: 'array', items: stringSchema },
      mode: { enum: ['any', 'all'] },
      timeoutMs: { type: 'integer' },
    },
    ['sessionIds'],
    'Wait up to 45 seconds for one or all delegated child subagents to settle.',
  ],
};

function invokeHost(name, args) {
  return new Promise((resolve, reject) => {
    const socket = connect(process.env.DSH_ORCH_SOCKET);
    const rl = createInterface({ input: socket });
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      rl.close();
      socket.destroy();
      callback(value);
    };
    socket.once('connect', () => {
      socket.write(
        JSON.stringify({ name, args, secret: process.env.DSH_ORCH_TOKEN }) + '\n',
      );
    });
    socket.once('error', (error) => finish(reject, error));
    rl.once('line', (line) => {
      try {
        const reply = JSON.parse(line);
        if (reply.error) finish(reject, new Error(reply.error));
        else finish(resolve, reply.value);
      } catch (error) {
        finish(reject, error);
      }
    });
    socket.once('close', () => finish(reject, new Error('Orchestrator bridge closed')));
  });
}

const stdin = createInterface({ input: process.stdin });
stdin.once('close', () => process.exit(0));
stdin.on('line', async (line) => {
  let id;
  try {
    const msg = JSON.parse(line);
    id = msg.id;
    if (id === undefined) return;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    let result;
    if (msg.method === 'initialize') {
      result = {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-orchestrator', version: '0.1.0' },
      };
    } else if (msg.method === 'ping') {
      result = {};
    } else if (msg.method === 'tools/list') {
      result = {
        tools: Object.entries(toolDefinitions).map(
          ([name, [properties, required, description]]) => ({
            name,
            description,
            inputSchema: {
              type: 'object',
              properties,
              required,
              additionalProperties: false,
            },
          }),
        ),
      };
    } else if (msg.method === 'tools/call') {
      if (typeof params.name !== 'string' || !Object.hasOwn(toolDefinitions, params.name)) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid tool name' },
          }) + '\n',
        );
        return;
      }
      try {
        const value = await invokeHost(params.name, params.arguments ?? {});
        result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: String(error) }] };
      }
    } else {
      throw new Error(`Unsupported MCP method: ${msg.method}`);
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32603, message: String(error) },
      }) + '\n',
    );
  }
});
