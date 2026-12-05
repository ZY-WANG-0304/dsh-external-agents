/**
 * Local CLI discovery, dynamic model/effort probing, and protocol execution
 * for Codex (`codex app-server`), Claude Code (`claude` stream-json), and
 * Antigravity (`agy acp`).
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { acpActivity, claudeActivity, codexActivity } from './activity.mjs';

/** Canonical CLI engine identifiers. */
export const CLI_ENGINES = Object.freeze(['codex', 'claude', 'antigravity']);

/** Binary names per CLI engine. */
export const CLI_BINARIES = Object.freeze({
  codex: 'codex',
  claude: 'claude',
  antigravity: 'agy',
});

/** DSH virtual LLM provider route prefix -> engine mapping. */
export const PROVIDER_ROUTE_BY_ENGINE = Object.freeze({
  codex: 'local-codex',
  claude: 'local-claude',
  antigravity: 'local-antigravity',
});

export const ENGINE_BY_PROVIDER_ROUTE = Object.freeze({
  'local-codex': 'codex',
  'local-claude': 'claude',
  'local-antigravity': 'antigravity',
});

export const PROVIDER_DISPLAY_NAMES = Object.freeze({
  'local-codex': 'Codex CLI',
  'local-claude': 'Claude Code',
  'local-antigravity': 'Antigravity',
});

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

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
 * Locate an executable binary for a given CLI engine.
 * @param {'codex' | 'claude' | 'antigravity'} engine
 * @param {Record<string, string | undefined>} [overrides]
 * @returns {string | undefined}
 */
export function findExecutable(engine, overrides = {}) {
  const explicit = overrides[engine];
  if (typeof explicit === 'string' && explicit.length > 0) {
    try {
      accessSync(explicit, constants.X_OK);
      if (statSync(explicit).isFile()) return explicit;
    } catch {
      return undefined;
    }
  }
  const binaryName = CLI_BINARIES[engine];
  if (!binaryName) return undefined;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const directory of searchPaths()) {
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
 * @param {import('node:child_process').ChildProcess} child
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
 * Create a fresh mutable provider catalog store with sensible fallbacks.
 */
export function createInitialCatalogs() {
  return {
    codex: {
      models: [],
      reasoning: [...DEFAULT_EFFORTS, 'ultra'],
      permissions: ['default', 'readOnly', 'full'],
      modelReasoning: {},
      modelLabels: {},
    },
    claude: {
      models: ['sonnet', 'opus', 'haiku'],
      reasoning: [...DEFAULT_EFFORTS],
      permissions: ['default', 'readOnly', 'full'],
      modelReasoning: {
        sonnet: ['low', 'medium', 'high'],
        opus: ['low', 'medium', 'high', 'max'],
        haiku: ['low', 'medium', 'high'],
      },
      modelLabels: {
        sonnet: 'Claude Sonnet',
        opus: 'Claude Opus',
        haiku: 'Claude Haiku',
      },
    },
    antigravity: {
      models: [],
      reasoning: [...DEFAULT_EFFORTS],
      permissions: ['default', 'full'],
      modelReasoning: {},
      modelLabels: {},
    },
  };
}

/**
 * Read Codex local models cache (`~/.codex/models_cache.json`) synchronously as fast warm start.
 * @param {ReturnType<typeof createInitialCatalogs>} catalogs
 */
export function loadCodexModelsCache(catalogs) {
  try {
    const cachePath = join(
      process.env.CODEX_HOME || join(homedir(), '.codex'),
      'models_cache.json',
    );
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(parsed?.models)) return false;
    const labels = {};
    const efforts = {};
    for (const model of parsed.models) {
      if (model?.visibility !== 'list' || typeof model?.slug !== 'string') continue;
      labels[model.slug] = model.display_name || model.slug;
      efforts[model.slug] = Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels
            .map((entry) => entry?.effort)
            .filter((level) => typeof level === 'string')
        : [];
    }
    const slugs = Object.keys(efforts);
    if (slugs.length > 0) {
      catalogs.codex.modelLabels = labels;
      catalogs.codex.modelReasoning = efforts;
      catalogs.codex.models = slugs;
      return true;
    }
  } catch {
    // Fresh installation without cache yet
  }
  return false;
}

