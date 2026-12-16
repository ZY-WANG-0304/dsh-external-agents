/**
 * Lightweight stdio MCP server launched by external CLIs (`codex`, `claude`, `agy`).
 * Dynamically queries `tools/list` and dispatches `tools/call` over a per-turn
 * authenticated Unix domain socket / Windows named pipe to the DSH host's
 * `dsh-external-host-bridge` service.
 */

import { connect } from 'node:net';
import { createInterface } from 'node:readline';

function requestHost(payload) {
  return new Promise((resolve, reject) => {
    const socketPath = process.env.DSH_HOST_BRIDGE_SOCKET || process.env.DSH_ORCH_SOCKET;
    const token = process.env.DSH_HOST_BRIDGE_TOKEN || process.env.DSH_ORCH_TOKEN;
    if (!socketPath) {
      reject(new Error('DSH host bridge socket path is not configured'));
      return;
    }
    const socket = connect(socketPath);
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
      socket.write(JSON.stringify({ ...payload, secret: token }) + '\n');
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
    socket.once('close', () => finish(reject, new Error('DSH host bridge closed')));
  });
}

function normalizeCallResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content)) {
    return {
      content: value.content,
      ...(value.isError ? { isError: true } : {}),
    };
  }
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  };
}

const stdin = createInterface({ input: process.stdin });
stdin.once('close', () => process.exit(0));
stdin.on('line', async (line) => {
  if (!line || !line.trim()) return;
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
        serverInfo: {
          name: process.env.DSH_HOST_BRIDGE_SERVER_NAME || 'dsh-host',
          version: '0.1.0',
        },
      };
    } else if (msg.method === 'ping') {
      result = {};
    } else if (msg.method === 'tools/list') {
      const listed = await requestHost({ op: 'list_tools' });
      result = { tools: Array.isArray(listed?.tools) ? listed.tools : [] };
    } else if (msg.method === 'tools/call') {
      // agy may encode the entire argument object as JSON. Decode once only.
      let args = params.arguments === undefined ? {} : params.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = null; }
      }
      const validName = typeof params.name === 'string' && params.name.length > 0;
      if (!validName || !args || typeof args !== 'object' || Array.isArray(args)) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: validName ? 'Tool arguments must be an object' : 'Invalid tool name' },
          }) + '\n',
        );
        return;
      }
      try {
        const value = await requestHost({
          op: 'call_tool',
          name: params.name,
          args,
        });
        result = normalizeCallResult(value);
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: String(error) }] };
      }
    } else {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        }) + '\n',
      );
      return;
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
