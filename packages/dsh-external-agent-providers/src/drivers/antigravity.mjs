/**
 * Antigravity CLI (`agy acp`) ExternalAgentDriver v1.
 * Zero `@deepseek-ai/*` imports.
 */

import { createAntigravitySkillHome, removeSkillRoot, spawnWithSkillRoot } from '../skill-delivery.mjs';
import { isDeepStrictEqual } from 'node:util';
import { requireForkChild } from './fork.mjs';
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { delimiter } from 'node:path';
import { extractTextResult, formatPlanLines, inferActivityKind, normalizePlanTodos, normalizeStatus } from '../activity.mjs';
import {
  formatExternalContextText,
} from '../turn-input-format.mjs';
import { findBinaryExecutable, searchPaths, spawnJsonLineProcess } from '../runtime-kit.mjs';

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const HOST_MCP_SERVER_NAME = 'dsh_host';
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const ACP_PLAN_DIRECTIVE =
  '<plan-mode>\nPlan mode is active. Inspect the workspace and produce a clear implementation plan without modifying files or running mutating commands. Wait for the user to disable Plan mode before making changes.\n</plan-mode>';

const ACP_READONLY_KINDS = new Set(['read', 'search', 'think', 'fetch']);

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
 * Build ACP `session/prompt` content blocks with optional base64 `ImageContentBlock` entries.
 * @param {string} promptText
 * @param {Array<string | { path: string; mediaType?: string; name?: string }>} [attachments]
 * @param {boolean} [supportsImage]
 */
function buildAcpPromptBlocks(promptText, attachments = [], supportsImage = true) {
  const imageBlocks = [];
  const fallbackNotes = [];
  for (const raw of attachments || []) {
    const item = normalizeAttachmentItem(raw);
    if (!item) continue;
    if (!supportsImage) {
      fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
      continue;
    }
    const mimeType = item.mediaType || 'image/png';
    try {
      const info = statSync(item.path);
      if (!info.isFile() || info.size <= 0 || info.size > MAX_INLINE_IMAGE_BYTES) {
        fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
        continue;
      }
      const bytes = readFileSync(item.path);
      imageBlocks.push({
        type: 'image',
        data: bytes.toString('base64'),
        mimeType,
      });
    } catch {
      fallbackNotes.push(`[Image attachment: ${item.name || item.path} at ${item.path}]`);
    }
  }
  const combinedText =
    fallbackNotes.length > 0
      ? `${fallbackNotes.join('\n')}${promptText ? `\n\n${promptText}` : ''}`
      : promptText;
  if (imageBlocks.length > 0 && !combinedText) {
    return imageBlocks;
  }
  return [...imageBlocks, { type: 'text', text: combinedText }];
}

const ACP_ASSISTANT_ANNOTATIONS = Object.freeze({ audience: ['assistant'] });

function markAcpAssistantBlocks(blocks) {
  return blocks.map(block => ({ ...block, annotations: ACP_ASSISTANT_ANNOTATIONS }));
}

function buildAcpPromptBlocksFromItems(items, promptPrefixes, supportsImage) {
  const blocks = [];
  for (const prefix of promptPrefixes) {
    if (typeof prefix === 'string' && prefix) {
      blocks.push({ type: 'text', text: prefix, annotations: ACP_ASSISTANT_ANNOTATIONS });
    }
  }
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'context') {
      const formatted = formatExternalContextText(item);
      if (formatted || item.attachments?.length) {
        blocks.push(...markAcpAssistantBlocks(buildAcpPromptBlocks(formatted, item.attachments || [], supportsImage)));
      }
      continue;
    }
    if (item.kind === 'prefix' || item.kind === 'handoff') {
      if (typeof item.text === 'string' && item.text) {
        blocks.push({ type: 'text', text: item.text, annotations: ACP_ASSISTANT_ANNOTATIONS });
      }
      continue;
    }
    if (item.kind === 'user') {
      blocks.push(...buildAcpPromptBlocks(item.text || '', item.attachments || [], supportsImage));
      continue;
    }
    if (item.kind === 'retry') {
      blocks.push({ type: 'text', text: 'Continue.' });
    }
  }
  return blocks;
}

const ACP_NON_MCP_MUTATING_KINDS = new Set(['execute', 'edit', 'delete']);

