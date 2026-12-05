/**
 * Standalone authenticated local Unix socket / Windows named pipe MCP bridge.
 * Zero external dependencies so it can be imported and tested without Cordis.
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
 * Open one ephemeral authenticated local IPC bridge backed by `invoke`.
 * @param {(name: string, args: Record<string, any>) => Promise<unknown>} invoke
 * @param {string} [scriptPath]
 */
export async function openLocalMcpBridge(invoke, scriptPath = MCP_STDIO_SCRIPT) {
  const id = randomUUID();
  let socketDir = null;
  let socketPath;
  if (process.platform === 'win32') {
    socketPath = `\\\\.\\pipe\\dsh-orch-${id}`;
  } else {
    socketDir = join(tmpdir(), `dsh-orch-${id.slice(0, 12)}`);
    mkdirSync(socketDir, { mode: 0o700 });
    socketPath = join(socketDir, 'bridge.sock');
  }
  const secret = randomUUID();
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(65000, () => socket.destroy());
    const rl = createInterface({ input: socket });
    rl.once('line', async (line) => {
      rl.close();
      try {
        const payload = JSON.parse(line);
        if (payload.secret !== secret) throw new Error('Invalid bridge token');
        const value = await invoke(payload.name, payload.args ?? {});
        socket.end(JSON.stringify({ value }) + '\n');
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
        DSH_ORCH_SOCKET: socketPath,
        DSH_ORCH_TOKEN: secret,
      },
    },
    close,
  };
}