/**
 * Probe a single CLI (`claude` or `codex`) for its live model catalog without starting a turn.
 * @param {'claude' | 'codex'} engine
 * @param {ReturnType<typeof createInitialCatalogs>} catalogs
 * @param {(engine: 'claude' | 'codex') => void} onChanged
 * @param {Record<string, string | undefined>} [binaryOverrides]
 */
function probeInteractiveCliModels(engine, catalogs, onChanged, binaryOverrides = {}) {
  const binary = findExecutable(engine, binaryOverrides);
  if (!binary) return () => {};
  const isClaude = engine === 'claude';
  const args = isClaude
    ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    : ['app-server'];
  const child = spawn(binary, args, {
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: { ...process.env, PATH: searchPaths().join(delimiter) },
  });
  const stop = () => stopProcess(child);
  const timer = setTimeout(stop, 12000);
  const writeLine = (value) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(value) + '\n');
  };
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stderr.resume();
  child.once('close', () => clearTimeout(timer));

  const labels = {};
  const reasoningMap = {};
  let listId = 2;
  const seenCursors = new Set();
  const lines = createInterface({ input: child.stdout });

  lines.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (!isClaude && msg.id === 1) {
        writeLine({ method: 'initialized' });
        writeLine({ id: listId, method: 'model/list', params: { limit: 100 } });
        return;
      }
      const rows = isClaude
        ? msg.response?.response?.models
        : msg.id === listId
          ? msg.result?.data
          : undefined;
      if (!Array.isArray(rows)) return;

      for (const row of rows) {
        const key = isClaude
          ? row.value === 'default'
            ? row.resolvedModel
            : row.value
          : row.model;
        if (typeof key !== 'string' || !key || row.hidden) continue;
        labels[key] =
          (isClaude && row.value === 'default' ? row.resolvedModel : row.displayName) || key;
        reasoningMap[key] = isClaude
          ? Array.isArray(row.supportedEffortLevels)
            ? row.supportedEffortLevels
            : []
          : Array.isArray(row.supportedReasoningEfforts)
            ? row.supportedReasoningEfforts
                .map((entry) => entry?.reasoningEffort)
                .filter((effort) => typeof effort === 'string')
            : [];
      }
      const cursor = msg.result?.nextCursor;
      if (!isClaude && typeof cursor === 'string' && cursor && !seenCursors.has(cursor)) {
        seenCursors.add(cursor);
        writeLine({ id: ++listId, method: 'model/list', params: { limit: 100, cursor } });
        return;
      }
      if (Object.keys(reasoningMap).length > 0) {
        catalogs[engine].modelLabels = labels;
        catalogs[engine].modelReasoning = reasoningMap;
        catalogs[engine].models = Object.keys(reasoningMap);
        onChanged(engine);
      }
      stop();
    } catch {
      stop();
    }
  });

  writeLine(
    isClaude
      ? {
          type: 'control_request',
          request_id: 'models',
          request: { subtype: 'initialize' },
        }
      : {
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'dsh-external-agents', version: '0.1.0' } },
        },
  );

  return () => {
    clearTimeout(timer);
    lines.close();
    stop();
  };
}

/**
 * Kick off background discovery for all installed local CLIs.
 * @param {ReturnType<typeof createInitialCatalogs>} catalogs
 * @param {(engine: 'codex' | 'claude' | 'antigravity') => void} onChanged
 * @param {Record<string, string | undefined>} [binaryOverrides]
 */