function sameMcpArguments(left, right) {
  try {
    return isDeepStrictEqual(left, right);
  } catch (error) {
    // A stack overflow cannot establish identity. Keep normal approval rules.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function isDshHostAcpRequest(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  // agy 1.5.30 classifies MCP as execute. Only its structured MCP operation
  // can delegate approval to DSH, never a command with a matching title.
  if (toolCall.name === 'call_mcp_tool') {
    const { args, rawInput } = toolCall;
    return toolCall.kind === 'execute' &&
      args?.ServerName === HOST_MCP_SERVER_NAME &&
      rawInput?.ServerName === HOST_MCP_SERVER_NAME &&
      typeof args.ToolName === 'string' && args.ToolName.length > 0 &&
      args.ToolName === rawInput.ToolName &&
      sameMcpArguments(args.Arguments, rawInput.Arguments) &&
      (toolCall.serverName === undefined || toolCall.serverName === HOST_MCP_SERVER_NAME);
  }
  const title = String(toolCall.title || '');
  const toolName = String(toolCall.toolName || toolCall.name || '');
  const topLevelServerName = String(toolCall.serverName || '');
  if (topLevelServerName === HOST_MCP_SERVER_NAME) return true;
  if (toolName.startsWith(`mcp__${HOST_MCP_SERVER_NAME}__`)) return true;
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
  const rawInputServerName = String(toolCall.rawInput?.serverName || '');
  if (
    !ACP_NON_MCP_MUTATING_KINDS.has(kind) &&
    (rawInputServerName === HOST_MCP_SERVER_NAME || title.startsWith(`mcp__${HOST_MCP_SERVER_NAME}__`))
  ) {
    return true;
  }
  return false;
}

function isAcpMutatingToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return true;
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
  if (kind && ACP_READONLY_KINDS.has(kind)) return false;
  return true;
}

/**
 * Probe `agy models` for available models and effort suffixes.
 * @param {() => string | undefined} resolveBinary
 * @param {(models: any[]) => void} onUpdate
 */
function probeAntigravityModels(resolveBinary, onUpdate, onDone) {
  const binary = resolveBinary();
  if (!binary) {
    onDone?.();
    return () => {};
  }
  const abort = new AbortController();
  execFile(
    binary,
    ['models'],
    {
      timeout: 15000,
      windowsHide: true,
      signal: abort.signal,
      env: { ...process.env, PATH: searchPaths().join(delimiter) },
    },
    (error, stdout) => {
      try {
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
        const models = Object.keys(reasoningMap).map((id) => ({
          id,
          name: labels[id] || id,
          reasoningEfforts: reasoningMap[id],
        }));
        if (models.length > 0) onUpdate(models);
      } finally {
        onDone?.();
      }
    },
  );
  return () => {
    abort.abort();
  };
}

function initializeAcp(proc) {
  return proc.rpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'dsh-external-agents', version: '0.1.0' },
  });
}

async function configureAcpModel(proc, sessionId, metadata, input) {
  if (input.model || input.reasoningEffort) {
    const availableIds = Array.isArray(metadata?.models?.availableModels)
      ? metadata.models.availableModels.map((entry) => entry.modelId)
      : [];
    const current = input.model || metadata?.models?.currentModelId || '';
    const base = current.replace(/:(low|medium|high|xhigh|max)$/, '');
    if (base) {
      const targetModelId = input.reasoningEffort
        ? `${base}:${input.reasoningEffort}`
        : availableIds.find((id) => id === current || id.startsWith(`${current}:`)) || current;
      if (availableIds.length > 0 && !availableIds.includes(targetModelId)) {
        throw new Error(
          `Antigravity does not support model/effort combination "${targetModelId}"`,
        );
      }
      await proc.rpc('session/set_model', { sessionId, modelId: targetModelId });
    }
  }
}

// Antigravity 1.6.7 can report this exact executor diagnostic as split text and still
// return end_turn. Match only the entire command response, never an inline quote.
const BUDGET_WARNING = '\n⚠ agent executor error: generating and executing: serializing trajectory: no messages fit within the context token budget\n';

