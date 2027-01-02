/**
 * Claude Code (`claude` stream-json) ExternalAgentDriver v1.
 * Zero `@deepseek-ai/*` imports.
 */

import { backgroundSessions } from './background.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeActivity } from '../activity.mjs';
import { createClaudeSkillHome, removeSkillRoot } from '../skill-delivery.mjs';
import {
  formatExternalContextText,
  isSingleXmlElement,
} from '../turn-input-format.mjs';
import {
  findBinaryExecutable,
  searchPaths,
  spawnJsonLineProcess,
  stopProcess,
} from '../runtime-kit.mjs';

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const HOST_MCP_TOOL_PREFIX = 'mcp__dsh_host__';
const HOST_MCP_SERVER_NAME = 'dsh_host';
const MAX_INLINE_IMAGE_BASE64_CHARS = 5 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = Math.floor((MAX_INLINE_IMAGE_BASE64_CHARS * 3) / 4);
const CLAUDE_READONLY_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
  'WebSearch',
  'TodoRead',
]);

function isDshHostMcpTool(toolName) {
  return typeof toolName === 'string' && toolName.startsWith(HOST_MCP_TOOL_PREFIX);
}

function inferImageMediaType(hint) {
  const normalized = String(hint || '').toLowerCase();
  if (normalized.endsWith('.png')) return 'image/png';
  if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) return 'image/jpeg';
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.gif')) return 'image/gif';
  return undefined;
}

function normalizeAttachmentItem(item) {
  if (typeof item === 'string' && item) {
    return { path: item, mediaType: inferImageMediaType(item), name: undefined };
  }
  if (item && typeof item === 'object' && typeof item.path === 'string' && item.path) {
    return {
      path: item.path,
      mediaType:
        (typeof item.mediaType === 'string' && item.mediaType) ||
        inferImageMediaType(item.name) ||
        inferImageMediaType(item.path),
      name: typeof item.name === 'string' && item.name ? item.name : undefined,
    };
  }
  return null;
}

/**
 * Build Claude `stream-json` user message `content`: plain string when there are no
 * image attachments, or Anthropic ContentBlock[] with base64 images + text.
 * @param {string} promptText
 * @param {Array<string | { path: string; mediaType?: string; name?: string }>} [attachments]
 */
function buildClaudeUserContent(promptText, attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return promptText;
  }
  const imageBlocks = [];
  const fallbackNotes = [];
  for (const raw of attachments) {
    const item = normalizeAttachmentItem(raw);
    if (!item) continue;
    const mediaType = item.mediaType || 'image/png';
    try {
      const info = statSync(item.path);
      if (!info.isFile() || info.size <= 0 || info.size > MAX_INLINE_IMAGE_BYTES) {
        fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
        continue;
      }
      const bytes = readFileSync(item.path);
      const base64 = bytes.toString('base64');
      if (base64.length > MAX_INLINE_IMAGE_BASE64_CHARS) {
        fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
        continue;
      }
      imageBlocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mediaType,
          data: base64,
        },
      });
    } catch {
      fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
    }
  }
  const combinedText =
    fallbackNotes.length > 0
      ? `${fallbackNotes.join('\n')}${promptText ? `\n\n${promptText}` : ''}`
      : promptText;
  if (imageBlocks.length === 0) {
    return combinedText;
  }
  return combinedText ? [...imageBlocks, { type: 'text', text: combinedText }] : imageBlocks;
}

const CLAUDE_LEADING_SLASH_SKILL_RE = /^\/([A-Za-z0-9._:-]+)(?:$|\s)/;

function wrapClaudeSystemReminder(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  if (isSingleXmlElement(trimmed, 'system-reminder')) return text;
  return `<system-reminder>\n${text}\n</system-reminder>`;
}

function formatClaudeContextText(item) {
  const formatted = formatExternalContextText(item);
  return formatted ? wrapClaudeSystemReminder(formatted) : '';
}

function toClaudeBlocks(text, attachments = []) {
  const built = buildClaudeUserContent(text, attachments);
  if (Array.isArray(built)) return built;
  return built ? [{ type: 'text', text: built }] : [];
}

