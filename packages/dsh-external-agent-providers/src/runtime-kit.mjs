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
  const { binary, args, cwd, env, signal, onMessage, control } = options;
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
  let transportClosed = false;
  let inputError;
  let drainTimer, exitTimer;
  const pending = new Map();
  let resolveDone;
  let rejectDone;

  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const lines = createInterface({ input: child.stdout });

  let handlingRequest = false;
  const armDeadline = (entry) => {
    if (!entry.phase || entry.received || handlingRequest) return;
    entry.started = performance.now();
    entry.timer = setTimeout(() => {
      const { driver, timeoutMs } = control;
      const { method, phase } = entry;
      fail(Object.assign(new Error(`${driver} ${phase} RPC ${method} timed out after ${timeoutMs}ms`), {
        code: 'EXTERNAL_CONTROL_TIMEOUT', driver, phase, method, timeoutMs,
      }));
    }, entry.remaining);
  };

  const closeTransport = (cause) => {
    transportClosed = true;
    for (const [id, entry] of pending) {
      if (!settled && entry.received) continue;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(cause ?? Object.assign(new Error(`External CLI process closed before RPC response: ${entry.method}`), {
        code: 'EXTERNAL_TRANSPORT_CLOSED', method: entry.method, phase: entry.phase,
      }));
    }
  };

  const cleanup = (cause) => {
    clearTimeout(drainTimer);
    clearTimeout(exitTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    lines.close();
    closeTransport(cause);
    if (!options.gracefulStopMs || child.exitCode !== null || child.signalCode) {
      stopProcess(child);
      return;
    }
    // Claude owns background shells in separate process groups. Let its
    // SIGTERM handler stop them before escalating an unresponsive CLI.
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        stopProcess(child);
        resolve();
      }, options.gracefulStopMs);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  };

  const complete = () => {
    if (settled) return;
    settled = true;
    const closing = cleanup();
    if (closing) closing.then(resolveDone, rejectDone);
    else resolveDone();
  };

  const fail = (error) => {
    if (settled) return;
    settled = true;
    const closing = cleanup(error);
    if (closing) closing.then(() => rejectDone(error), rejectDone);
    else rejectDone(error);
  };

  const writeLine = (value) => {
    if (!inputError && !transportClosed && child.stdin.writable) {
      try {
        child.stdin.write(JSON.stringify(value) + '\n');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };

  const rpc = (method, params, onReceived, timeoutMs) =>
    new Promise((resolve, reject) => {
      if (inputError) return reject(inputError);
      if (transportClosed) {
        reject(new Error('External CLI process is already closed'));
        return;
      }
      const id = ++sequence;
      const phase = control && Object.hasOwn(control.phases, method) ? control.phases[method] : undefined;
      const entry = { resolve, reject, method, phase, remaining: control?.timeoutMs, onReceived };
      pending.set(id, entry);
      if (!writeLine({ jsonrpc: '2.0', id, method, params })) {
        pending.delete(id);
        reject(Object.assign(new Error(`Failed to write RPC "${method}" to external CLI stdin`), {
          code: 'EXTERNAL_WRITE_FAILED', method, phase,
        }));
        return;
      }
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`Background RPC timed out: ${method}`));
        }, timeoutMs);
      } else armDeadline(entry);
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
  lines.on('error', fail);

  const helpers = { writeLine, rpc, complete, fail };
  let messageChain = Promise.resolve();

  const boundDrain = () => {
    drainTimer ??= setTimeout(() => {
      fail(Object.assign(new Error('External CLI transport drain timed out after 15000ms'), {
        code: 'EXTERNAL_DRAIN_TIMEOUT', phase: 'drain', timeoutMs: 15_000,
      }));
    }, 15_000);
  };
  const missingTerminal = () => {
    const reason = child.signalCode ? `exited on signal ${child.signalCode}`
      : child.exitCode !== null ? `exited with code ${child.exitCode}` : 'closed stdout before completion';
    fail(Object.assign(new Error(diagnostic.trim() || `External CLI process ${reason}`), {
      code: 'EXTERNAL_MISSING_TERMINAL', exitCode: child.exitCode, signal: child.signalCode,
    }));
  };
  const drain = () => {
    if (transportClosed) return;
    closeTransport();
    boundDrain();
    messageChain.then(() => {
      if (settled) return;
      exitTimer = setTimeout(missingTerminal, child.exitCode !== null || child.signalCode ? 0 : 100);
    });
  };
  child.once('exit', () => {
    if (settled) return;
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') return fail(error);
      }
    }
    boundDrain();
  });
  child.stdout.once('end', drain);
  child.once('close', drain);

  lines.on('line', (line) => {
    if (settled || inputError || !line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // Preserve earlier notifications and let RPC consumers settle before reporting corruption.
      // Block outbound requests immediately, even while earlier replies drain.
      inputError = Object.assign(new Error('External CLI emitted invalid JSON'), { code: 'EXTERNAL_INVALID_JSON' });
      boundDrain();
      messageChain = messageChain.then(() => new Promise(resolve => setImmediate(resolve))).then(() => fail(inputError));
      return;
    }
    if (!msg?.method && msg?.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      if (entry.received) return;
      entry.received = true;
      clearTimeout(entry.timer);
      entry.timer = undefined;
      if (entry.onReceived) {
        try { entry.onReceived(msg); } catch (error) { return fail(error); }
      }
      const deliver = () => {
        if (!pending.delete(msg.id)) return;
        if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || 'RPC error'), {
          code: 'EXTERNAL_RPC_ERROR', rpcCode: msg.error.code, method: entry.method, phase: entry.phase,
        }));
        else entry.resolve(msg.result);
      };
      if (options.orderedResponses?.includes(entry.method)) messageChain = messageChain.then(deliver);
      else deliver();
      return;
    }
    const context = options.captureMessageContext?.();
    messageChain = messageChain
      .then(async () => {
        if (settled) return;
        if (!control || !msg?.method || msg.id === undefined) return onMessage(msg, helpers, context);
        handlingRequest = true;
        for (const entry of pending.values()) {
          if (!entry.phase || !entry.timer) continue;
          clearTimeout(entry.timer);
          entry.remaining -= performance.now() - entry.started;
        }
        try {
          await onMessage(msg, helpers, context);
        } finally {
          handlingRequest = false;
          for (const entry of pending.values()) armDeadline(entry);
        }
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
    detachTurn() { signal?.removeEventListener('abort', onAbort); },
    stop: onAbort,
  };
}