async function compactAcp(binary, input, sink) {
  const { externalSessionId: sessionId, operationId, cwd, env, signal } = input;
  if (!sessionId?.trim()) throw new Error('Antigravity compact requires a bound session');
  if (!binary) throw new Error('CLI binary "agy" is not installed or not executable in PATH.');
  let resolveCatalog;
  const catalog = new Promise(resolve => { resolveCatalog = resolve; });
  let advertised = false;
  let loading = false;
  let sent = false;
  let failure;
  let response = '';
  const emit = activityStatus => sink.emit({
    type: 'activity',
    activity: { kind: 'compaction', trigger: 'manual', id: operationId, toolName: 'compaction', activityStatus },
  });
  const proc = spawnJsonLineProcess({
    binary, args: ['acp'], cwd, env, signal,
    orderedResponses: ['session/load', 'session/set_model', 'session/prompt'],
    control: {
      driver: 'Antigravity', timeoutMs: 30_000,
      phases: { initialize: 'initialize', 'session/load': 'session', 'session/set_model': 'configuration' },
    },
    captureMessageContext: () => ({ loading, sent }),
    onMessage(msg, helpers, phase) {
      if (msg.method && msg.id !== undefined) {
        helpers.writeLine({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unsupported request' } });
        return;
      }
      if (msg.params?.sessionId !== sessionId) return;
      const update = msg.params.update;
      if (phase.loading && msg.method === 'session/update' && update?.sessionUpdate === 'available_commands_update') {
        advertised = Array.isArray(update.availableCommands) && update.availableCommands.some(c => c?.name === 'compact');
        resolveCatalog();
      }
      if (!phase.sent) return;
      if (msg.method === 'session/error' || update?.sessionUpdate === 'error' || update?.error) {
        const error = update?.error ?? msg.params.error ?? update ?? msg.params;
        failure ??= new Error(error?.message || 'Antigravity compact failed');
      }
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        response = (response + update.content.text).slice(0, BUDGET_WARNING.length + 1);
      }
    },
  });
  proc.done.catch(() => {}); // RPC rejection and process termination can race.
  let timer;
  try {
    const info = await initializeAcp(proc);
    if (!info?.agentCapabilities?.loadSession) throw new Error('Antigravity does not support session/load');
    loading = true;
    const metadata = await proc.rpc('session/load', { sessionId, cwd, mcpServers: [] });
    if (metadata?.sessionId && metadata.sessionId !== sessionId) throw new Error('Antigravity loaded another session');
    await configureAcpModel(proc, sessionId, metadata, input);
    // The catalog notification may arrive after the load response.
    await Promise.race([catalog, proc.done, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
    loading = false;
    if (!advertised) throw new Error('Antigravity did not advertise compact for this session');
    signal?.throwIfAborted();
    emit('running');
    sent = true;
    const result = await proc.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] });
    if (failure) throw failure;
    if (response === BUDGET_WARNING) throw new Error(BUDGET_WARNING.trim());
    if (result?.error) throw new Error(result.error.message || 'Antigravity compact failed');
    if (result?.stopReason === 'cancelled') throw new DOMException('Antigravity cancelled compact', 'AbortError');
    if (result?.stopReason && result.stopReason !== 'end_turn') {
      throw new Error(`Antigravity compact stopped early: ${result.stopReason}`);
    }
    return { outcome: 'unconfirmed' };
  } catch (error) {
    const timedOut = signal?.aborted && signal.reason?.name === 'TimeoutError';
    if (response === BUDGET_WARNING) failure ??= new Error(BUDGET_WARNING.trim());
    if (!failure && error.name === 'AbortError' && !timedOut) throw error;
    const uncertain = ['EXTERNAL_TRANSPORT_CLOSED', 'EXTERNAL_MISSING_TERMINAL',
      'EXTERNAL_DRAIN_TIMEOUT', 'EXTERNAL_INVALID_JSON', 'EPIPE', 'ECONNRESET'];
    if (sent && !failure && (uncertain.includes(error.code) || (timedOut && error.name === 'AbortError'))) {
      return { outcome: 'unconfirmed' };
    }
    if (sent) emit('failed');
    throw failure ?? error;
  } finally {
    clearTimeout(timer);
    proc.complete();
  }
}

/**
 * Create an Antigravity CLI (`agy acp`) `ExternalAgentDriver` v1 instance.
 * @param {{ binaryPath?: string }} [options]
 */