function buildClaudeUserContentFromItems(items, { nativeSkillNames = new Set() } = {}) {
  const blocks = [];
  const leadingSlashSkills = new Set();
  const userItems = items.filter((item) => item?.kind === 'user');
  const singleUserItem = userItems.length === 1 ? userItems[0] : null;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'context') {
      if (item.source === 'skill-invocation' && item.label && leadingSlashSkills.has(item.label)) continue;
      const formatted = formatClaudeContextText(item);
      if (formatted || item.attachments?.length) {
        blocks.push(...toClaudeBlocks(formatted, item.attachments || []));
      }
      continue;
    }
    if (item.kind === 'prefix' || item.kind === 'handoff') {
      if (typeof item.text === 'string' && item.text.trim()) {
        const note = item.kind === 'handoff' && item.text.includes('<active-background-tasks>')
          ? '\nDSH tracks active tasks across CLI processes. A resume scan reporting a listed task as stopped does not confirm termination. Check its latest host status before restarting it.'
          : '';
        blocks.push({ type: 'text', text: wrapClaudeSystemReminder(item.text + note) });
      }
      continue;
    }
    if (item.kind === 'user') {
      const userBlocks = toClaudeBlocks(item.text || '', item.attachments || []);
      // Only skip a matching skill-invocation when this is the sole user item,
      // appears as the very first deliverable block, and its first emitted block
      // is text starting with `/<skill>` (not preceded by an image or fallback note).
      if (
        item === singleUserItem &&
        blocks.length === 0 &&
        nativeSkillNames.size > 0 &&
        userBlocks[0]?.type === 'text'
      ) {
        const match = userBlocks[0].text.trimStart().match(CLAUDE_LEADING_SLASH_SKILL_RE);
        if (match && nativeSkillNames.has(match[1])) {
          leadingSlashSkills.add(match[1]);
        }
      }
      blocks.push(...userBlocks);
      continue;
    }
    if (item.kind === 'retry') {
      blocks.push({ type: 'text', text: 'Continue.' });
    }
  }
  if (blocks.length === 0) return null;
  if (blocks.length === 1 && blocks[0].type === 'text') return blocks[0].text;
  return blocks;
}

const INITIAL_CLAUDE_MODELS = [
  { id: 'sonnet', name: 'Claude Sonnet', reasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'opus', name: 'Claude Opus', reasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'haiku', name: 'Claude Haiku', reasoningEfforts: ['low', 'medium', 'high'] },
];

/**
 * Probe `claude` CLI for live models via `control_request initialize`.
 * @param {() => string | undefined} resolveBinary
 * @param {(models: any[]) => void} onUpdate
 */
function probeClaudeModels(resolveBinary, onUpdate, onDone) {
  const binary = resolveBinary();
  if (!binary) {
    onDone?.();
    return () => {};
  }
  const child = spawn(
    binary,
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
    {
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...process.env, PATH: searchPaths().join(delimiter) },
    },
  );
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
  lines.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      const rows = msg.response?.response?.models;
      if (!Array.isArray(rows)) return;
      const entries = [];
      const seen = new Set();
      for (const row of rows) {
        const id = row?.value === 'default' ? row.resolvedModel : row?.value;
        if (typeof id !== 'string' || !id || row.hidden || seen.has(id)) continue;
        seen.add(id);
        entries.push({
          id,
          name: (row.value === 'default' ? row.resolvedModel : row.displayName) || id,
          reasoningEfforts: Array.isArray(row.supportedEffortLevels)
            ? row.supportedEffortLevels.filter((e) => typeof e === 'string')
            : [],
        });
      }
      if (entries.length > 0) onUpdate(entries);
      stop();
    } catch {
      stop();
    }
  });

  writeLine({
    type: 'control_request',
    request_id: 'models',
    request: { subtype: 'initialize' },
  });

  return stop;
}

function claudeStreamArgs(input, isPlanMode = false) {
  return [
    '-p',
    '--verbose',
    '--include-partial-messages',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--permission-mode',
    isPlanMode
      ? 'plan'
      : input.permission === 'full'
        ? 'bypassPermissions'
        : input.permission === 'readOnly'
          ? 'manual'
          : 'acceptEdits',
  ];
}

function compactStats(metadata) {
  const stats = {};
  for (const [key, value] of Object.entries({
    beforeTokens: metadata.pre_tokens, afterTokens: metadata.post_tokens, durationMs: metadata.duration_ms,
  })) {
    if (Number.isSafeInteger(value) && value >= 0) stats[key] = value;
  }
  return stats;
}

function emitCompact(sink, id, activityStatus, trigger, stats) {
  sink.emit({ type: 'activity', activity: {
    id, kind: 'compaction', toolName: 'compaction', activityStatus, trigger, ...stats,
  } });
}

