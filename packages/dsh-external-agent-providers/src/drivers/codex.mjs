/**
 * Codex CLI (`codex app-server`) ExternalAgentDriver v1.
 * Zero `@deepseek-ai/*` imports.
 */

import { backgroundSessions } from './background.mjs';
import { createSkillRoot, removeSkillRoot, spawnWithSkillRoot } from '../skill-delivery.mjs';
import { spawn } from 'node:child_process';
import { requireForkChild } from './fork.mjs';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { extractTextResult, formatPlanLines, normalizePlanTodos, normalizeStatus } from '../activity.mjs';
import {
  formatExternalContextText,
} from '../turn-input-format.mjs';
import {
  findBinaryExecutable,
  searchPaths,
  spawnJsonLineProcess,
  stopProcess,
} from '../runtime-kit.mjs';

function commandApprovalDetail(params) {
  const { cwd, reason, ...details } = params;
  for (const key of ['threadId', 'turnId', 'itemId', 'startedAtMs', 'kind']) delete details[key];
  if (params.command) {
    delete details.command;
    delete details.commandActions;
  }
  return [cwd && `Working directory: ${cwd}`, reason && `Reason: ${reason}`,
    Object.keys(details).length && JSON.stringify(details)].filter(Boolean).join('\n');
}

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const HOST_MCP_SERVER_NAME = 'dsh_host';
const CODEX_PLAN_DIRECTIVE =
  'Plan mode is active. Inspect the workspace and produce a clear, actionable implementation plan without modifying files or executing mutating commands. Wait for the user to disable Plan mode before making changes.';

function isDshHostCodexRequest(params) {
  if (!params || typeof params !== 'object') return false;
  const serverName = params.serverName ?? params.server ?? params.mcpServerName ?? '';
  if (serverName === HOST_MCP_SERVER_NAME) return true;
  const toolName = String(params.toolName || params.tool || '');
  return toolName.startsWith(`mcp__${HOST_MCP_SERVER_NAME}__`);
}

/**
 * Format Codex `turn/start` or `turn/steer` input blocks with optional local images.
 * Accepts both `{ path, mediaType?, name? }` objects (from DSH attachment references,
 * which may be extensionless content-addressed objects) and plain string paths.
 * @param {string} text
 * @param {Array<string | { path: string; mediaType?: string; name?: string }>} [attachments]
 */
function buildCodexInput(text, attachments = []) {
  const imageBlocks = [];
  const fallbackNotes = [];
  for (const item of attachments || []) {
    if (typeof item === 'string') {
      if (item && /\.(?:png|jpe?g|webp|gif)$/i.test(item)) {
        imageBlocks.push({ type: 'localImage', path: item });
      } else if (item) {
        fallbackNotes.push(`[Image attachment: ${item} at ${item}]`);
      }
      continue;
    }
    if (item && typeof item === 'object' && typeof item.path === 'string' && item.path) {
      const isSupportedImage =
        (typeof item.mediaType === 'string' && /^image\/(?:png|jpe?g|webp|gif)$/i.test(item.mediaType)) ||
        /\.(?:png|jpe?g|webp|gif)$/i.test(item.name || item.path);
      if (isSupportedImage) {
        imageBlocks.push({ type: 'localImage', path: item.path });
      } else {
        fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
      }
    }
  }
  const combinedText =
    fallbackNotes.length > 0
      ? `${fallbackNotes.join('\n')}${text ? `\n\n${text}` : ''}`
      : text;
  if (imageBlocks.length > 0 && !combinedText) {
    return imageBlocks;
  }
  return [{ type: 'text', text: combinedText }, ...imageBlocks];
}

function buildCodexInputFromItems(items) {
  const blocks = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'context') {
      const formatted = formatExternalContextText(item);
      if (formatted || item.attachments?.length) {
        blocks.push(...buildCodexInput(formatted, item.attachments || []));
      }
      continue;
    }
    if (item.kind === 'prefix' || item.kind === 'handoff') {
      if (typeof item.text === 'string' && item.text) {
        blocks.push({ type: 'text', text: item.text });
      }
      continue;
    }
    if (item.kind === 'user') {
      blocks.push(...buildCodexInput(item.text || '', item.attachments || []));
      continue;
    }
    if (item.kind === 'retry') {
      blocks.push({ type: 'text', text: 'Continue.' });
    }
  }
  return blocks;
}

/**
 * Read Codex local models cache (`~/.codex/models_cache.json`) synchronously for warm start.
 */