export function createAntigravityDriver(options = {}) {
  let configuredBinaryPath = typeof options.binaryPath === 'string' ? options.binaryPath.trim() : '';
  const resolveBinary = () => findBinaryExecutable('agy', configuredBinaryPath || undefined);
  const legacyGuidance = new Map();

  return {
    contractVersion: 1,
    id: 'antigravity',
    provider: {
      id: 'local-antigravity',
      displayName: 'Antigravity',
    },
    ui: {
      shortLabel: 'Antigravity',
      iconKey: 'antigravity',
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
    initialModels: [],
    isAvailable: () => Boolean(resolveBinary()),
    getBinaryPath: () => resolveBinary() ?? null,
    setBinaryPath: (nextPath) => {
      configuredBinaryPath = typeof nextPath === 'string' ? nextPath.trim() : '';
    },
    describeModel: ({ available }) =>
      available ? 'Local CLI (agy)' : 'Local CLI (agy — not installed)',
    discoverModels({ onUpdate, onDone }) {
      return probeAntigravityModels(resolveBinary, onUpdate, onDone);
    },
    compact(input, sink) {
      return compactAcp(resolveBinary(), input, sink);
    },
    startTurn(input, sink) {
      const binary = resolveBinary();
      if (!binary) {
        return {
          done: Promise.reject(
            new Error('CLI binary "agy" is not installed or not executable in PATH.'),
          ),
        };
      }

      let loadingHistory = false;
      const isPlanMode = Boolean(input.planMode);

      const skillRoot = input.skills?.length ? createAntigravitySkillHome(input.skills, { ...process.env, ...input.env }) : null;
      const proc = spawnWithSkillRoot(spawnJsonLineProcess, {
        orderedResponses: ['session/load', 'session/fork', 'session/prompt'],
        control: {
          driver: 'Antigravity', timeoutMs: 30_000,
          phases: {
            initialize: 'initialize', 'session/new': 'session', 'session/load': 'session',
            'session/fork': 'session', 'session/set_mode': 'configuration', 'session/set_model': 'configuration',
          },
        },
        binary,
        args: skillRoot ? ['acp', '--gemini-dir', skillRoot] : ['acp'],
        cwd: input.cwd,
        env: input.env,
        signal: input.signal,
        onMessage: async (msg, helpers) => {
          const params = msg.params || {};

          if (msg.id !== undefined && msg.method) {
            if (msg.method === 'session/request_permission') {
              const allowOnce = params.options?.find((option) => option?.kind === 'allow_once');
              const toolName = String(params.toolCall?.title || 'antigravity_tool');
              let allow = false;
              if (allowOnce) {
                if (input.mcpServers?.[HOST_MCP_SERVER_NAME]?.command && isDshHostAcpRequest(params.toolCall)) {
                  // Avoid double approval: inner DSH `ctx.tools` handles native approvals
                  // (and in Plan mode `dsh_host` only exposes strictly read-only host tools).
                  allow = true;
                } else if (isPlanMode && isAcpMutatingToolCall(params.toolCall)) {
                  allow = false;
                } else if (input.permission === 'full') {
                  allow = true;
                } else {
                  const decision = await sink.request({
                    kind: 'approval',
                    toolName,
                    reason: `Antigravity requests permission for ${toolName}`,
                    detail: `${toolName}\n${JSON.stringify(params.toolCall?.rawInput ?? {})}`,
                    rawInput: params.toolCall?.rawInput,
                  });
                  allow = Boolean(decision?.allow);
                }
              }
              helpers.writeLine({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  outcome: allow
                    ? { outcome: 'selected', optionId: allowOnce.optionId }
                    : { outcome: 'cancelled' },
                },
              });
              return;
            }
            helpers.writeLine({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: 'Unsupported request' },
            });
            return;
          }

          if (loadingHistory && msg.method === 'session/update') return;
          const update = params.update;
          if (update?.sessionUpdate === 'usage_update' && Number.isSafeInteger(update.size) && update.size > 0) {
            sink.emit({ type: 'usage', usage: { contextWindow: update.size } });
          }
          if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
            sink.emit({ type: 'text_delta', text: update.content.text });
          }
          if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
            sink.emit({ type: 'reasoning_delta', text: update.content.text });
          }
          const activity = acpActivity(update);
          if (activity) sink.emit({ type: 'activity', activity });
        },
      }, skillRoot);

      const bootTurn = (async () => {
        const info = await initializeAcp(proc);
        const mcpServers = [];
        if (input.mcpServers && typeof input.mcpServers === 'object') {
          for (const [name, server] of Object.entries(input.mcpServers)) {
            if (isPlanMode && name !== HOST_MCP_SERVER_NAME) continue;
            if (server.transport === 'streamable-http') {
              if (info?.agentCapabilities?.mcpCapabilities?.http === true) {
                mcpServers.push({ name, type: 'http', url: server.url,
                  headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) });
              } else sink.emit({ type: 'notice', phase: 'preparation', text: 'Antigravity did not negotiate HTTP MCP support.' });
              continue;
            }
            mcpServers.push({ name, command: server.command, args: server.args ?? [],
              env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value: String(value) })),
              ...(server.cwd ? { cwd: server.cwd } : {}) });
          }
        }
        const systemPromptAppend =
          typeof input.systemPromptAppend === 'string' ? input.systemPromptAppend.trim() : '';
        const supportsNativeSystemPromptAppend =
          info?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
        const setup = {
          cwd: input.cwd,
          mcpServers,
          ...(systemPromptAppend && supportsNativeSystemPromptAppend
            ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } }
            : {}),
        };
        let sessionId = input.forkFromSessionId || input.externalSessionId;
        let metadata;
        if (input.forkFromSessionId) {
          const supportsFork = Boolean(
            info?.agentCapabilities?.sessionCapabilities?.fork ||
              info?.agentCapabilities?.session_capabilities?.fork,
          );
          if (!supportsFork) {
            throw Object.assign(new Error('Installed Antigravity CLI does not support session/fork'), { code: 'EXTERNAL_FORK_UNAVAILABLE' });
          }
          loadingHistory = true;
          try {
            metadata = await proc.rpc('session/fork', { ...setup, sessionId: input.forkFromSessionId });
          } finally {
            loadingHistory = false;
          }
          sessionId = requireForkChild(input.forkFromSessionId, metadata?.sessionId);
        } else if (sessionId) {
          if (!info?.agentCapabilities?.loadSession) {
            throw Object.assign(new Error('Installed Antigravity CLI does not support session/load'), { code: 'EXTERNAL_RESUME_UNAVAILABLE' });
          }
          loadingHistory = true;
          try {
            metadata = await proc.rpc('session/load', { ...setup, sessionId });
          } finally {
            loadingHistory = false;
          }
        } else {
          metadata = await proc.rpc('session/new', setup);
          sessionId = metadata.sessionId;
        }
        sink.emit({ type: 'session_bound', sessionId });
        let usedNativePlanMode = false;
        const availableModes = Array.isArray(metadata?.modes?.availableModes)
          ? metadata.modes.availableModes.map((entry) => entry?.id).filter(Boolean)
          : [];
        const currentModeId = metadata?.modes?.currentModeId;
        if (isPlanMode && availableModes.includes('plan')) {
          try {
            await proc.rpc('session/set_mode', { sessionId, modeId: 'plan' });
            usedNativePlanMode = true;
          } catch (error) {
            if (error.code !== 'EXTERNAL_RPC_ERROR') throw error;
            usedNativePlanMode = false;
          }
        } else if (!isPlanMode) {
          // Map DSH permission tiers to Antigravity native ACP modes:
          // - readOnly (`read-only` + ask) -> `default` (ask before edits and commands)
          // - default (`workspace-write` + ask) -> `accept-edits` (approve workspace edits without asking)
          // - full (`danger-full-access` + never) -> keep default / auto-allow in request_permission
          const targetModeId =
            input.permission === 'readOnly'
              ? 'default'
              : input.permission === 'default' || !input.permission
                ? 'accept-edits'
                : currentModeId === 'plan'
                  ? 'default'
                  : null;
          if (targetModeId && availableModes.includes(targetModeId)) {
            try {
              await proc.rpc('session/set_mode', { sessionId, modeId: targetModeId });
            } catch (error) {
              if (error.code !== 'EXTERNAL_RPC_ERROR') throw error;
            }
          } else if (currentModeId === 'plan' && availableModes.includes('default')) {
            try {
              await proc.rpc('session/set_mode', { sessionId, modeId: 'default' });
            } catch (error) {
              if (error.code !== 'EXTERNAL_RPC_ERROR') throw error;
            }
          }
        }
        await configureAcpModel(proc, sessionId, metadata, input);
        const promptPrefixes = [];
        const legacyKey = JSON.stringify([input.cwd, sessionId]);
        if (systemPromptAppend && !supportsNativeSystemPromptAppend &&
            (!input.externalSessionId || legacyGuidance.get(legacyKey) !== systemPromptAppend)) {
          promptPrefixes.push(systemPromptAppend);
        }
        if (isPlanMode && !usedNativePlanMode) {
          promptPrefixes.push(ACP_PLAN_DIRECTIVE);
        }
        const promptText =
          promptPrefixes.length > 0
            ? `${promptPrefixes.join('\n\n')}\n\n${input.prompt}`
            : input.prompt;
        const supportsImage = info?.agentCapabilities?.promptCapabilities?.image !== false;
        const hasStructuredItems = Array.isArray(input.items) && input.items.length > 0;
        const promptBlocks = hasStructuredItems
          ? buildAcpPromptBlocksFromItems(input.items, promptPrefixes, supportsImage)
          : buildAcpPromptBlocks(promptText, input.attachments, supportsImage);
        if (hasStructuredItems && promptBlocks.length === 0) {
          throw new Error('Turn input contains no deliverable items after provider filtering');
        }
        const result = await proc.rpc('session/prompt', {
          sessionId,
          prompt: promptBlocks,
        });
        if (result?.usage) {
          const { inputTokens, outputTokens, totalTokens, cachedReadTokens, cachedWriteTokens, reasoningTokens } = result.usage;
          sink.emit({
            type: 'usage',
            usage: {
              inputTokens,
              outputTokens,
              ...(Number.isSafeInteger(totalTokens) && totalTokens >= 0 ? { totalTokens } : {}),
              cacheReadTokens: cachedReadTokens,
              cacheWriteTokens: cachedWriteTokens,
              ...(Number.isSafeInteger(reasoningTokens) && reasoningTokens >= 0 ? { reasoningTokens } : {}),
            },
          });
        }
        if (result?.stopReason === 'cancelled') {
          throw new DOMException('Antigravity cancelled turn', 'AbortError');
        }
        if (!result?.stopReason) throw new Error('Antigravity session/prompt response missing stopReason');
        if (result.stopReason === 'max_tokens') {
          sink.emit({ type: 'finish', reason: 'max-tokens' });
        } else if (result.stopReason !== 'end_turn') {
          const err = new Error(`Antigravity stopped early: ${result.stopReason}`);
          err.code = `ACP_${String(result.stopReason).toUpperCase()}`;
          throw err;
        }
        if (!supportsNativeSystemPromptAppend && systemPromptAppend) {
          legacyGuidance.set(legacyKey, systemPromptAppend);
          if (legacyGuidance.size > 64) legacyGuidance.delete(legacyGuidance.keys().next().value);
        } else legacyGuidance.delete(legacyKey);
        proc.complete();
      })();

      const done = Promise.all([bootTurn, proc.done]).then(() => undefined).finally(() => removeSkillRoot(skillRoot));
      bootTurn.catch((err) => proc.fail(err));

      return { done };
    },
  };
}

