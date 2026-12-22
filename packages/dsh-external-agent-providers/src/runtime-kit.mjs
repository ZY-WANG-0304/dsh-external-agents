/**
 * Zero-DSH runtime kit shared across external coding agent CLI drivers.
 *
 * Provides:
 *   - PATH / binary executable discovery (`searchPaths`, `findExecutable`)
 *   - Cross-platform process-group teardown (`stopProcess`)
 *   - Line-delimited JSON + JSON-RPC process runner (`spawnJsonLineProcess`)
 *
 * Intentionally has ZERO `@deepseek-ai/*` imports so any built-in or third-party
 * driver can import it directly without coupling to DSH core internals.
 */

import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Resolve standard PATH search directories including Homebrew and ~/.local/bin.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function searchPaths(env = process.env) {
  const candidates = [
    ...(env.PATH || '').split(delimiter),
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  return [...new Set(candidates.filter((dir) => dir && isAbsolute(dir)))];
}

/**
 * Locate an executable binary by name or explicit override path.
 * @param {string} binaryName
 * @param {string | undefined} [explicitPath]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | undefined}
 */
export function findBinaryExecutable(binaryName, explicitPath, env = process.env) {
  if (typeof explicitPath === 'string' && explicitPath.length > 0) {
    try {
      accessSync(explicitPath, constants.X_OK);
      if (statSync(explicitPath).isFile()) return explicitPath;
    } catch {
      return undefined;
    }
  }
  if (!binaryName) return undefined;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const directory of searchPaths(env)) {
    const candidate = join(directory, binaryName + suffix);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // continue scanning PATH
    }
  }
  return undefined;
}

/**
 * Terminate a spawned CLI process group cleanly without leaving orphans.
 * @param {import('node:child_process').ChildProcess | null | undefined} child
 */
export function stopProcess(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => {
      try { child.kill(); } catch {}
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

/**
 * Spawn a line-delimited JSON / JSON-RPC child process with AbortSignal support,
 * diagnostic stderr capture, pending RPC tracking, and deterministic teardown.
 *
 * @param {object} options
 * @param {string} options.binary
 * @param {string[]} options.args
 * @param {string} [options.cwd]
 * @param {Record<string, string>} [options.env]
 * @param {AbortSignal} [options.signal]
 * @param {(message: any, helpers: { writeLine: (v: unknown) => void; rpc: (method: string, params?: any) => Promise<any>; complete: () => void; fail: (err: unknown) => void }) => Promise<void> | void} options.onMessage
 */
export function spawnJsonLineProcess(options) {
  const { binary, args, cwd, env, signal, onMessage } = options;
  if (signal?.aborted) {
    const err = new DOMException('External CLI turn aborted', 'AbortError');
    const done = Promise.reject(err);
    done.catch(() => {});
    return {
      child: null,
      done,
      writeLine: () => false,
      rpc: () => Promise.reject(err),
      complete: () => {},
      fail: () => {},
      stop: () => {},
    };
  }
  const mergedEnv = {
    ...process.env,
    ...(env && typeof env === 'object' ? env : {}),
    PATH: searchPaths({ ...process.env, ...(env || {}) }).join(delimiter),
  };

  const child = spawn(binary, args, {
    ...(cwd ? { cwd } : {}),
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: mergedEnv,
  });

  let diagnostic = '';
  let sequence = 0;
  let settled = false;
  const pending = new Map();
  let resolveDone;
  let rejectDone;

  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const lines = createInterface({ input: child.stdout });

  const cleanup = () => {
    if (signal) signal.removeEventListener('abort', onAbort);
    lines.close();
    for (const entry of pending.values()) {
      entry.reject(new Error('External CLI process closed before RPC response'));
    }
    pending.clear();
    stopProcess(child);
  };

  const complete = () => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveDone();
  };

  const fail = (error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectDone(error);
  };

  const writeLine = (value) => {
    if (!settled && child.stdin.writable) {
      try {
        child.stdin.write(JSON.stringify(value) + '\n');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      if (settled) {
        reject(new Error('External CLI process is already closed'));
        return;
      }
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      if (!writeLine({ jsonrpc: '2.0', id, method, params })) {
        pending.delete(id);
        reject(new Error(`Failed to write RPC "${method}" to external CLI stdin`));
      }
    });

  const onAbort = () => {
    fail(new DOMException('External CLI turn aborted', 'AbortError'));
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + String(chunk)).slice(-4000);
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.on('close', (code) => {
    if (!settled) {
      fail(new Error(diagnostic.trim() || `External CLI process exited with code ${code}`));
    }
  });

  const helpers = { writeLine, rpc, complete, fail };
  let messageChain = Promise.resolve();

  lines.on('line', (line) => {
    if (settled || !line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      fail(new Error(`External CLI emitted invalid JSON: ${line.slice(0, 200)}`));
      return;
    }
    if (!msg.method && msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || 'RPC error'), { rpcCode: msg.error.code }));
      else entry.resolve(msg.result);
      return;
    }
    messageChain = messageChain
      .then(() => {
        if (settled) return;
        return onMessage(msg, helpers);
      })
      .catch(fail);
  });

  return {
    child,
    done,
    writeLine,
    rpc,
    complete,
    fail,
    stop: cleanup,
  };
}
