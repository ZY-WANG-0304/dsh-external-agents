import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnJsonLineProcess } from '../runtime-kit.mjs';

const PAGE_SIZE = 40;
const PROJECT_SCAN_PAGE_SIZE = 100;
const MAX_PROJECT_SCAN_PAGES = 20;

function toIsoTimestamp(value) {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function summarizeTitle(thread) {
  const raw =
    (typeof thread?.name === 'string' && thread.name.trim()) ||
    (typeof thread?.preview === 'string' && thread.preview.trim()) ||
    '';
  return raw.replace(/\s+/g, ' ').slice(0, 120);
}

function extractUserText(item) {
  if (typeof item?.text === 'string' && item.text.trim()) return item.text;
  if (!Array.isArray(item?.content)) return '';
  return item.content
    .filter((block) => block && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function extractReasoningText(item) {
  const parts = [];
  if (Array.isArray(item?.summary)) {
    for (const entry of item.summary) {
      const text = typeof entry === 'string' ? entry : typeof entry?.text === 'string' ? entry.text : '';
      if (text.trim()) parts.push(text.trim());
    }
  }
  if (Array.isArray(item?.content)) {
    for (const entry of item.content) {
      const text = typeof entry === 'string' ? entry : typeof entry?.text === 'string' ? entry.text : '';
      if (text.trim()) parts.push(text.trim());
    }
  }
  if (typeof item?.text === 'string' && item.text.trim()) {
    parts.push(item.text.trim());
  }
  return parts.join('\n\n');
}

function extractCodexToolBlock(item) {
  const callId = typeof item?.id === 'string' ? item.id : undefined;
  const isError =
    item?.status === 'failed' ||
    item?.status === 'error' ||
    Boolean(item?.error) ||
    (typeof item?.exitCode === 'number' && item.exitCode !== 0);

  if (item.type === 'commandExecution') {
    const args = {
      command: typeof item.command === 'string' ? item.command : '',
      ...(typeof item.cwd === 'string' && item.cwd ? { cwd: item.cwd } : {}),
    };
    const outputParts = [];
    if (typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.trim()) {
      outputParts.push(item.aggregatedOutput.trim());
    } else if (typeof item.output === 'string' && item.output.trim()) {
      outputParts.push(item.output.trim());
    }
    if (typeof item.exitCode === 'number') {
      outputParts.push(`exit_code: ${item.exitCode}`);
    }
    return {
      type: 'tool_call',
      ...(callId ? { callId } : {}),
      name: 'bash',
      arguments: args,
      output: outputParts.join('\n') || (isError ? 'Command failed' : 'Completed'),
      ...(isError ? { isError: true } : {}),
    };
  }

  if (item.type === 'mcpToolCall') {
    const toolName = item.server && item.tool
      ? `mcp__${item.server}__${item.tool}`
      : item.tool || item.name || 'mcp_tool';
    let output = '';
    if (Array.isArray(item.result?.content)) {
      output = item.result.content
        .filter((c) => c && typeof c.text === 'string')
        .map((c) => c.text)
        .join('\n')
        .trim();
    } else if (typeof item.result === 'string') {
      output = item.result.trim();
    } else if (item.error) {
      output = typeof item.error === 'string' ? item.error : JSON.stringify(item.error);
    }
    return {
      type: 'tool_call',
      ...(callId ? { callId } : {}),
      name: toolName,
      arguments: item.arguments ?? {},
      output: output || (isError ? 'MCP tool failed' : 'Completed'),
      ...(isError ? { isError: true } : {}),
    };
  }

  if (item.type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes.map((c) => c?.path).filter(Boolean);
    const diffs = changes
      .map((c) => (typeof c?.diff === 'string' && c.diff.trim() ? `${c.path || ''}\n${c.diff.trim()}` : c?.path || ''))
      .filter(Boolean)
      .join('\n\n');
    return {
      type: 'tool_call',
      ...(callId ? { callId } : {}),
      name: 'file_change',
      arguments: { paths },
      output: diffs || (paths.length ? `Updated ${paths.join(', ')}` : 'Completed'),
      ...(isError ? { isError: true } : {}),
    };
  }

  if (item.type === 'webSearch' || item.type === 'imageView') {
    return {
      type: 'tool_call',
      ...(callId ? { callId } : {}),
      name: item.type === 'webSearch' ? 'web_search' : 'view_image',
      arguments: item.type === 'webSearch' ? { query: item.query || '' } : { path: item.path || '' },
      output: item.type === 'webSearch' ? String(item.query || 'Completed') : String(item.path || 'Completed'),
      ...(isError ? { isError: true } : {}),
    };
  }

  return null;
}

function extractMessages(thread) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  const messages = [];
  let pendingAssistantBlocks = [];
  const flushAssistant = () => {
    if (!pendingAssistantBlocks.length) return;
    messages.push({ role: 'assistant', blocks: pendingAssistantBlocks });
    pendingAssistantBlocks = [];
  };

  for (const turn of turns) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'userMessage') {
        flushAssistant();
        const text = extractUserText(item);
        if (text) messages.push({ role: 'user', text });
      } else if (item.type === 'reasoning') {
        const text = extractReasoningText(item);
        if (text) pendingAssistantBlocks.push({ type: 'reasoning', text });
      } else if (item.type === 'agentMessage') {
        const text = typeof item.text === 'string' ? item.text.trim() : '';
        if (text) pendingAssistantBlocks.push({ type: 'text', text });
      } else {
        const toolBlock = extractCodexToolBlock(item);
        if (toolBlock) pendingAssistantBlocks.push(toolBlock);
      }
    }
    flushAssistant();
  }
  return messages;
}