export function startCatalogDiscovery(catalogs, onChanged, binaryOverrides = {}) {
  if (loadCodexModelsCache(catalogs)) {
    onChanged('codex');
  }
  const stopClaude = probeInteractiveCliModels('claude', catalogs, onChanged, binaryOverrides);
  const stopCodex = probeInteractiveCliModels('codex', catalogs, onChanged, binaryOverrides);
  const agyAbort = new AbortController();
  const agyBinary = findExecutable('antigravity', binaryOverrides);
  if (agyBinary) {
    execFile(
      agyBinary,
      ['models'],
      { timeout: 15000, windowsHide: true, signal: agyAbort.signal },
      (error, stdout) => {
        if (error) return;
        const labels = {};
        const reasoningMap = {};
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.includes('\t')) continue;
          const [rawId, rawLabel] = line.split('\t');
          const id = rawId.trim();
          if (!id) continue;
          const match = /^(.*):(low|medium|high|xhigh|max)$/.exec(id);
          const key = match?.[1] || id;
          labels[key] =
            rawLabel?.trim().replace(/\s*\((low|medium|high|xhigh|max)\)$/i, '') || key;
          const efforts = (reasoningMap[key] ??= []);
          if (match && !efforts.includes(match[2])) efforts.push(match[2]);
        }
        const models = Object.keys(reasoningMap);
        if (models.length > 0) {
          catalogs.antigravity.modelLabels = labels;
          catalogs.antigravity.modelReasoning = reasoningMap;
          catalogs.antigravity.models = models;
          onChanged('antigravity');
        }
      },
    );
  }
  return () => {
    stopClaude();
    stopCodex();
    agyAbort.abort();
  };
}

/**
 * Format Codex `turn/start` or `turn/steer` input blocks with optional local images.
 * @param {string} text
 * @param {string[]} [imagePaths]
 */
function buildCodexInput(text, imagePaths = []) {
  return [
    { type: 'text', text },
    ...imagePaths
      .filter((filePath) => /\.(?:png|jpe?g|webp|gif)$/i.test(filePath))
      .map((filePath) => ({ type: 'localImage', path: filePath })),
  ];
}

/**
 * Execute a single turn against an external CLI engine (`codex`, `claude`, or `antigravity`).
 *
 * @param {object} run
 * @param {'codex' | 'claude' | 'antigravity'} run.engine
 * @param {string} run.cwd
 * @param {string} run.text
 * @param {string} [run.model]
 * @param {string} [run.reasoning]
 * @param {'default' | 'readOnly' | 'full'} [run.permission]
 * @param {string} [run.session]
 * @param {string[]} [run.attachmentPaths]
 * @param {{ command: string; args: string[]; env: Record<string, string> }} [run.bridge]
 * @param {Record<string, string | undefined>} [run.binaryOverrides]
 * @param {AbortSignal} run.signal
 * @param {(sessionId: string) => void} run.bind
 * @param {(send: (text: string, imagePaths?: string[]) => Promise<void>) => void} [run.onSteer]
 * @param {(role: 'assistant' | 'reasoning', text: string, info?: { id?: string; phase?: 'commentary' | 'final'; replace?: boolean }) => void} run.output
 * @param {(event: any) => void} [run.activity]
 * @param {(usage: { inputTokens: number; outputTokens?: number; contextWindow?: number }) => void} [run.usage]
 * @param {(request: { toolName: string; reason: string; detail: string; rawInput?: unknown }) => Promise<boolean>} run.approve
 */