export function readCodexModelsCache() {
  try {
    const cachePath = join(
      process.env.CODEX_HOME || join(homedir(), '.codex'),
      'models_cache.json',
    );
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(parsed?.models)) return [];
    const entries = [];
    for (const model of parsed.models) {
      if (model?.visibility !== 'list' || typeof model?.slug !== 'string') continue;
      entries.push({
        id: model.slug,
        name: model.display_name || model.slug,
        reasoningEfforts: Array.isArray(model.supported_reasoning_levels)
          ? model.supported_reasoning_levels
              .map((entry) => entry?.effort)
              .filter((level) => typeof level === 'string')
          : [],
        inputModalities: ['text', 'image'],
      });
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Probe `codex app-server` for live models via `model/list`.
 * @param {() => string | undefined} resolveBinary
 * @param {(models: any[]) => void} onUpdate
 */
function probeCodexModels(resolveBinary, onUpdate, onDone) {
  const binary = resolveBinary();
  if (!binary) {
    onDone?.();
    return () => {};
  }
  const child = spawn(binary, ['app-server'], {
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: { ...process.env, PATH: searchPaths().join(delimiter) },
  });
  const lines = createInterface({ input: child.stdout });
  const stop = () => {
    clearTimeout(timer);
    lines.close();
    stopProcess(child);
  };
  const timer = setTimeout(stop, 12000);
  timer.unref?.();
  const writeLine = (value) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(value) + '\n');
  };
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stderr.resume();
  child.once('close', () => {
    clearTimeout(timer);
    lines.close();
    onDone?.();
  });

  const entries = [];
  const seenModels = new Set();
  const seenCursors = new Set();
  let listId = 2;

  lines.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        writeLine({ method: 'initialized' });
        writeLine({ id: listId, method: 'model/list', params: { limit: 100 } });
        return;
      }
      const rows = msg.id === listId ? msg.result?.data : undefined;
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        const id = row?.model;
        if (typeof id !== 'string' || !id || row.hidden || seenModels.has(id)) continue;
        seenModels.add(id);
        entries.push({
          id,
          name: row.displayName || id,
          reasoningEfforts: Array.isArray(row.supportedReasoningEfforts)
            ? row.supportedReasoningEfforts
                .map((entry) => entry?.reasoningEffort)
                .filter((effort) => typeof effort === 'string')
            : [],
          inputModalities: ['text', 'image'],
        });
      }
      const cursor = msg.result?.nextCursor;
      if (typeof cursor === 'string' && cursor && !seenCursors.has(cursor)) {
        seenCursors.add(cursor);
        writeLine({ id: ++listId, method: 'model/list', params: { limit: 100, cursor } });
        return;
      }
      if (entries.length > 0) onUpdate(entries);
      stop();
    } catch {
      stop();
    }
  });

  writeLine({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'dsh-external-agents', version: '0.1.0' } },
  });

  return stop;
}

async function initializeCodex(proc) {
  await proc.rpc('initialize', {
    clientInfo: { name: 'dsh-external-agents', version: '0.1.0' },
    capabilities: { experimentalApi: true },
  });
  proc.writeLine({ method: 'initialized' });
}

function codexPermissions(input, isPlanMode = false) {
  const isReadOnly = input.permission === 'readOnly';
  return {
    sandbox:
      isReadOnly || isPlanMode
        ? 'read-only'
        : input.permission === 'full'
          ? 'danger-full-access'
          : 'workspace-write',
    approvalPolicy:
      isReadOnly || isPlanMode
        ? 'on-request'
        : input.permission === 'default' || !input.permission
          ? 'on-request'
          : 'never',
  };
}

