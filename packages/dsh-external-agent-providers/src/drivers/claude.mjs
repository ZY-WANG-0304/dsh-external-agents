/**
 * Claude Code (`claude` stream-json) ExternalAgentDriver v1.
 * Zero `@deepseek-ai/*` imports.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeActivity } from '../activity.mjs';
import { createClaudeSkillHome, removeSkillRoot } from '../skill-delivery.mjs';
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

/**
 * Create a Claude Code `ExternalAgentDriver` v1 instance.
 * @param {{ binaryPath?: string }} [options]
 */
export function createClaudeDriver(options = {}) {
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
    capabilities: {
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
        '-p',
        '--verbose',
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
      let currentModel = '';
      let receivedText = false;

      let proc;
      try {
        proc = spawnJsonLineProcess({
          binary,
          args,
          cwd: input.cwd,
          env: skillHome ? { ...(input.env || {}), CLAUDE_CONFIG_DIR: skillHome } : input.env,
          signal: input.signal,
          onMessage: async (msg, helpers) => {
            if (typeof msg.session_id === 'string' && msg.session_id) {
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

            if (msg.type === 'user' || msg.type === 'assistant') {
              for (const item of msg.message?.content || []) {
                if (
                  msg.type === 'assistant' &&
                  item?.type === 'thinking' &&
                  typeof item.thinking === 'string'
                ) {
                  sink.emit({
                    type: 'reasoning_delta',
                    text: item.thinking,
                    itemId: msg.message?.id,
                  });
                }
                if (
                  msg.type === 'assistant' &&
                  item?.type === 'text' &&
                  typeof item.text === 'string'
                ) {
                  sink.emit({
                    type: 'text_delta',
                    text: item.text,
                    itemId: msg.message?.id,
                  });
                  receivedText = true;
                }
                const activity = claudeActivity(item);
                if (activity) sink.emit({ type: 'activity', activity });
              }
            }

            if (msg.type === 'system' && msg.subtype === 'api_retry') {
              const attempt = msg.attempt ?? '?';
              const maxRetries = msg.max_retries ?? '?';
              const status = msg.error_status ? `HTTP ${msg.error_status}` : (msg.error || 'retry');
              const delaySec =
                typeof msg.retry_delay_ms === 'number'
                  ? ` (${Math.round(msg.retry_delay_ms / 1000)}s)`
                  : '';
              sink.emit({
                type: 'notice',
                text: `\n[Claude API ${status} — retrying ${attempt}/${maxRetries}${delaySec}]\n`,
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
                sink.emit({
                  type: 'usage',
                  usage: {
                    inputTokens: currentInputTokens,
                    outputTokens: currentOutputTokens,
                    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
                  },
                });
              }
              if (msg.is_error) {
                throw new Error(msg.result || msg.errors?.join('\n') || 'Claude execution failed');
              }
              if (!receivedText && typeof msg.result === 'string' && msg.result) {
                sink.emit({ type: 'text_delta', text: msg.result });
              }
              helpers.complete();
            }
          },
        });
      } catch (error) {
        cleanupMcpFile();
        return { done: Promise.reject(error) };
      }

      proc.writeLine({
        type: 'user',
        message: { role: 'user', content: buildClaudeUserContent(input.prompt, input.attachments) },
        parent_tool_use_id: null,
        session_id: '',
      });

      return {
        done: proc.done.finally(cleanupMcpFile),
      };
    },
  };
}