function isCompactStart(msg) {
  return msg.type === 'system' && msg.subtype === 'status' && msg.status === 'compacting';
}

function isCompactBoundary(msg) {
  return msg.type === 'system' && msg.subtype === 'compact_boundary';
}

function isReplay(seen, msg) {
  if (!msg.uuid) return false;
  if (seen.has(msg.uuid)) return true;
  seen.add(msg.uuid);
  return false;
}

async function compactClaude(binary, input, sink) {
  const { operationId, externalSessionId, cwd, env, signal } = input;
  if (!externalSessionId?.trim()) throw new Error('Claude compact requires an existing session');
  if (!binary) throw new Error('CLI binary "claude" is not installed or not executable in PATH.');
  const initId = randomUUID();
  const seen = new Set();
  let sent = false;
  let started = false;
  let boundaryStats;
  let result = { outcome: 'unconfirmed' };
  const proc = spawnJsonLineProcess({
    binary, cwd, env, signal, gracefulStopMs: 3000,
    args: [...claudeStreamArgs(input), '--permission-prompt-tool', 'stdio',
      ...(input.model ? ['--model', input.model] : []), '--resume', externalSessionId],
    // A batch buffered before the initialize response was handled is still replay.
    captureMessageContext: () => sent,
    onMessage(msg, helpers, afterSend) {
      if (msg.type === 'control_response' && msg.response?.request_id === initId && !sent) {
        if (msg.response.subtype !== 'success') throw new Error(msg.response.error || 'Claude initialization failed');
        sent = helpers.writeLine({ type: 'user', message: { role: 'user', content: '/compact' },
          parent_tool_use_id: null, session_id: '' });
        if (!sent) throw new Error('Failed to write Claude compact command');
        return;
      }
      if (msg.type === 'control_request') {
        helpers.writeLine({ type: 'control_response', response: { request_id: msg.request_id,
          subtype: 'success', response: { behavior: 'deny', message: 'No tools during compaction' } } });
        return;
      }
      if (msg.session_id && msg.session_id !== externalSessionId) return;
      // Record recovery UUIDs before checking whether this command was sent.
      if (isReplay(seen, msg) || !afterSend) return;
      if (msg.type === 'result' && (msg.is_error || msg.subtype?.startsWith('error'))) {
        throw new Error(msg.result || msg.errors?.join('\n') || 'Claude compaction failed');
      }
      if (msg.session_id !== externalSessionId) return;
      if (isCompactStart(msg) && !started) {
        started = true;
        emitCompact(sink, operationId, 'running', 'manual');
      } else if (started && isCompactBoundary(msg) && msg.compact_metadata?.trigger === 'manual') {
        boundaryStats ??= compactStats(msg.compact_metadata);
      } else if (msg.type === 'result' && msg.subtype === 'success') {
        const empty = msg.num_turns === 0 && !msg.result;
        if (!empty || !boundaryStats) return;
        result = { outcome: 'completed', ...boundaryStats };
        helpers.complete();
      }
    },
  });
  if (!proc.writeLine({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } })) {
    proc.fail(new Error('Failed to initialize Claude compact'));
  }
  try {
    await proc.done;
  } catch (error) {
    const timedOut = error.name === 'AbortError' && signal?.reason?.name === 'TimeoutError';
    const disconnected = ['EXTERNAL_MISSING_TERMINAL', 'EXTERNAL_DRAIN_TIMEOUT', 'EXTERNAL_INVALID_JSON', 'EPIPE', 'ECONNRESET']
      .includes(error.code);
    if (sent && (timedOut || disconnected)) {
      return { outcome: 'unconfirmed' };
    }
    if (started) emitCompact(sink, operationId, 'failed', 'manual');
    throw error;
  }
  if (result.outcome === 'completed') emitCompact(sink, operationId, 'completed', 'manual', boundaryStats);
  return result;
}

/**
 * Create a Claude Code `ExternalAgentDriver` v1 instance.
 * @param {{ binaryPath?: string }} [options]
 */