async function compactThread(binary, input, sink) {
  const { externalSessionId: threadId, operationId: id } = input;
  if (!threadId) throw new Error('Codex compaction requires a bound thread');
  if (!binary) throw new Error('Codex CLI is unavailable');
  const emit = activityStatus => sink.emit({
    type: 'activity', activity: { kind: 'compaction', toolName: 'compaction', trigger: 'manual', id, activityStatus },
  });
  const history = new Set();
  let sent = false;
  let acknowledged = false;
  let turnId, itemId, outcome;
  const proc = spawnJsonLineProcess({
    binary, args: ['app-server'], cwd: input.cwd, env: input.env, signal: input.signal,
    control: { driver: 'Codex', timeoutMs: 30_000, phases: {
      initialize: 'initialize', 'thread/resume': 'session', 'thread/compact/start': 'admission',
    } },
    captureMessageContext: () => sent,
    onMessage({ method, params = {}, id: requestId }, helpers, duringCompact) {
      if (requestId !== undefined) {
        helpers.writeLine({ jsonrpc: '2.0', id: requestId, error: { code: -32601, message: 'Unsupported request' } });
        return;
      }
      if (outcome || params.threadId !== threadId) return;
      const current = params.turnId ?? params.turn?.id;
      if (!current || (params.turn?.id && current !== params.turn.id)) return;
      if (!duringCompact) {
        history.add(current);
        return;
      }
      if (history.has(current) || (turnId && turnId !== current)) return;
      if (method === 'turn/started') turnId = current;
      if (method === 'error' && !params.willRetry) {
        throw new Error(params.error?.message || 'Codex compaction failed');
      }
      if (method === 'turn/completed') {
        if (params.turn.status === 'interrupted' && !params.turn.error && !params.error) {
          throw new DOMException('Codex compaction interrupted', 'AbortError');
        }
        if (params.turn.error || params.error || params.turn.status !== 'completed') {
          throw new Error(params.turn.error?.message || params.error?.message || 'Codex compaction failed');
        }
        outcome = 'unconfirmed';
      }
      const item = params.item;
      if (item?.type === 'contextCompaction' && item.id && method === 'item/started' && !itemId) {
        turnId = current;
        itemId = item.id;
        emit('running');
      }
      if (method === 'item/completed' && itemId && item?.type === 'contextCompaction' && item.id === itemId) {
        const activity = codexActivity(method, params);
        if (activity.activityStatus === 'interrupted') {
          throw new DOMException('Codex compaction interrupted', 'AbortError');
        }
        if (activity.isError) {
          throw new Error(item.error?.message || params.error?.message || 'Codex compaction failed');
        }
        if (activity.activityStatus === 'completed') outcome = 'completed';
      }
      // App Server can deliver both item notifications before the RPC reply.
      if (outcome && acknowledged) helpers.complete();
    },
  });
  const start = (async () => {
    await initializeCodex(proc);
    const { thread } = await proc.rpc('thread/resume', {
      threadId, cwd: input.cwd, model: input.model, ...codexPermissions(input),
    });
    if (thread?.id !== threadId) throw new Error('Codex resumed a different thread');
    for (const turn of thread.turns ?? []) history.add(turn.id);
    sent = true;
    await proc.rpc('thread/compact/start', { threadId });
    acknowledged = true;
    if (outcome) proc.complete();
  })();
  start.catch(proc.fail);
  try {
    await proc.done;
  } catch (error) {
    const timedOut = error.name === 'AbortError' && input.signal?.reason?.name === 'TimeoutError';
    if (sent && (timedOut || ['EXTERNAL_CONTROL_TIMEOUT', 'EXTERNAL_MISSING_TERMINAL', 'EXTERNAL_TRANSPORT_CLOSED',
      'EXTERNAL_DRAIN_TIMEOUT', 'EXTERNAL_INVALID_JSON', 'EPIPE', 'ECONNRESET'].includes(error.code))) {
      return { outcome: 'unconfirmed' };
    }
    if (itemId) emit(error.name === 'AbortError' ? 'interrupted' : 'failed');
    throw error;
  }
  if (outcome === 'completed') emit('completed');
  return { outcome: outcome ?? 'unconfirmed' };
}

/**
 * Create a Codex CLI `ExternalAgentDriver` v1 instance.
 * @param {{ binaryPath?: string }} [options]
 */