export async function runExternalCliTurn(run) {
  const binary = findExecutable(run.engine, run.binaryOverrides);
  if (!binary) {
    throw new Error(`CLI binary "${CLI_BINARIES[run.engine]}" is not installed or not executable in PATH.`);
  }

  const isClaude = run.engine === 'claude';
  const isAcp = run.engine === 'antigravity';

  if (isAcp && run.permission === 'readOnly') {
    throw new Error('Antigravity CLI does not enforce a strict read-only sandbox mode; switch permission to workspace-write or full-access.');
  }

  let mcpConfigFile = null;
  if (isClaude && run.bridge && run.permission !== 'readOnly') {
    mcpConfigFile = join(tmpdir(), `dsh-external-agents-mcp-${randomUUID()}.json`);
    writeFileSync(
      mcpConfigFile,
      JSON.stringify({ mcpServers: { dsh_orchestrator: run.bridge } }),
      { mode: 0o600 },
    );
  }

  const args = isClaude
    ? [
        '-p',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--permission-mode',
        run.permission === 'full'
          ? 'bypassPermissions'
          : run.permission === 'readOnly'
            ? 'plan'
            : 'default',
        ...(run.permission === 'readOnly'
          ? [
              '--tools',
              'Read,Grep,Glob',
              '--strict-mcp-config',
              '--mcp-config',
              '{"mcpServers":{}}',
            ]
          : []),
        ...(run.reasoning ? ['--effort', run.reasoning] : []),
        ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile] : []),
        '--permission-prompt-tool',
        'stdio',
        ...(run.model ? ['--model', run.model] : []),
        ...(run.session ? ['--resume', run.session] : []),
      ]
    : isAcp
      ? ['acp']
      : ['app-server'];

  let child;
  try {
    child = spawn(binary, args, {
      cwd: run.cwd,
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...process.env, PATH: searchPaths().join(delimiter) },
    });
  } catch (error) {
    if (mcpConfigFile) {
      try { rmSync(mcpConfigFile, { force: true }); } catch {}
    }
    throw error;
  }

  let currentInputTokens = 0;
  let currentOutputTokens = 0;
  let currentModel = '';
  let diagnostic = '';
  let sequence = 0;
  const pending = new Map();
  let settled = false;
  let complete;
  let fail;
  const done = new Promise((resolve, reject) => {
    complete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
  });

  const writeLine = (value) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(value) + '\n');
  };

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      writeLine({ jsonrpc: '2.0', id, method, params });
    });

  const onAbort = () => {
    const abortError = new DOMException('External CLI turn aborted', 'AbortError');
    fail(abortError);
  };
  run.signal.addEventListener('abort', onAbort, { once: true });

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

  const phases = new Map();
  let receivedText = false;
  let loadingHistory = false;

  async function handleMessage(msg) {
    const params = msg.params || {};
    if (isClaude) {
      if (typeof msg.session_id === 'string' && msg.session_id) run.bind(msg.session_id);
      if (msg.type === 'control_request') {
        const request = msg.request;
        const toolName = String(request?.tool_name || 'claude_tool');
        const detail = `${toolName}\n${JSON.stringify(request?.input ?? {})}`;
        const allow =
          request?.subtype === 'can_use_tool' &&
          (await run.approve({
            toolName,
            reason: `Claude Code requests permission to run ${toolName}`,
            detail,
            rawInput: request?.input,
          }));
        writeLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: msg.request_id,
            response: allow
              ? { behavior: 'allow', updatedInput: request.input }
              : { behavior: 'deny', message: 'User rejected approval' },
          },
        });
        return;
      }
      if (msg.type === 'user' || msg.type === 'assistant') {
        for (const item of msg.message?.content || []) {
          if (msg.type === 'assistant' && item?.type === 'thinking' && typeof item.thinking === 'string') {
            run.output('reasoning', item.thinking, { id: msg.message?.id });
          }
          if (msg.type === 'assistant' && item?.type === 'text' && typeof item.text === 'string') {
            run.output('assistant', item.text, { id: msg.message?.id });
            receivedText = true;
          }
          const activity = claudeActivity(item);
          if (activity) run.activity?.(activity);
        }
      }
      if (msg.type === 'system' && msg.subtype === 'api_retry') {
        const attempt = msg.attempt ?? '?';
        const maxRetries = msg.max_retries ?? '?';
        const status = msg.error_status ? `HTTP ${msg.error_status}` : (msg.error || 'retry');
        const delaySec = typeof msg.retry_delay_ms === 'number' ? ` (${Math.round(msg.retry_delay_ms / 1000)}s)` : '';
        run.output('reasoning', `\n[Claude API ${status} — retrying ${attempt}/${maxRetries}${delaySec}]\n`, {
          id: `claude-retry-${attempt}`,
        });
      }
      if (msg.type === 'assistant' && msg.message?.usage) {
        const usage = msg.message.usage;
        currentInputTokens =
          (usage.input_tokens || 0) +
          (usage.cache_read_input_tokens || 0) +
          (usage.cache_creation_input_tokens || 0);
        currentOutputTokens += usage.output_tokens || 0;
        currentModel = msg.message.model || currentModel;
      }
      if (msg.type === 'result') {
        const contextWindow = msg.modelUsage?.[currentModel]?.contextWindow;
        if (currentInputTokens > 0 || currentOutputTokens > 0 || contextWindow) {
          run.usage?.({
            inputTokens: currentInputTokens,
            outputTokens: currentOutputTokens,
            ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
          });
        }
        if (msg.is_error) {
          throw new Error(msg.result || msg.errors?.join('\n') || 'Claude execution failed');
        }
        if (!receivedText && typeof msg.result === 'string' && msg.result) {
          run.output('assistant', msg.result);
        }
        complete();
      }
      return;
    }

    if (!msg.method && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || 'RPC error'));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.id !== undefined && msg.method) {
      let result;
      if (msg.method === 'mcpServer/elicitation/request') {
        const allow =
          params.mode !== 'url' &&
          (await run.approve({
            toolName: 'mcp_elicitation',
            reason: String(params.message || 'MCP server requests confirmation'),
            detail: JSON.stringify(params),
            rawInput: params,
          }));
        result = { action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null };
      } else if (msg.method === 'session/request_permission') {
        const allowOnce = params.options?.find((option) => option?.kind === 'allow_once');
        const toolName = String(params.toolCall?.title || 'antigravity_tool');
        const allow =
          Boolean(allowOnce) &&
          (run.permission === 'full' ||
            (await run.approve({
              toolName,
              reason: `Antigravity requests permission for ${toolName}`,
              detail: `${toolName}\n${JSON.stringify(params.toolCall?.rawInput ?? {})}`,
              rawInput: params.toolCall?.rawInput,
            })));
        result = {
          outcome: allow
            ? { outcome: 'selected', optionId: allowOnce.optionId }
            : { outcome: 'cancelled' },
        };
      } else if (
        msg.method === 'item/commandExecution/requestApproval' ||
        msg.method === 'item/fileChange/requestApproval'
      ) {
        const isCommand = msg.method === 'item/commandExecution/requestApproval';
        const toolName = isCommand ? 'codex_command' : 'codex_file_change';
        const allow = await run.approve({
          toolName,
          reason: isCommand
            ? `Codex requests permission to execute command: ${params.command || '(command)'}`
            : 'Codex requests permission to modify workspace files',
          detail: JSON.stringify(params),
          rawInput: params,
        });
        result = { decision: allow ? 'accept' : 'decline' };
      } else {
        writeLine({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Unsupported request' },
        });
        return;
      }
      writeLine({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }

    if (loadingHistory && msg.method === 'session/update') return;

    const update = params.update;
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      run.output('assistant', update.content.text);
    }
    if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      run.output('reasoning', update.content.text);
    }

    const activity = acpActivity(update) || codexActivity(msg.method, params);
    if (activity) run.activity?.(activity);

    if (msg.method === 'thread/tokenUsage/updated') {
      const last = params.tokenUsage?.last;
      if (last) {
        run.usage?.({
          inputTokens: last.inputTokens ?? last.totalTokens ?? 0,
          outputTokens: last.outputTokens ?? 0,
          ...(typeof params.tokenUsage?.modelContextWindow === 'number'
            ? { contextWindow: params.tokenUsage.modelContextWindow }
            : {}),
        });
      }
    }

    if (msg.method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
      run.output('reasoning', params.delta, { id: params.itemId });
    }

    const item = params.item;
    if (item?.type === 'agentMessage' && item.id) {
      const phase =
        item.phase === 'commentary'
          ? 'commentary'
          : item.phase === 'final_answer'
            ? 'final'
            : undefined;
      if (phase) phases.set(item.id, phase);
      if (msg.method === 'item/completed' && typeof item.text === 'string' && item.text) {
        run.output('assistant', item.text, {
          id: item.id,
          phase: phases.get(item.id),
          replace: true,
        });
      }
    }
    if (msg.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      run.output('assistant', params.delta, {
        id: params.itemId,
        phase: phases.get(params.itemId),
      });
    }
    if (msg.method === 'turn/completed') {
      if (params.turn?.status !== 'completed') {
        throw new Error(params.turn?.error?.message || `Codex turn ended with status ${params.turn?.status}`);
      }
      complete();
    }
  }

  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    try {
      void handleMessage(JSON.parse(line)).catch(fail);
    } catch {
      fail(new Error(`External CLI emitted invalid JSON: ${line.slice(0, 200)}`));
    }
  });

  async function start() {
    if (isClaude) {
      writeLine({
        type: 'user',
        message: { role: 'user', content: run.text },
        parent_tool_use_id: null,
        session_id: '',
      });
      return;
    }

    if (isAcp) {
      const info = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-external-agents', version: '0.1.0' },
      });
      const mcpServers = run.bridge
        ? [
            {
              name: 'dsh_orchestrator',
              command: run.bridge.command,
              args: run.bridge.args,
              env: Object.entries(run.bridge.env || {}).map(([name, value]) => ({ name, value })),
            },
          ]
        : [];
      const setup = { cwd: run.cwd, mcpServers };
      let sessionId = run.session;
      let metadata;
      if (sessionId) {
        if (!info?.agentCapabilities?.loadSession) {
          throw new Error('Installed Antigravity CLI does not support session/load');
        }
        loadingHistory = true;
        metadata = await rpc('session/load', { ...setup, sessionId });
        loadingHistory = false;
      } else {
        metadata = await rpc('session/new', setup);
        sessionId = metadata.sessionId;
      }
      run.bind(sessionId);
      if (run.model || run.reasoning) {
        const availableIds = Array.isArray(metadata?.models?.availableModels)
          ? metadata.models.availableModels.map((entry) => entry.modelId)
          : [];
        const current = run.model || metadata?.models?.currentModelId || '';
        const base = current.replace(/:(low|medium|high|xhigh|max)$/, '');
        const targetModelId = run.reasoning
          ? `${base}:${run.reasoning}`
          : availableIds.find((id) => id === current || id.startsWith(`${current}:`)) || current;
        if (availableIds.length > 0 && !availableIds.includes(targetModelId)) {
          throw new Error(`Antigravity does not support model/effort combination "${targetModelId}"`);
        }
        await rpc('session/set_model', { sessionId, modelId: targetModelId });
      }
      const result = await rpc('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: run.text }],
      });
      if (result?.stopReason === 'cancelled') {
        throw new DOMException('Antigravity cancelled turn', 'AbortError');
      }
      if (result?.stopReason && result.stopReason !== 'end_turn') {
        throw new Error(`Antigravity stopped early: ${result.stopReason}`);
      }
      complete();
      return;
    }

    // Codex app-server protocol
    await rpc('initialize', { clientInfo: { name: 'dsh-external-agents', version: '0.1.0' } });
    writeLine({ method: 'initialized' });
    const setup = {
      cwd: run.cwd,
      ...(run.model ? { model: run.model } : {}),
      ...(run.bridge ? { config: { 'mcp_servers.dsh_orchestrator': run.bridge } } : {}),
      sandbox:
        run.permission === 'readOnly'
          ? 'read-only'
          : run.permission === 'full'
            ? 'danger-full-access'
            : 'workspace-write',
      approvalPolicy: run.permission === 'default' || !run.permission ? 'on-request' : 'never',
    };
    const thread = run.session
      ? await rpc('thread/resume', { ...setup, threadId: run.session })
      : await rpc('thread/start', setup);
    const threadId = thread.thread.id;
    run.bind(threadId);
    const started = await rpc('turn/start', {
      threadId,
      input: buildCodexInput(run.text, run.attachmentPaths),
      ...(run.reasoning ? { effort: run.reasoning } : {}),
    });
    if (started?.turn?.id) {
      run.onSteer?.(async (steerText, imagePaths) => {
        await rpc('turn/steer', {
          threadId,
          expectedTurnId: started.turn.id,
          input: buildCodexInput(steerText, imagePaths),
        });
      });
    }
  }

  if (run.signal.aborted) {
    onAbort();
  } else {
    void start().catch(fail);
  }

  try {
    await done;
  } finally {
    run.signal.removeEventListener('abort', onAbort);
    lines.close();
    stopProcess(child);
    for (const entry of pending.values()) {
      entry.reject(new Error('External CLI session closed'));
    }
    pending.clear();
    if (mcpConfigFile) {
      try { rmSync(mcpConfigFile, { force: true }); } catch {}
    }
  }
}