export function createClaudeDriver(options = {}) {
  const background = backgroundSessions();
  let configuredBinaryPath = typeof options.binaryPath === 'string' ? options.binaryPath.trim() : '';
  const resolveBinary = () => findBinaryExecutable('claude', configuredBinaryPath || undefined);

  return {
    contractVersion: 1,
    id: 'claude',
    provider: {
      id: 'local-claude',
      displayName: 'Claude Code',
    },
    ui: {
      shortLabel: 'Claude',
      iconKey: 'claude',
    },
    ...background.api,
    capabilities: {
      backgroundEvents: true,
      resume: true,
      fork: true,
      forkAtTurn: false,
      steer: false,
      mcpServers: true,
      skills: true,
      reasoningEffort: true,
      systemPromptAppend: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text', 'image'],
    },
    defaultContextWindow: 200000,
    defaultReasoningEfforts: [...DEFAULT_EFFORTS],
    initialModels: INITIAL_CLAUDE_MODELS,
    isAvailable: () => Boolean(resolveBinary()),
    getBinaryPath: () => resolveBinary() ?? null,
    setBinaryPath: (nextPath) => {
      configuredBinaryPath = typeof nextPath === 'string' ? nextPath.trim() : '';
    },
    describeModel: ({ available }) =>
      available ? 'Local CLI (claude)' : 'Local CLI (claude — not installed)',
    discoverModels({ onUpdate, onDone }) {
      return probeClaudeModels(resolveBinary, onUpdate, onDone);
    },
    compact(input, sink) {
      return compactClaude(resolveBinary(), input, sink);
    },
    startTurn(input, sink) {
      const binary = resolveBinary();
      if (!binary) {
        return {
          done: Promise.reject(
            new Error('CLI binary "claude" is not installed or not executable in PATH.'),
          ),
        };
      }
      if (input.signal?.aborted) {
        const err = new DOMException('External CLI turn aborted', 'AbortError');
        const done = Promise.reject(err);
        done.catch(() => {});
        return { done };
      }

      let mcpConfigFile = null;
      let skillHome = null;
      const isPlanMode = Boolean(input.planMode);
      const selectedMcpServers = {};
      if (input.mcpServers && typeof input.mcpServers === 'object') {
        for (const [name, server] of Object.entries(input.mcpServers)) {
          if (isPlanMode && name !== HOST_MCP_SERVER_NAME) continue;
          if (!server || typeof server !== 'object') continue;
          if (server.transport === 'streamable-http' || (typeof server.url === 'string' && server.url)) {
            selectedMcpServers[name] = {
              type: 'http',
              url: String(server.url || ''),
              ...(server.headers && typeof server.headers === 'object'
                ? { headers: { ...server.headers } }
                : {}),
            };
          } else {
            selectedMcpServers[name] = {
              command: String(server.command || ''),
              args: Array.isArray(server.args) ? server.args : [],
              env: server.env && typeof server.env === 'object' ? { ...server.env } : {},
              ...(typeof server.cwd === 'string' && server.cwd ? { cwd: server.cwd } : {}),
            };
          }
        }
      }
      const hasMcpServers = Object.keys(selectedMcpServers).length > 0;
      if (Array.isArray(input.skills) && input.skills.length > 0) {
        skillHome = createClaudeSkillHome(input.skills);
      }

      if (hasMcpServers) {
        mcpConfigFile = join(tmpdir(), `dsh-external-agents-mcp-${randomUUID()}.json`);
        writeFileSync(
          mcpConfigFile,
          JSON.stringify({ mcpServers: selectedMcpServers }),
          { mode: 0o600 },
        );
      }

      const cleanupMcpFile = () => {
        if (mcpConfigFile) {
          const fileToRemove = mcpConfigFile;
          mcpConfigFile = null;
          try { rmSync(fileToRemove, { force: true }); } catch {}
        }
        if (skillHome) {
          const dirToRemove = skillHome;
          skillHome = null;
          removeSkillRoot(dirToRemove);
        }
      };

      const args = [
        ...claudeStreamArgs(input, isPlanMode),
        ...(isPlanMode
          ? mcpConfigFile
            ? ['--strict-mcp-config', '--mcp-config', mcpConfigFile]
            : ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']
          : mcpConfigFile
            ? ['--mcp-config', mcpConfigFile]
            : []),
        ...(typeof input.systemPromptAppend === 'string' && input.systemPromptAppend.trim()
          ? ['--append-system-prompt', input.systemPromptAppend.trim()]
          : []),
        ...(input.reasoningEffort ? ['--effort', input.reasoningEffort] : []),
        '--permission-prompt-tool',
        'stdio',
        ...(input.model ? ['--model', input.model] : []),
        ...(input.forkFromSessionId
          ? ['--resume', input.forkFromSessionId, '--fork-session']
          : input.externalSessionId
            ? ['--resume', input.externalSessionId]
            : []),
      ];

      let currentInputTokens = 0;
      let currentOutputTokens = 0;
      let currentCacheReadTokens = 0;
      let currentCacheWriteTokens = 0;
      let hasCacheRead = false;
      let hasCacheWrite = false;
      let currentModel = '';
      let receivedText = false;
      const streamedContent = new Map();
      const streamedMessageIds = new Map();

      const recordStreamedBlock = (msgId, blockIdx, kind, deltaText) => {
        if (!msgId) return;
        let byIdx = streamedContent.get(msgId);
        if (!byIdx) {
          byIdx = new Map();
          streamedContent.set(msgId, byIdx);
        }
        const entry = byIdx.get(blockIdx);
        if (entry && entry.kind === kind) {
          entry.text += deltaText;
        } else {
          byIdx.set(blockIdx, { kind, text: deltaText, matched: false });
        }
      };

      const consumeStreamedBlock = (msgId, idx, kind, text) => {
        if (!msgId) return false;
        const byIdx = streamedContent.get(msgId);
        if (!byIdx) return false;
        const direct = byIdx.get(idx);
        if (direct && !direct.matched && direct.kind === kind && direct.text === text) {
          direct.matched = true;
          return true;
        }
        for (const entry of byIdx.values()) {
          if (!entry.matched && entry.kind === kind && entry.text === text) {
            entry.matched = true;
            return true;
          }
        }
        return false;
      };

      let proc;
      const hookId = randomUUID();
      const initId = randomUUID();
      let initialized = false;
      let promptSeen = false;
      const seenCompactions = new Set();
      let compactId;
      const stops = new Map();
      const tasks = background.turn(sink, taskId => {
        const requestId = randomUUID();
        if (!proc.writeLine({ type: 'control_request', request_id: requestId,
          request: { subtype: 'stop_task', task_id: taskId } })) return false;
        return new Promise(resolve => {
          const timer = setTimeout(() => finish(false), 5000);
          const finish = accepted => {
            clearTimeout(timer);
            stops.delete(requestId);
            resolve(accepted);
          };
          stops.set(requestId, { taskId, finish });
        });
      });
      const emitTask = event => {
        if (event.type === 'task_notification') {
          for (const pending of stops.values()) {
            if (pending.taskId === event.taskId) pending.finish(true);
          }
        }
        tasks.emit(event);
      };
      try {
        proc = spawnJsonLineProcess({
          binary,
          args,
          cwd: input.cwd,
          env: skillHome ? { ...(input.env || {}), CLAUDE_CONFIG_DIR: skillHome } : input.env,
          signal: input.signal,
          gracefulStopMs: 3000,
          onMessage: async (msg, helpers) => {
            // The callback belongs to this stdio connection only. It must be
            // answered even after the foreground sink has closed.
            if (msg.type === 'control_response' && stops.has(msg.response?.request_id)) {
              stops.get(msg.response.request_id).finish(msg.response.subtype === 'success');
              return;
            }
            if (msg.type === 'control_response' && msg.response?.request_id === initId) {
              if (msg.response.subtype !== 'success') throw new Error('Claude hook initialization failed');
              initialized = true;
              return;
            }
            if (msg.type === 'control_request' && msg.request?.subtype === 'hook_callback' &&
                msg.request.callback_id === hookId) {
              const allow = initialized && !promptSeen && !tasks.detached &&
                msg.request.input?.hook_event_name === 'UserPromptSubmit';
              if (allow) promptSeen = true;
              helpers.writeLine({ type: 'control_response', response: {
                subtype: 'success', request_id: msg.request_id,
                response: allow ? {} : { decision: 'block', reason: 'Host owns follow-up scheduling' },
              } });
              return;
            }
            if (isCompactStart(msg) || isCompactBoundary(msg)) {
              const resumedId = input.forkFromSessionId ? undefined : input.externalSessionId;
              const expected = tasks.id || resumedId;
              if (tasks.detached || !msg.session_id || (expected && msg.session_id !== expected)) return;
              if (isReplay(seenCompactions, msg) || (!promptSeen && (resumedId || input.forkFromSessionId))) return;
              if (isCompactStart(msg) && !compactId) {
                compactId = randomUUID();
                emitCompact(sink, compactId, 'running', 'unknown');
              } else if (isCompactBoundary(msg) && msg.compact_metadata?.trigger === 'auto') {
                emitCompact(sink, compactId ?? randomUUID(), 'completed', 'auto', compactStats(msg.compact_metadata));
                compactId = undefined;
              }
              return;
            }
            // Resume can replay old task notifications and results before initialization.
            if (!promptSeen && (input.externalSessionId || input.forkFromSessionId)) {
              // A historical empty result can follow initialize success but
              // precede the current UserPromptSubmit. Never swallow errors.
              if (msg.type === 'result' && msg.subtype === 'success' && !msg.is_error &&
                  msg.num_turns === 0 && !msg.result) return;
              if (!initialized && claudeBackgroundTaskEvent(msg)) return;
            }
            if (tasks.id && msg.session_id && msg.session_id !== tasks.id) return;
            if (tasks.detached) {
              const event = claudeBackgroundTaskEvent(msg);
              if (event) emitTask(event);
              return;
            }
            if (typeof msg.session_id === 'string' && msg.session_id) {
              tasks.id = msg.session_id;
              sink.emit({ type: 'session_bound', sessionId: msg.session_id });
            }

            if (msg.type === 'control_request') {
              const request = msg.request;
              const toolName = String(request?.tool_name || 'claude_tool');
              const detail = `${toolName}\n${JSON.stringify(request?.input ?? {})}`;
              let decision;
              if (request?.subtype !== 'can_use_tool') {
                decision = { allow: false, message: 'Unsupported control request' };
              } else if (isDshHostMcpTool(toolName)) {
                // Outer MCP shell approval is auto-allowed so DSH's inner `ctx.tools` approval card
                // remains the single source of truth (and in Plan mode `dsh_host` only exposes
                // strictly read-only host tools).
                decision = { allow: true, updatedInput: request?.input };
              } else if (isPlanMode && !CLAUDE_READONLY_TOOLS.has(toolName)) {
                decision = {
                  allow: false,
                  message:
                    'Plan mode is active: mutating tools are disabled until Plan mode is turned off.',
                };
              } else if (!isPlanMode && input.permission === 'full') {
                decision = { allow: true, updatedInput: request?.input };
              } else {
                decision = await sink.request({
                  kind: 'approval',
                  toolName,
                  reason: `Claude Code requests permission to run ${toolName}`,
                  detail,
                  rawInput: request?.input,
                });
              }
              helpers.writeLine({
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: msg.request_id,
                  response: decision?.allow
                    ? { behavior: 'allow', updatedInput: decision.updatedInput ?? request.input }
                    : { behavior: 'deny', message: decision?.message || 'User rejected approval' },
                },
              });
              return;
            }

            if (msg.type === 'stream_event' && msg.event && typeof msg.event === 'object') {
              const ev = msg.event;
              const streamKey = msg.parent_tool_use_id ?? '__root__';
              if (ev.type === 'message_start') {
                const nextId = typeof ev.message?.id === 'string' && ev.message.id ? ev.message.id : undefined;
                if (nextId) streamedMessageIds.set(streamKey, nextId);
                else streamedMessageIds.delete(streamKey);
              } else if (ev.type === 'message_stop') {
                streamedMessageIds.delete(streamKey);
              } else if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
                if (msg.parent_tool_use_id != null) return;
                const activeMsgId = streamedMessageIds.get(streamKey);
                const blockIdx = Number.isSafeInteger(ev.index) && ev.index >= 0 ? ev.index : 0;
                const blockItemId = activeMsgId ? `${activeMsgId}:${blockIdx}` : undefined;
                if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string' && ev.delta.thinking) {
                  recordStreamedBlock(activeMsgId, blockIdx, 'reasoning', ev.delta.thinking);
                  sink.emit({
                    type: 'reasoning_delta',
                    text: ev.delta.thinking,
                    ...(blockItemId ? { itemId: blockItemId } : {}),
                  });
                } else if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text) {
                  recordStreamedBlock(activeMsgId, blockIdx, 'text', ev.delta.text);
                  sink.emit({
                    type: 'text_delta',
                    text: ev.delta.text,
                    ...(blockItemId ? { itemId: blockItemId } : {}),
                  });
                  receivedText = true;
                }
              }
              return;
            }

            if (msg.type === 'user' || msg.type === 'assistant') {
              const msgId = msg.message?.id;
              const content = Array.isArray(msg.message?.content) ? msg.message.content : [];
              for (let idx = 0; idx < content.length; idx += 1) {
                const item = content[idx];
                const blockItemId = msgId ? `${msgId}:${idx}` : undefined;
                if (
                  msg.type === 'assistant' &&
                  item?.type === 'thinking' &&
                  typeof item.thinking === 'string' &&
                  !consumeStreamedBlock(msgId, idx, 'reasoning', item.thinking)
                ) {
                  sink.emit({
                    type: 'reasoning_delta',
                    text: item.thinking,
                    ...(blockItemId ? { itemId: blockItemId } : {}),
                  });
                }
                if (
                  msg.type === 'assistant' &&
                  item?.type === 'text' &&
                  typeof item.text === 'string' &&
                  !consumeStreamedBlock(msgId, idx, 'text', item.text)
                ) {
                  sink.emit({
                    type: 'text_delta',
                    text: item.text,
                    ...(blockItemId ? { itemId: blockItemId } : {}),
                  });
                  receivedText = true;
                }
                const activity = claudeActivity(item);
                if (activity) sink.emit({ type: 'activity', activity });
              }
            }

            if (msg.type === 'system' && msg.subtype === 'api_retry') {
              const attempt = Number.isSafeInteger(msg.attempt) && msg.attempt >= 1 ? msg.attempt : 1;
              const maxRetries = Number.isSafeInteger(msg.max_retries) && msg.max_retries >= attempt
                ? msg.max_retries
                : Math.max(attempt, 3);
              const status = Number.isSafeInteger(msg.error_status) && msg.error_status >= 100 && msg.error_status <= 599
                ? msg.error_status
                : undefined;
              const delayMs = Number.isSafeInteger(msg.retry_delay_ms) && msg.retry_delay_ms >= 0
                ? Math.min(msg.retry_delay_ms, 2_147_483_647)
                : 0;
              const label = status ? `HTTP ${status}` : (msg.error || 'transient error');
              sink.emit({
                type: 'retry',
                attempt,
                maxRetries,
                delayMs,
                ...(status ? { status } : {}),
                code: status === 429 ? 'RATE_LIMITED' : 'CLAUDE_API_RETRY',
                message: `Claude API ${label} — retrying ${attempt}/${maxRetries}`,
              });
            }

            const bgTaskEvent = claudeBackgroundTaskEvent(msg);
            if (bgTaskEvent) {
              emitTask(bgTaskEvent);
            }

            if (msg.type === 'assistant' && msg.message?.usage) {
              const usage = msg.message.usage;
              currentInputTokens = usage.input_tokens || 0;
              if (Number.isSafeInteger(usage.cache_read_input_tokens) && usage.cache_read_input_tokens >= 0) {
                currentCacheReadTokens = usage.cache_read_input_tokens;
                hasCacheRead = true;
              } else {
                currentCacheReadTokens = 0;
                hasCacheRead = false;
              }
              if (Number.isSafeInteger(usage.cache_creation_input_tokens) && usage.cache_creation_input_tokens >= 0) {
                currentCacheWriteTokens = usage.cache_creation_input_tokens;
                hasCacheWrite = true;
              } else {
                currentCacheWriteTokens = 0;
                hasCacheWrite = false;
              }
              currentOutputTokens += usage.output_tokens || 0;
              currentModel = msg.message.model || currentModel;
            }

            if (msg.type === 'result') {
              const contextWindow = msg.modelUsage?.[currentModel]?.contextWindow;
              if (currentInputTokens > 0 || currentOutputTokens > 0 || hasCacheRead || hasCacheWrite || contextWindow) {
                sink.emit({
                  type: 'usage',
                  usage: {
                    inputTokens: currentInputTokens,
                    outputTokens: currentOutputTokens,
                    ...(hasCacheRead ? { cacheReadTokens: currentCacheReadTokens } : {}),
                    ...(hasCacheWrite ? { cacheWriteTokens: currentCacheWriteTokens } : {}),
                    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
                  },
                });
              }
              const isMaxTokens = msg.stop_reason === 'max_tokens' || msg.subtype === 'error_max_tokens';
              if (msg.is_error && !isMaxTokens) {
                const err = new Error(msg.result || msg.errors?.join('\n') || 'Claude execution failed');
                if (typeof msg.subtype === 'string' && msg.subtype) {
                  err.code = `CLAUDE_${msg.subtype.toUpperCase()}`;
                }
                throw err;
              }
              if (!receivedText && typeof msg.result === 'string' && msg.result) {
                sink.emit({ type: 'text_delta', text: msg.result });
              }
              if (isMaxTokens) {
                sink.emit({ type: 'finish', reason: 'max-tokens' });
              }
              if (tasks.tasks.size && !promptSeen) throw new Error('Claude background work requires an active prompt hook');
              tasks.finish(proc);
            }
          },
        });
      } catch (error) {
        cleanupMcpFile();
        return { done: Promise.reject(error) };
      }

      const nativeSkillNames = new Set(
        Array.isArray(input.skills)
          ? input.skills
              .map((skill) => (typeof skill?.name === 'string' ? skill.name.trim() : ''))
              .filter(Boolean)
          : [],
      );
      const hasStructuredItems = Array.isArray(input.items) && input.items.length > 0;
      const content = hasStructuredItems
        ? buildClaudeUserContentFromItems(input.items, { nativeSkillNames })
        : buildClaudeUserContent(input.prompt, input.attachments);
      if (hasStructuredItems && content === null) {
        proc.fail(new Error('Turn input contains no deliverable items after provider filtering'));
        return { done: proc.done.finally(cleanupMcpFile) };
      }
      const sent = proc.writeLine({
        type: 'control_request', request_id: initId,
        request: { subtype: 'initialize', hooks: {
          UserPromptSubmit: [{ hookCallbackIds: [hookId], onFailure: 'block', timeout: 5 }],
        } },
      }) && proc.writeLine({
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        session_id: '',
      });

      if (!sent) proc.fail(Object.assign(new Error('Failed to write Claude user message'), {
        code: 'EXTERNAL_WRITE_FAILED', phase: 'admission',
      }));

      return {
        done: tasks.watch(proc, () => {
          for (const pending of stops.values()) pending.finish(false);
          cleanupMcpFile();
        }),
      };
    },
  };
}