export function createCodexDriver(options = {}) {
  const background = backgroundSessions();
  let configuredBinaryPath = typeof options.binaryPath === 'string' ? options.binaryPath.trim() : '';
  const resolveBinary = () => findBinaryExecutable('codex', configuredBinaryPath || undefined);

  return {
    contractVersion: 1,
    id: 'codex',
    provider: {
      id: 'local-codex',
      displayName: 'Codex',
    },
    ui: {
      shortLabel: 'Codex',
      iconKey: 'codex',
    },
    ...background.api,
    capabilities: {
      backgroundEvents: true,
      resume: true,
      fork: true,
      forkAtTurn: true,
      steer: true,
      mcpServers: true,
      skills: true,
      reasoningEffort: true,
      systemPromptAppend: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text', 'image'],
    },
    defaultContextWindow: 200000,
    defaultReasoningEfforts: [...DEFAULT_EFFORTS],
    initialModels: [],
    isAvailable: () => Boolean(resolveBinary()),
    getBinaryPath: () => resolveBinary() ?? null,
    setBinaryPath: (nextPath) => {
      configuredBinaryPath = typeof nextPath === 'string' ? nextPath.trim() : '';
    },
    describeModel: ({ available }) =>
      available ? 'Local CLI (codex)' : 'Local CLI (codex — not installed)',
    discoverModels({ onUpdate, onDone }) {
      const cached = readCodexModelsCache();
      if (cached.length > 0) onUpdate(cached);
      return probeCodexModels(resolveBinary, onUpdate, onDone);
    },
    compact(input, sink) {
      return compactThread(resolveBinary(), input, sink);
    },
    startTurn(input, sink) {
      const binary = resolveBinary();
      if (!binary) {
        return {
          done: Promise.reject(
            new Error('CLI binary "codex" is not installed or not executable in PATH.'),
          ),
        };
      }

      const phases = new Map();
      const isPlanMode = Boolean(input.planMode);
      let activeThreadId = null;
      let activeTurnId = null;
      const counters = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
      const baseline = {};
      const reportUsage = ({ turnId, tokenUsage }) => {
        if (turnId && turnId !== activeTurnId) return;
        const { last, total, modelContextWindow } = tokenUsage ?? {};
        if (!last) return;
        for (const key of Object.keys(counters)) {
          const value = last[key] ?? (key === 'inputTokens' ? (last.totalTokens ?? 0) - (last.outputTokens ?? 0) : 0);
          if (Number.isSafeInteger(total?.[key])) {
            baseline[key] ??= total[key] - value - counters[key];
            counters[key] = Math.max(counters[key], total[key] - baseline[key]);
          } else if (Number.isSafeInteger(value) && value >= 0) {
            counters[key] += value;
          }
        }
        sink.emit({
          type: 'usage',
          usage: {
            inputTokens: Math.max(0, counters.inputTokens - counters.cachedInputTokens),
            cacheReadTokens: counters.cachedInputTokens,
            outputTokens: counters.outputTokens,
            ...(counters.reasoningOutputTokens > 0 ? { reasoningTokens: counters.reasoningOutputTokens } : {}),
            ...(typeof modelContextWindow === 'number' ? { contextWindow: modelContextWindow } : {}),
          },
        });
      };
      const inherited = Boolean(input.externalSessionId || input.forkFromSessionId);
      const replayed = new Set();
      let attempt;
      const ownsRequest = async (owner, turnId, helpers) => {
        if (owner.completed.has(turnId)) return false;
        if (owner.reply) return !owner.reply.error && (!turnId || turnId === owner.reply.result?.turn?.id);
        if (!turnId) return !inherited;
        if (owner.announced) return turnId === owner.announced;
        if (!inherited) return true;
        if (!owner.summary) {
          let timer;
          owner.summary = Promise.race([
            helpers.rpc('thread/turns/list', { threadId: activeThreadId, limit: 1 })
              .then(page => page?.data?.[0], () => null),
            owner.receipt.promise,
            new Promise(resolve => { timer = setTimeout(resolve, 2000); }),
          ]).finally(() => clearTimeout(timer));
        }
        const latest = await owner.summary;
        if (owner.reply) return !owner.reply.error && turnId === owner.reply.result?.turn?.id;
        return latest?.status === 'inProgress' && latest.id === turnId;
      };
      const matches = params => {
        const turnId = params.turnId ?? params.turn?.id;
        const expected = activeTurnId || attempt?.announced;
        return (!params.threadId || params.threadId === activeThreadId) && (!expected || !turnId || turnId === expected);
      };
      const latest = async threadId => (await proc.rpc('thread/turns/list', { threadId, limit: 1 }, undefined, 5000)).data?.[0];
      const tasks = background.turn(sink, async threadId => {
        const turn = await latest(threadId);
        if (!tasks.tasks.has(threadId) || !turn?.id || turn.status !== 'inProgress') return false;
        await proc.rpc('turn/interrupt', { threadId, turnId: turn.id }, undefined, 5000);
        return true;
      });
      const finishedCompactions = new Set();
      const deliver = ({ method, params = {} }) => {
        if (!attempt || input.signal?.aborted || !matches(params)) return;
        const bgTaskEvent = codexBackgroundTaskEvent(method, params);
        if (bgTaskEvent && bgTaskEvent.taskId !== activeThreadId) tasks.emit(bgTaskEvent);
        if (method === 'item/completed' && params.item?.type === 'collabAgentToolCall') {
          for (const [id, state] of Object.entries(params.item.agentsStates ?? {})) {
            if (tasks.tasks.has(id)) settleChild(tasks, id, state.status, state.message);
          }
        }
        const activity = codexActivity(method, params);
        if (activity?.kind === 'compaction') {
          if (params.threadId !== activeThreadId || !params.turnId || finishedCompactions.has(activity.id)) return;
          if (params.turnId === activeTurnId) activity.trigger = 'auto';
          if (activity.activityStatus !== 'running') finishedCompactions.add(activity.id);
        }
        if (activity) sink.emit({ type: 'activity', activity });
        if (method === 'thread/tokenUsage/updated') return reportUsage(params);
        if (method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
          sink.emit({ type: 'reasoning_delta', text: params.delta, itemId: params.itemId });
        }
        if (method === 'item/reasoning/textDelta' && typeof params.delta === 'string') {
          sink.emit({
            type: 'reasoning_delta',
            text: params.delta,
            ...(params.itemId ? { itemId: `${params.itemId}:text` } : {}),
          });
        }
        const item = params.item;
        if (item?.type === 'agentMessage' && item.id) {
          if (item.phase === 'commentary') phases.set(item.id, 'commentary');
          if (item.phase === 'final_answer') phases.set(item.id, 'final');
          if (method === 'item/completed' && typeof item.text === 'string' && item.text) {
            sink.emit({ type: 'text_delta', text: item.text, itemId: item.id, phase: phases.get(item.id), replace: true });
          }
        }
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          sink.emit({ type: 'text_delta', text: params.delta, itemId: params.itemId, phase: phases.get(params.itemId) });
        }
        if (method === 'turn/completed') {
          attempt = undefined;
          const { turn } = params;
          if (turn?.status === 'max_tokens') {
            sink.emit({ type: 'finish', reason: 'max-tokens' });
            proc.complete();
            return;
          }
          if (turn?.status !== 'completed') {
            const err = new Error(turn?.error?.message || `Codex turn ended with status ${turn?.status}`);
            if (typeof turn?.error?.codexErrorInfo === 'string' && turn.error.codexErrorInfo) {
              err.code = `CODEX_${turn.error.codexErrorInfo.toUpperCase()}`;
            } else if (typeof turn?.status === 'string' && turn.status) {
              err.code = `CODEX_${turn.status.toUpperCase()}`;
            }
            throw err;
          }
          tasks.finish(proc);
        }
      };

      const skillRoot = input.skills?.length ? createSkillRoot(input.skills) : null;
      const proc = spawnWithSkillRoot(spawnJsonLineProcess, {
        orderedResponses: ['turn/start'],
        captureMessageContext: () => attempt,
        control: {
          driver: 'Codex', timeoutMs: 30_000,
          phases: {
            initialize: 'initialize', 'skills/extraRoots/set': 'configuration', 'thread/start': 'session', 'thread/resume': 'session',
            'thread/fork': 'session', 'turn/start': 'admission',
          },
        },
        binary,
        args: ['app-server'],
        cwd: input.cwd,
        env: input.env,
        signal: input.signal,
        onMessage: async (msg, helpers, owner) => {
          const params = msg.params || {};
          if (msg.id === undefined && msg.method === 'turn/completed' && tasks.tasks.has(params.threadId)) {
            settleChild(tasks, params.threadId, params.turn?.status);
            return;
          }
          const turnId = params.turnId ?? params.turn?.id;
          if (!owner && inherited && turnId && msg.id === undefined && (!params.threadId ||
            params.threadId === (activeThreadId || input.externalSessionId || input.forkFromSessionId))) replayed.add(turnId);
          let foreign = !owner || owner !== attempt || (params.threadId && params.threadId !== activeThreadId) ||
            replayed.has(turnId) || (params.turnId && params.turn?.id && params.turnId !== params.turn.id) ||
            (!owner.early && !matches(params));

          if (msg.id !== undefined && msg.method) {
            if (!foreign && ['mcpServer/elicitation/request', 'item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(msg.method)) {
              foreign = !await ownsRequest(owner, turnId, helpers) || input.signal?.aborted || owner !== attempt;
            }
            let result;
            if (msg.method === 'mcpServer/elicitation/request') {
              if (!foreign) owner.executing = true;
              let decision;
              if (foreign || params.mode === 'url') {
                decision = { allow: false };
              } else if (isDshHostCodexRequest(params)) {
                // Avoid double approval: inner DSH `ctx.tools` handles native approvals
                // (and in Plan mode `dsh_host` only exposes strictly read-only host tools).
                decision = { allow: true };
              } else {
                decision = await sink.request({
                  kind: 'approval',
                  toolName: 'mcp_elicitation',
                  reason: String(params.message || 'MCP server requests confirmation'),
                  detail: JSON.stringify(params),
                  rawInput: params,
                });
              }
              const allow = Boolean(decision?.allow);
              result = {
                action: allow ? 'accept' : 'decline',
                content: allow ? {} : null,
                _meta: null,
              };
            } else if (
              msg.method === 'item/commandExecution/requestApproval' ||
              msg.method === 'item/fileChange/requestApproval'
            ) {
              if (!foreign) owner.executing = true;
              const isCommand = msg.method === 'item/commandExecution/requestApproval';
              const toolName = isCommand ? 'codex_command' : 'codex_file_change';
              const decision = foreign || isPlanMode
                ? { allow: false }
                : await sink.request({
                    kind: 'approval',
                    toolName,
                    reason: isCommand
                      ? `Codex requests permission to execute command: ${params.command || '(command)'}`
                      : 'Codex requests permission to modify workspace files',
                  detail: isCommand ? commandApprovalDetail(params) : JSON.stringify(params),
                    rawInput: params,
                  });
              result = { decision: decision?.allow ? 'accept' : 'decline' };
            } else {
              helpers.writeLine({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32601, message: 'Unsupported request' },
              });
              return;
            }
            helpers.writeLine({ jsonrpc: '2.0', id: msg.id, result });
            return;
          }

          if (foreign) return;
          if (!owner.early) {
            if (!activeTurnId && turnId && msg.method === 'turn/started') owner.announced = turnId;
            return deliver(msg);
          }
          if (turnId && msg.method === 'turn/started') owner.announced = turnId;
          if (turnId && msg.method === 'turn/completed') {
            owner.completed.add(turnId);
            if (owner.announced === turnId) owner.announced = undefined;
          }
          if (msg.method === 'turn/started' || msg.method === 'turn/completed' || codexActivity(msg.method, params)) {
            owner.executing = true;
          }
          owner.size += JSON.stringify(msg).length;
          if (owner.early.length >= 4096 || owner.size > 4 * 1024 * 1024) {
            throw new Error('Codex admission notification buffer exceeded');
          }
          owner.early.push(msg);
        },
      }, skillRoot);

      const bootTurn = (async () => {
        await initializeCodex(proc);

        if (skillRoot) {
          try {
            await proc.rpc('skills/extraRoots/set', { extraRoots: [skillRoot] });
          } catch (error) {
            if (error.rpcCode !== -32601) throw error;
            sink.emit({ type: 'notice', phase: 'preparation', text: 'This Codex version does not support extra skill roots.' });
          }
        }
        const mcpConfig = {};
        if (input.mcpServers && typeof input.mcpServers === 'object') {
          for (const [name, server] of Object.entries(input.mcpServers)) {
            if (isPlanMode && name !== HOST_MCP_SERVER_NAME) continue;
            mcpConfig[`mcp_servers.${name}`] = server.transport === 'streamable-http'
              ? { url: server.url, http_headers: server.headers ?? {} }
              : server;
          }
        }
        const instructionParts = [];
        if (typeof input.systemPromptAppend === 'string' && input.systemPromptAppend.trim()) {
          instructionParts.push(input.systemPromptAppend.trim());
        }
        if (isPlanMode) {
          instructionParts.push(CODEX_PLAN_DIRECTIVE);
        }
        const developerInstructions =
          instructionParts.length > 0 ? instructionParts.join('\n\n') : undefined;
        const setup = {
          cwd: input.cwd,
          ...(input.model ? { model: input.model } : {}),
          ...(developerInstructions ? { developerInstructions } : {}),
          ...(Object.keys(mcpConfig).length > 0 ? { config: mcpConfig } : {}),
          ...codexPermissions(input, isPlanMode),
        };
        const thread = input.forkFromSessionId
          ? await proc.rpc('thread/fork', {
              ...setup,
              threadId: input.forkFromSessionId,
              ...(input.forkAtTurnId ? { lastTurnId: input.forkAtTurnId } : {}),
            }).catch(cause => {
              if (cause.rpcCode !== -32601) throw cause;
              throw Object.assign(new Error('Codex fork unavailable', { cause }), { code: 'EXTERNAL_FORK_UNAVAILABLE' });
            })
          : input.externalSessionId
            ? await proc.rpc('thread/resume', { ...setup, threadId: input.externalSessionId }).catch(cause => {
                if (cause.rpcCode !== -32600 || cause.message !== `no rollout found for thread id ${input.externalSessionId}`) throw cause;
                throw Object.assign(new Error('Codex thread unavailable', { cause }), { code: 'EXTERNAL_RESUME_UNAVAILABLE' });
              })
            : await proc.rpc('thread/start', setup);
        activeThreadId = input.forkFromSessionId
          ? requireForkChild(input.forkFromSessionId, thread?.thread?.id)
          : thread.thread.id;
        if (inherited) {
          for (const turn of thread.thread.turns ?? []) if (turn?.id) replayed.add(turn.id);
        }
        tasks.id = activeThreadId;
        sink.emit({ type: 'session_bound', sessionId: activeThreadId });
        const hasStructuredItems = Array.isArray(input.items) && input.items.length > 0;
        const turnInput = hasStructuredItems
          ? buildCodexInputFromItems(input.items)
          : buildCodexInput(input.prompt, input.attachments || []);
        if (hasStructuredItems && turnInput.length === 0) {
          throw new Error('Turn input contains no deliverable items after provider filtering');
        }
        const baseTurnParams = {
          threadId: activeThreadId,
          input: turnInput,
          ...(input.reasoningEffort ? { effort: input.reasoningEffort } : {}),
        };
        const resolvedModel = input.model || thread?.model || thread?.thread?.model;
        const start = params => {
          const owner = { early: [], size: 0, executing: false, completed: new Set(), receipt: Promise.withResolvers() };
          attempt = owner;
          return proc.rpc('turn/start', params, reply => {
            owner.reply = reply;
            owner.receipt.resolve();
          });
        };
        let started;
        if ((isPlanMode || input.externalSessionId || input.forkFromSessionId) && resolvedModel) {
          try {
            started = await start({
              ...baseTurnParams,
              collaborationMode: {
                mode: isPlanMode ? 'plan' : 'default',
                settings: {
                  model: resolvedModel,
                  reasoning_effort: input.reasoningEffort || null,
                  developer_instructions: developerInstructions || null,
                },
              },
            });
          } catch (error) {
            if (attempt.executing || input.signal?.aborted || error.rpcCode !== -32602 || !/collaboration.?mode/i.test(error.message)) throw error;
            // Fallback cleanly for Codex versions without experimental `collaborationMode`;
            // `sandbox: 'read-only'` + `developerInstructions` still enforce plan mode.
            started = await start(baseTurnParams);
          }
        } else {
          started = await start(baseTurnParams);
        }
        activeTurnId = started?.turn?.id ?? null;
        if (replayed.has(activeTurnId)) throw new Error('Codex admitted a historical turn');
        if (activeTurnId) {
          sink.emit({ type: 'turn_bound', turnId: activeTurnId });
        }
        const early = attempt.early;
        attempt.early = undefined;
        for (const notification of early) deliver(notification);
      })();

      // Child notifications may not be subscribed on the parent connection.
      let polling = false;
      const misses = new Map();
      const timer = setInterval(async () => {
        if (polling || !tasks.tasks.size) return;
        polling = true;
        try {
          await Promise.all([...tasks.tasks].map(async id => {
            const turn = await latest(id).catch(() => null);
            if (!tasks.tasks.has(id)) return;
            if (turn) {
              misses.delete(id);
              settleChild(tasks, id, turn.status);
            } else if (tasks.detached) {
              misses.set(id, (misses.get(id) ?? 0) + 1);
              if (misses.get(id) >= 5) tasks.emit({ type: 'task_notification', taskId: id, status: 'lost', summary: 'Child turn unavailable' });
            }
          }));
        } finally { polling = false; }
      }, 3000);
      proc.done.then(() => clearInterval(timer), () => clearInterval(timer));
      const done = Promise.all([bootTurn, tasks.watch(proc)]).then(() => undefined).finally(() => removeSkillRoot(skillRoot));
      bootTurn.catch((err) => proc.fail(err));

      return {
        done,
        steer: async (steerText, steerImagePaths = [], steerItems) => {
          if (!activeThreadId || !activeTurnId) return false;
          const hasStructuredSteer = Array.isArray(steerItems) && steerItems.length > 0;
          const steerInput = hasStructuredSteer
            ? buildCodexInputFromItems(steerItems)
            : buildCodexInput(steerText, steerImagePaths);
          if (hasStructuredSteer && steerInput.length === 0) return false;
          await proc.rpc('turn/steer', {
            threadId: activeThreadId,
            expectedTurnId: activeTurnId,
            input: steerInput,
          });
          return true;
        },
      };
    },
  };
}