function normalizeThread(thread, fallbackCwd) {
  const id = typeof thread?.id === 'string' ? thread.id : '';
  const cwd = (typeof thread?.cwd === 'string' && thread.cwd) || fallbackCwd || '';
  return {
    id,
    externalSessionId: id,
    title: summarizeTitle(thread),
    cwd,
    updatedAt: toIsoTimestamp(thread?.updatedAt ?? thread?.createdAt),
    ...(typeof thread?.model === 'string' && thread.model ? { model: thread.model } : {}),
  };
}

/**
 * Create a contractVersion 1 external session importer for Codex CLI (`codex app-server`).
 * Zero `@deepseek-ai/*` imports.
 */
export function createCodexSessionImporter(driver, options = {}) {
  const sourceId = resolve(options.sourceDir || process.env.CODEX_HOME || join(homedir(), '.codex'));

  async function withServer(signal, action, scanning = false) {
    const binary = driver.getBinaryPath?.();
    if (!binary) throw new Error('Codex CLI is unavailable.');
    const deadline = new AbortController();
    const proc = spawnJsonLineProcess({
      binary,
      args: ['app-server'],
      signal: AbortSignal.any([signal, deadline.signal]),
      onMessage() {},
    });
    const timeout = setTimeout(() => deadline.abort(), 25_000);
    proc.done.catch(() => {});
    try {
      await proc.rpc('initialize', {
        clientInfo: { name: 'dsh-external-session-import', version: '1' },
        capabilities: { experimentalApi: true },
      });
      proc.writeLine({ method: 'initialized' });
      return await action(scanning ? (...args) => {
        timeout.refresh();
        return proc.rpc(...args);
      } : proc.rpc);
    } finally {
      clearTimeout(timeout);
      proc.stop();
    }
  }

  return {
    contractVersion: 1,
    providerId: driver.provider.id,
    sourceId,
    displayName: driver.provider.displayName,

    async scan({ signal, emit }) {
      await withServer(signal, async (rpc) => {
        let cursor;
        do {
          signal.throwIfAborted();
          const page = await rpc('thread/list', { limit: PROJECT_SCAN_PAGE_SIZE, cursor });
          for (const thread of page.data ?? []) {
            const cwd = thread.cwd?.trim();
            if (cwd && thread.id) await emit({ id: cwd, path: cwd, title: basename(cwd) || cwd }, normalizeThread(thread, cwd));
          }
          if (!page.nextCursor || page.nextCursor === cursor) break;
          cursor = page.nextCursor;
        } while (true);
      }, true);
    },

    async listProjects({ signal }) {
      return withServer(signal, async (rpc) => {
        const seen = new Map();
        let cursor = undefined;
        for (let page = 0; page < MAX_PROJECT_SCAN_PAGES; page += 1) {
          signal.throwIfAborted();
          const result = await rpc('thread/list', {
            limit: PROJECT_SCAN_PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          });
          const threads = Array.isArray(result?.data) ? result.data : [];
          for (const thread of threads) {
            const cwd = typeof thread?.cwd === 'string' ? thread.cwd.trim() : '';
            if (!cwd || seen.has(cwd)) continue;
            seen.set(cwd, {
              id: cwd,
              title: basename(cwd) || cwd,
              path: cwd,
            });
          }
          if (!result?.nextCursor || !threads.length) break;
          cursor = result.nextCursor;
        }
        return [...seen.values()];
      });
    },

    async listSessions({ projectId, cursor, signal }) {
      return withServer(signal, async (rpc) => {
        const result = await rpc('thread/list', {
          cwd: projectId,
          limit: PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        });
        const threads = Array.isArray(result?.data) ? result.data : [];
        return {
          sessions: threads
            .filter((thread) => typeof thread?.id === 'string' && thread.id)
            .map((thread) => normalizeThread(thread, projectId)),
          cursor: typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null,
        };
      });
    },

    async readSession({ sessionId, signal }) {
      return withServer(signal, async (rpc) => {
        const result = await rpc('thread/read', { threadId: sessionId, includeTurns: true });
        const thread = result?.thread;
        if (!thread || typeof thread.id !== 'string') {
          throw new Error('The Codex session is unavailable.');
        }
        return {
          ...normalizeThread(thread),
          messages: extractMessages(thread),
        };
      });
    },
  };
}