function normalizeClaudeTaskKind(raw) {
  const value = String(raw || '').toLowerCase();
  if (value === 'local_bash' || value === 'bash' || value === 'shell' || value === 'command') return 'shell';
  if (value === 'local_agent' || value === 'agent' || value === 'subagent') return 'agent';
  if (value === 'monitor' || value === 'watch') return 'monitor';
  return 'other';
}

function normalizeClaudeTaskTerminalStatus(raw) {
  const value = String(raw || '').toLowerCase();
  if (value === 'failed' || value === 'error') return 'failed';
  if (value === 'killed' || value === 'stopped' || value === 'cancelled' || value === 'canceled') return 'killed';
  if (value === 'interrupted' || value === 'aborted') return 'interrupted';
  return 'completed';
}

/**
 * Normalize Claude Code `stream-json` system background task notifications into
 * standard `task_started` / `task_updated` / `task_notification` protocol events.
 * @param {any} msg
 */
export function claudeBackgroundTaskEvent(msg) {
  if (!msg || typeof msg !== 'object' || msg.type !== 'system') return undefined;
  const taskId = typeof msg.task_id === 'string' && msg.task_id.trim()
    ? msg.task_id.trim()
    : (typeof msg.taskId === 'string' && msg.taskId.trim() ? msg.taskId.trim() : '');
  if (!taskId) return undefined;
  const awaited = typeof msg.awaited === 'boolean' ? msg.awaited : undefined;

  if (msg.subtype === 'task_started') {
    return {
      type: 'task_started',
      taskId,
      kind: normalizeClaudeTaskKind(msg.task_type ?? msg.kind),
      description: String(msg.description || msg.prompt || taskId),
      ...(awaited !== undefined ? { awaited } : {}),
    };
  }
  if (msg.subtype === 'task_progress' || msg.subtype === 'task_updated') {
    const detail = typeof msg.summary === 'string' && msg.summary
      ? msg.summary
      : (typeof msg.detail === 'string' && msg.detail ? msg.detail : undefined);
    return {
      type: 'task_updated',
      taskId,
      status: 'running',
      ...(typeof msg.description === 'string' ? { description: msg.description } : {}),
      ...(detail ? { detail } : {}),
      ...(awaited !== undefined ? { awaited } : {}),
    };
  }
  if (msg.subtype === 'task_notification') {
    const summary = typeof msg.summary === 'string' && msg.summary
      ? msg.summary
      : (typeof msg.output === 'string' && msg.output ? msg.output : undefined);
    return {
      type: 'task_notification',
      taskId,
      ...(msg.task_type || msg.kind ? { kind: normalizeClaudeTaskKind(msg.task_type ?? msg.kind) } : {}),
      ...(typeof msg.description === 'string' ? { description: msg.description } : {}),
      status: normalizeClaudeTaskTerminalStatus(msg.status),
      ...(awaited !== undefined ? { awaited } : {}),
      ...(summary ? { summary } : {}),
    };
  }
  return undefined;
}