/**
 * Normalize one Codex `app-server` notification into a structured activity event.
 * @param {string} method
 * @param {any} params
 */
export function codexActivity(method, params) {
  if (!params || typeof params !== 'object') return undefined;
  if (method === 'turn/plan/updated') {
    const todos = normalizePlanTodos(params.plan);
    return {
      id: 'plan',
      kind: 'plan',
      toolName: 'plan',
      arguments: { plan: params.plan ?? [] },
      ...(todos.length > 0 ? { todos } : {}),
      text: 'Task plan',
      detail: formatPlanLines(params.plan),
      activityStatus: 'reported',
    };
  }
  if (method !== 'item/started' && method !== 'item/completed') return undefined;
  const item = params.item;
  if (!item?.id) return undefined;
  const activityStatus = normalizeStatus(
    item.status,
    method === 'item/started' ? 'running' : 'completed',
  );
  const isError =
    activityStatus === 'failed' ||
    activityStatus === 'declined' ||
    activityStatus === 'interrupted';
  const base = {
    id: String(item.id),
    activityStatus,
    isError,
  };
  switch (item.type) {
    case 'commandExecution':
      return {
        ...base,
        kind: 'command',
        toolName: 'codex_command',
        arguments: { command: item.command ?? '' },
        text: item.command || 'command',
        detail: typeof item.aggregatedOutput === 'string'
          ? item.aggregatedOutput.slice(-8000)
          : undefined,
      };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map((change) => change?.path).filter(Boolean);
      const diffSections = [];
      const structuredChanges = [];
      for (const change of changes) {
        if (!change || typeof change !== 'object') continue;
        const path = typeof change.path === 'string' ? change.path : '';
        const kind = typeof change.kind === 'string' ? change.kind : undefined;
        const diff = typeof change.diff === 'string' ? change.diff.slice(0, 8000) : undefined;
        if (path || diff) {
          structuredChanges.push({ ...(path ? { path } : {}), ...(kind ? { kind } : {}), ...(diff ? { diff } : {}) });
        }
        if (diff) {
          diffSections.push(path ? `--- ${path}\n${diff}` : diff);
        }
      }
      const detail = diffSections.length > 0
        ? diffSections.join('\n\n').slice(0, 8000)
        : (paths.join('\n') || undefined);
      return {
        ...base,
        kind: 'file',
        toolName: 'codex_file_change',
        arguments: { paths },
        text: paths.length > 0 ? `Edit ${paths.join(', ')}` : 'File change',
        detail,
        ...(structuredChanges.length > 0 ? { meta: { kind: 'file-change', changes: structuredChanges } } : {}),
      };
    }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const label = [item.server || item.namespace, item.tool].filter(Boolean).join('.');
      return {
        ...base,
        kind: 'tool',
        toolName: label || 'mcp_tool',
        arguments: item.arguments && typeof item.arguments === 'object' ? item.arguments : {},
        text: label || 'MCP tool',
        detail: extractTextResult(item.result?.content ?? item.output),
      };
    }
    case 'collabAgentToolCall':
      return {
        ...base,
        kind: 'agent',
        toolName: item.tool || 'subagent',
        arguments: { prompt: item.prompt ?? '' },
        text: item.tool || 'Subagent',
        detail: item.prompt,
      };
    case 'subAgentActivity':
      return {
        ...base,
        kind: 'agent',
        toolName: 'subagent',
        arguments: { agentPath: item.agentPath ?? '' },
        text: item.agentPath || 'Subagent',
        detail: typeof item.kind === 'string' ? item.kind : undefined,
      };
    case 'contextCompaction': {
      const failed = Boolean((isError && activityStatus !== 'interrupted') || item.error || params.error);
      return {
        ...base,
        kind: 'compaction',
        trigger: 'unknown',
        activityStatus: failed ? 'failed' : method === 'item/started' ? 'running' : activityStatus,
        isError: failed,
        toolName: 'compaction',
        arguments: {},
        text: 'Context compaction',
      };
    }
    case 'plan':
      return {
        ...base,
        kind: 'plan',
        toolName: 'plan',
        arguments: {},
        text: 'Plan',
        detail: item.text,
      };
    case 'webSearch':
      return {
        ...base,
        kind: 'tool',
        toolName: 'web_search',
        arguments: { query: item.query ?? '' },
        text: item.query || 'Web search',
        detail: item.query,
      };
    default:
      return undefined;
  }
}

// Codex app-server exposes child threads through collabAgentToolCall.
// A unifiedExec processId alone does not mean a command is detached.
export function codexBackgroundTaskEvent(method, { item, threadId } = {}) {
  if (method !== 'item/completed' || item?.type !== 'collabAgentToolCall' ||
      item.tool !== 'spawnAgent' || item.status !== 'completed' ||
      !threadId || item.senderThreadId !== threadId) return;
  const taskId = item.receiverThreadIds?.[0];
  if (!taskId || taskId === threadId) return;
  return { type: 'task_started', taskId, kind: 'agent', description: item.prompt || taskId };
}

function settleChild(tasks, taskId, state, summary) {
  const status = { completed: 'completed', failed: 'failed', errored: 'failed',
    interrupted: 'interrupted', shutdown: 'killed', notFound: 'interrupted' }[state];
  if (status) tasks.emit({ type: 'task_notification', taskId, status, ...(summary ? { summary } : {}) });
}
