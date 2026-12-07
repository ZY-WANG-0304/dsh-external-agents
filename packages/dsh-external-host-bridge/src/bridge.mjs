/**
 * Standalone authenticated local Unix socket / Windows named pipe MCP bridge.
 * Supports dynamic `tools/list` and `tools/call` dispatching with zero external
 * dependencies so it can be imported and tested without Cordis.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const MCP_STDIO_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.mjs');

/**
 * Open one ephemeral authenticated local IPC bridge.
 *
 * Accepts either:
 *   - `{ listTools: () => Promise<any[]> | any[], callTool: (name: string, args: Record<string, any>) => Promise<any>, serverName?: string }`
 *   - or legacy `(name, args) => Promise<unknown>` function (exposed with empty tool list unless provided)
 *
 * @param {{ listTools: () => Promise<any[]> | any[]; callTool: (name: string, args: Record<string, any>) => Promise<any>; serverName?: string } | ((name: string, args: Record<string, any>) => Promise<unknown>)} handler
 * @param {string} [scriptPath]
 */
export async function openLocalMcpBridge(handler, scriptPath = MCP_STDIO_SCRIPT) {
  const listTools =
    typeof handler === 'object' && handler && typeof handler.listTools === 'function'
      ? () => handler.listTools()
      : () => [];
  const callTool =
    typeof handler === 'function'
      ? handler
      : (name, args) => handler.callTool(name, args);
  const serverName =
    typeof handler === 'object' && handler && typeof handler.serverName === 'string' && handler.serverName
      ? handler.serverName
      : 'dsh-host';

  const id = randomUUID();
  let socketDir = null;
  let socketPath;
  if (process.platform === 'win32') {
    socketPath = `\\\\.\\pipe\\dsh-host-${id}`;
  } else {
    socketDir = join(tmpdir(), `dsh-host-${id.slice(0, 12)}`);
    mkdirSync(socketDir, { mode: 0o700 });
    socketPath = join(socketDir, 'bridge.sock');
  }
  const secret = randomUUID();
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    // Long-running host tools (e.g. plugin install, user approval/question, subagent wait)
    // may take several minutes; keep socket idle timeout generous.
    socket.setTimeout(600000, () => socket.destroy());
    const rl = createInterface({ input: socket });
    rl.once('line', async (line) => {
      rl.close();
      try {
        const payload = JSON.parse(line);
        if (payload.secret !== secret) throw new Error('Invalid bridge token');
        if (payload.op === 'list_tools') {
          const tools = await listTools();
          socket.end(JSON.stringify({ value: { tools: Array.isArray(tools) ? tools : [] } }) + '\n');
        } else {
          const value = await callTool(payload.name, payload.args ?? {});
          socket.end(JSON.stringify({ value }) + '\n');
        }
      } catch (error) {
        socket.end(
          JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) + '\n',
        );
      }
    });
  });

  const close = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    server.close();
    if (socketDir) {
      try { rmSync(socketDir, { recursive: true, force: true }); } catch {}
      socketDir = null;
    }
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject).listen(socketPath, resolve);
    });
  } catch (error) {
    close();
    throw error;
  }

  return {
    socketPath,
    secret,
    config: {
      command: process.execPath,
      args: [scriptPath],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_HOST_BRIDGE_SOCKET: socketPath,
        DSH_HOST_BRIDGE_TOKEN: secret,
        DSH_HOST_BRIDGE_SERVER_NAME: serverName,
      },
    },
    close,
  };
}
