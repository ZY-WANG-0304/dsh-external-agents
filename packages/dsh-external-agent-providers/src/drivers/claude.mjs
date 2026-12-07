/**
 * Claude Code (`claude` stream-json) ExternalAgentDriver v1.
 * Zero `@deepseek-ai/*` imports.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeActivity } from '../activity.mjs';
import {
  findBinaryExecutable,
  searchPaths,
  spawnJsonLineProcess,
  stopProcess,
} from '../runtime-kit.mjs';

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const HOST_MCP_TOOL_PREFIX = 'mcp__dsh_host__';
const CLAUDE_READONLY_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
  'WebSearch',
  'TodoRead',
  'Task',
  'Agent',
]);

function isDshHostMcpTool(toolName) {
  return typeof toolName === 'string' && toolName.startsWith(HOST_MCP_TOOL_PREFIX);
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
function probeClaudeModels(resolveBinary, onUpdate) {
  const binary = resolveBinary();
  if (!binary) return () => {};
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
  const resolveBinary = () => findBinaryExecutable('claude', options.binaryPath || undefined);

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
      order: 20,
    },
    capabilities: {
      resume: true,
      steer: false,
      mcpServers: true,
      reasoningEffort: true,
      systemPromptAppend: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text'],
    },
    defaultContextWindow: 200000,
    defaultReasoningEfforts: [...DEFAULT_EFFORTS],
    initialModels: INITIAL_CLAUDE_MODELS,
    isAvailable: () => Boolean(resolveBinary()),
    getBinaryPath: () => resolveBinary() ?? null,
    describeModel: ({ available }) =>
      available ? 'Local CLI (claude)' : 'Local CLI (claude — not installed)',
    discoverModels({ onUpdate }) {
      return probeClaudeModels(resolveBinary, onUpdate);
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
      const isPlanMode = Boolean(input.planMode);
      const isReadOnly = input.permission === 'readOnly';
      const hasMcpServers =
        !isReadOnly &&
        !isPlanMode &&
        input.mcpServers &&
        typeof input.mcpServers === 'object' &&
        Object.keys(input.mcpServers).length > 0;

      if (hasMcpServers) {
        mcpConfigFile = join(tmpdir(), `dsh-external-agents-mcp-${randomUUID()}.json`);
        writeFileSync(
          mcpConfigFile,
          JSON.stringify({ mcpServers: input.mcpServers }),
          { mode: 0o600 },
        );
      }

      const cleanupMcpFile = () => {
        if (!mcpConfigFile) return;
        const fileToRemove = mcpConfigFile;
        mcpConfigFile = null;
        try { rmSync(fileToRemove, { force: true }); } catch {}
      };

      const args = [
        '-p',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--permission-mode',
        isReadOnly || isPlanMode
          ? 'plan'
          : input.permission === 'full'
            ? 'bypassPermissions'
            : 'default',
        ...(isReadOnly
          ? [
              '--tools',
              'Read,Grep,Glob',
              '--strict-mcp-config',
              '--mcp-config',
              '{"mcpServers":{}}',
            ]
          : isPlanMode
            ? ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']
          : []),
        ...(typeof input.systemPromptAppend === 'string' && input.systemPromptAppend.trim()
          ? ['--append-system-prompt', input.systemPromptAppend.trim()]
          : []),
        ...(input.reasoningEffort ? ['--effort', input.reasoningEffort] : []),
        ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile] : []),
        '--permission-prompt-tool',
        'stdio',
        ...(input.model ? ['--model', input.model] : []),
        ...(input.externalSessionId ? ['--resume', input.externalSessionId] : []),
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
          env: input.env,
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
              } else if ((isPlanMode || isReadOnly) && !CLAUDE_READONLY_TOOLS.has(toolName)) {
                decision = {
                  allow: false,
                  message: isPlanMode
                    ? 'Plan mode is active: mutating tools are disabled until Plan mode is turned off.'
                    : 'Read-only permission mode: mutating tools are disabled.',
                };
              } else if (!isReadOnly && !isPlanMode && isDshHostMcpTool(toolName)) {
                // Outer MCP shell approval is auto-allowed so DSH's inner `ctx.tools` approval card
                // remains the single source of truth (avoids duplicate approval prompts).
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
        message: { role: 'user', content: input.prompt },
        parent_tool_use_id: null,
        session_id: '',
      });

      return {
        done: proc.done.finally(cleanupMcpFile),
      };
    },
  };
}
