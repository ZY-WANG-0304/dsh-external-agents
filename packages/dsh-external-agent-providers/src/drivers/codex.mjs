import { backgroundSessions } from './background.mjs';
/**
 * Codex CLI (`codex app-server`) ExternalAgentDriver v1.
 * Zero `@deepseek-ai/*` imports.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { codexActivity } from '../activity.mjs';
import { createSkillRoot, removeSkillRoot } from '../skill-delivery.mjs';
import {
  formatExternalContextText,
} from '../turn-input-format.mjs';
import {
  findBinaryExecutable,
  searchPaths,
  spawnJsonLineProcess,
  stopProcess,
} from '../runtime-kit.mjs';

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
      let turnRequested = false;
      let announcedTurnId;
      let earlyNotifications = [];
      // An approval can precede the start reply. Reject known replay IDs
      // without waiting for a reply that may itself depend on this approval.
      const replayedTurns = new Set();
      let skillRoot = null;
      if (Array.isArray(input.skills) && input.skills.length > 0) {
        skillRoot = createSkillRoot(input.skills);
      }
      const inactive = (params) => {
        const turnId = params.turnId ?? params.turn?.id;
        if (params.threadId && activeThreadId && params.threadId !== activeThreadId) return true;
        if (!turnRequested) return true;
        if (!turnId) return false;
        if (activeTurnId) return turnId !== activeTurnId;
        return (
          replayedTurns.has(turnId) ||
          (announcedTurnId && turnId !== announcedTurnId)
        );
      };
      async function confirmEarlyTurn(turnId, helpers) {
        // A resumed/forked server may request approval before either start signal.
        // Check only its latest turn summary. RPC replies bypass onMessage.
        let timer;
        try {
          const latest = await Promise.race([
            helpers
              .rpc('thread/turns/list', { threadId: activeThreadId, limit: 1 })
              .then((page) => page.data?.[0], () => null),
            bootTurn.then(() => null),
            new Promise((resolve) => {
              timer = setTimeout(resolve, 2000);
            }),
          ]);
          if (activeTurnId) return activeTurnId === turnId;
          return latest?.status === 'inProgress' && latest.id === turnId;
        } finally {
          clearTimeout(timer);
        }
      }
      const latest = async threadId => (await proc.rpc('thread/turns/list', { threadId, limit: 1 }, undefined, 5000)).data?.[0];
      const tasks = background.turn(sink, async threadId => {
        const turn = await latest(threadId);
        if (!tasks.tasks.has(threadId) || !turn?.id || turn.status !== 'inProgress') return false;
        await proc.rpc('turn/interrupt', { threadId, turnId: turn.id }, undefined, 5000);
        return true;
      });
      const finishedCompactions = new Set();
      function notify(msg, helpers) {
        const params = msg.params || {};
        if (inactive(params) || tasks.detached) return;
        const { method } = msg;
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
        if (msg.method === 'thread/tokenUsage/updated') {
          const last = params.tokenUsage?.last;
          if (last) {
            const cacheReadTokens = Number.isSafeInteger(last.cachedInputTokens) && last.cachedInputTokens >= 0
              ? last.cachedInputTokens
              : undefined;
            const reasoningTokens = Number.isSafeInteger(last.reasoningOutputTokens) && last.reasoningOutputTokens > 0
              ? last.reasoningOutputTokens
              : undefined;
            const rawInput = last.inputTokens ?? last.totalTokens ?? 0;
            sink.emit({
              type: 'usage',
              usage: {
                inputTokens: cacheReadTokens !== undefined ? Math.max(0, rawInput - cacheReadTokens) : rawInput,
                outputTokens: last.outputTokens ?? 0,
                ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
                ...(typeof params.tokenUsage?.modelContextWindow === 'number'
                  ? { contextWindow: params.tokenUsage.modelContextWindow }
                  : {}),
              },
            });
          }
        }

        if (msg.method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
          sink.emit({ type: 'reasoning_delta', text: params.delta, itemId: params.itemId });
        }
        if (msg.method === 'item/reasoning/textDelta' && typeof params.delta === 'string') {
          sink.emit({
            type: 'reasoning_delta',
            text: params.delta,
            ...(params.itemId ? { itemId: `${params.itemId}:text` } : {}),
          });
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
            sink.emit({
              type: 'text_delta',
              text: item.text,
              itemId: item.id,
              phase: phases.get(item.id),
              replace: true,
            });
          }
        }

        if (msg.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          sink.emit({
            type: 'text_delta',
            text: params.delta,
            itemId: params.itemId,
            phase: phases.get(params.itemId),
          });
        }

        if (msg.method === 'turn/completed') {
          if (params.turn?.status === 'max_tokens') {
            sink.emit({ type: 'finish', reason: 'max-tokens' });
            tasks.finish(proc);
            return;
          }
          if (params.turn?.status !== 'completed') {
            const err = new Error(
              params.turn?.error?.message || `Codex turn ended with status ${params.turn?.status}`,
            );
            if (typeof params.turn?.error?.codexErrorInfo === 'string' && params.turn.error.codexErrorInfo) {
              err.code = `CODEX_${params.turn.error.codexErrorInfo.toUpperCase()}`;
            } else if (typeof params.turn?.status === 'string' && params.turn.status) {
              err.code = `CODEX_${params.turn.status.toUpperCase()}`;
            }
            throw err;
          }
          tasks.finish(proc);
        }
      }

      const proc = spawnJsonLineProcess({
        binary,
        args: ['app-server'],
        cwd: input.cwd,
        env: input.env,
        signal: input.signal,
        onMessage: async (msg, helpers) => {
          const params = msg.params || {};
          if (msg.id === undefined && msg.method === 'turn/completed' && tasks.tasks.has(params.threadId)) {
            settleChild(tasks, params.threadId, params.turn?.status);
            return;
          }
          if (tasks.detached) return;

          if (msg.id === undefined || !msg.method) {
            // The server may need an approval before replying to turn/start.
            // Never block the serial message queue on that reply.
            const id = params.turnId ?? params.turn?.id;
            const threadId = activeThreadId ?? input.externalSessionId;
            const matchesThread =
              (!activeThreadId && !turnRequested) ||
              !params.threadId ||
              params.threadId === threadId;
            if (!activeTurnId && (!turnRequested || earlyNotifications) && id && matchesThread) {
              if (!turnRequested || msg.method === 'turn/completed') {
                replayedTurns.add(id);
                if (announcedTurnId === id) announcedTurnId = undefined;
              } else if (msg.method === 'turn/started' && !replayedTurns.has(id)) {
                announcedTurnId = id;
              }
            }
            if (!turnRequested) return;
            if (earlyNotifications) earlyNotifications.push([msg, helpers]);
            else notify(msg, helpers);
            return;
          }
          const turnId = params.turnId ?? params.turn?.id;
          const ambiguous =
            Boolean(input.externalSessionId || input.forkFromSessionId) &&
            turnId &&
            !activeTurnId &&
            !announcedTurnId;
          if (inactive(params) || (ambiguous && !(await confirmEarlyTurn(turnId, helpers)))) {
            helpers.writeLine({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32602, message: 'Inactive Codex turn' },
            });
            return;
          }
          let result;
          if (msg.method === 'mcpServer/elicitation/request') {
            let decision;
            if (params.mode === 'url') {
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
            const isCommand = msg.method === 'item/commandExecution/requestApproval';
            const toolName = isCommand ? 'codex_command' : 'codex_file_change';
            const decision = isPlanMode
              ? { allow: false }
              : await sink.request({
                  kind: 'approval',
                  toolName,
                  reason: isCommand
                    ? `Codex requests permission to execute command: ${params.command || '(command)'}`
                    : 'Codex requests permission to modify workspace files',
                  detail: JSON.stringify(params),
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
        },
      });

      const bootTurn = (async () => {
        await initializeCodex(proc);

        if (skillRoot) {
          try {
            await proc.rpc('skills/extraRoots/set', { extraRoots: [skillRoot] });
          } catch (error) {
            sink.emit({
              type: 'notice',
              text: `DSH skills could not be registered with this Codex version: ${
                error instanceof Error ? error.message : String(error)
              }`,
            });
          }
        }

        const mcpConfig = {};
        if (input.mcpServers && typeof input.mcpServers === 'object') {
          for (const [name, server] of Object.entries(input.mcpServers)) {
            if (isPlanMode && name !== HOST_MCP_SERVER_NAME) continue;
            if (!server || typeof server !== 'object') continue;
            if (server.transport === 'streamable-http' || (typeof server.url === 'string' && server.url)) {
              mcpConfig[`mcp_servers.${name}`] = {
                url: String(server.url || ''),
                ...(server.headers && typeof server.headers === 'object'
                  ? { http_headers: { ...server.headers } }
                  : {}),
              };
            } else {
              mcpConfig[`mcp_servers.${name}`] = {
                command: String(server.command || ''),
                args: Array.isArray(server.args) ? server.args : [],
                env: server.env && typeof server.env === 'object' ? { ...server.env } : {},
                ...(typeof server.cwd === 'string' && server.cwd ? { cwd: server.cwd } : {}),
              };
            }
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
            })
          : input.externalSessionId
            ? await proc.rpc('thread/resume', { ...setup, threadId: input.externalSessionId })
            : await proc.rpc('thread/start', setup);
        activeThreadId = thread.thread.id;
        for (const turn of thread.thread.turns ?? []) replayedTurns.add(turn.id);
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
        let started;
        turnRequested = true;
        if ((isPlanMode || input.externalSessionId || input.forkFromSessionId) && resolvedModel) {
          try {
            started = await proc.rpc('turn/start', {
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
          } catch {
            // Fallback cleanly for Codex versions without experimental `collaborationMode`;
            // `sandbox: 'read-only'` + `developerInstructions` still enforce plan mode.
            started = await proc.rpc('turn/start', baseTurnParams);
          }
        } else {
          started = await proc.rpc('turn/start', baseTurnParams);
        }
        activeTurnId = started?.turn?.id ?? null;
        if (activeTurnId) {
          replayedTurns.clear();
          sink.emit({ type: 'turn_bound', turnId: activeTurnId });
        }
        const queued = earlyNotifications;
        earlyNotifications = null;
        for (const [msg, helpers] of queued) notify(msg, helpers);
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