/**
 * Normalize one Antigravity ACP `session/update` payload into a structured activity event.
 * @param {any} update
 */
export function acpActivity(update) {
  if (!update || typeof update !== 'object') return undefined;
  if (update.sessionUpdate === 'plan') {
    const todos = normalizePlanTodos(update.entries);
    return {
      id: 'plan',
      kind: 'plan',
      toolName: 'plan',
      arguments: { entries: update.entries ?? [] },
      ...(todos.length > 0 ? { todos } : {}),
      text: 'Task plan',
      detail: formatPlanLines(update.entries),
      activityStatus: 'reported',
    };
  }
  if (
    (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
    !update.toolCallId
  ) {
    return undefined;
  }
  const toolName = String(update.kind || update.title || 'tool');
  const locations = Array.isArray(update.locations)
    ? update.locations.map((loc) => loc?.path).filter(Boolean).join('\n')
    : undefined;
  const status = normalizeStatus(
    update.status,
    'running',
  );
  return {
    id: String(update.toolCallId),
    kind: update.kind ? inferActivityKind(String(update.kind)) : 'tool',
    toolName,
    arguments: update.rawInput && typeof update.rawInput === 'object'
      ? update.rawInput
      : { title: update.title || toolName },
    text: update.title || toolName,
    detail: extractTextResult(update.content) || locations,
    activityStatus: status,
    isError: status === 'failed' || status === 'declined' || status === 'interrupted',
  };
}
