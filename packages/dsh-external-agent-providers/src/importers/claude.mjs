import { createReadStream } from 'node:fs';
import { opendir, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const PAGE_SIZE = 40;
const MAX_SUMMARY_SCAN_LINES = 80;
const COMMAND_TAG_RE = /^\s*<(?:command-name|local-command-caveat|local-command-stdout|system-reminder)\b/;

function extractContentText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (part.type === 'tool_reference' && typeof part.tool_name === 'string') return `[tool: ${part.tool_name}]`;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractUserBlocks(content) {
  if (typeof content === 'string') {
    const text = content.trim();
    return text && !COMMAND_TAG_RE.test(text) ? [{ type: 'text', text }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim();
      if (text && !COMMAND_TAG_RE.test(text)) {
        blocks.push({ type: 'text', text });
      }
    } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
      blocks.push({
        type: 'tool_result',
        callId: block.tool_use_id,
        text: extractToolResultText(block.content),
        ...(block.is_error ? { isError: true } : {}),
      });
    }
  }
  return blocks;
}

function extractAssistantBlocks(content) {
  if (typeof content === 'string') {
    const text = content.trim();
    return text ? [{ type: 'text', text }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
      blocks.push({ type: 'reasoning', text: block.thinking.trim() });
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      blocks.push({ type: 'text', text: block.text.trim() });
    } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name) {
      blocks.push({
        type: 'tool_call',
        ...(typeof block.id === 'string' && block.id ? { callId: block.id } : {}),
        name: block.name,
        arguments: block.input ?? {},
      });
    }
  }
  return blocks;
}

function mergeAssistantBlocks(existingBlocks, incomingBlocks) {
  for (const incoming of incomingBlocks) {
    if (incoming.type === 'tool_call' && incoming.callId) {
      const dup = existingBlocks.find((b) => b.type === 'tool_call' && b.callId === incoming.callId);
      if (dup) continue;
      existingBlocks.push(incoming);
      continue;
    }
    const lastBlock = existingBlocks[existingBlocks.length - 1];
    if (lastBlock && lastBlock.type === incoming.type && typeof lastBlock.text === 'string' && typeof incoming.text === 'string') {
      if (incoming.text === lastBlock.text) continue;
      if (incoming.text.startsWith(lastBlock.text)) {
        lastBlock.text = incoming.text;
        continue;
      }
      if (lastBlock.text.startsWith(incoming.text)) continue;
    }
    existingBlocks.push(incoming);
  }
}

function summarizeTitle(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

async function scanSessionMetadata(filePath, signal) {
  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat?.isFile() || fileStat.size === 0) return null;

  const fallbackId = basename(filePath, '.jsonl');
  let sessionId = fallbackId;
  let cwd = '';
  let customTitle = '';
  let summaryTitle = '';
  let firstUserPrompt = '';
  let model = '';
  let updatedAt = fileStat.mtime.toISOString();

  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let lineCount = 0;
  try {
    for await (const line of rl) {
      if (signal?.aborted) break;
      if (!line.trim()) continue;
      lineCount += 1;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof entry.sessionId === 'string' && entry.sessionId.trim()) {
        sessionId = entry.sessionId.trim();
      }
      if (!cwd && typeof entry.cwd === 'string' && entry.cwd.trim()) {
        cwd = entry.cwd.trim();
      }
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
        customTitle = entry.customTitle.trim();
      } else if (entry.type === 'summary' && typeof entry.summary === 'string' && entry.summary.trim()) {
        summaryTitle = entry.summary.trim();
      }
      if (!firstUserPrompt && entry.type === 'user' && !entry.isMeta && !entry.isSidechain) {
        const text = extractContentText(entry.message?.content);
        if (text && !COMMAND_TAG_RE.test(text)) {
          firstUserPrompt = text;
        }
      }
      if (!model && entry.type === 'assistant' && typeof entry.message?.model === 'string' && entry.message.model) {
        model = entry.message.model;
      }
      if (typeof entry.timestamp === 'string' && entry.timestamp) {
        updatedAt = entry.timestamp;
      }
      if (cwd && (customTitle || firstUserPrompt) && lineCount >= MAX_SUMMARY_SCAN_LINES) {
        break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  signal?.throwIfAborted();

  if (!cwd) return null;
  const mtimeIso = fileStat.mtime.toISOString();
  const parsedUpdatedAt = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  if (!Number.isFinite(parsedUpdatedAt) || parsedUpdatedAt < fileStat.mtimeMs) {
    updatedAt = mtimeIso;
  }
  return {
    id: sessionId,
    externalSessionId: sessionId,
    title: summarizeTitle(customTitle || summaryTitle || firstUserPrompt),
    cwd,
    updatedAt,
    mtimeMs: fileStat.mtimeMs,
    filePath,
    ...(model ? { model } : {}),
  };
}

async function* scanSessions(projectsDir, signal) {
  const entries = await opendir(projectsDir).catch(() => null);
  if (!entries) return;
  for await (const dirent of entries) {
    signal?.throwIfAborted();
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
    const projectDir = join(projectsDir, dirent.name);
    const files = await opendir(projectDir).catch(() => null);
    if (!files) continue;
    for await (const file of files) {
      signal?.throwIfAborted();
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const meta = await scanSessionMetadata(join(projectDir, file.name), signal);
      if (meta) yield meta;
    }
  }
}

async function listAllSessions(projectsDir, signal) {
  const results = [];
  for await (const session of scanSessions(projectsDir, signal)) results.push(session);
  return results;
}

async function findSessionById(projectsDir, sessionId, signal) {
  const entries = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  if (sessionId && !sessionId.includes('/') && !sessionId.includes('\\') && !sessionId.includes('..')) {
    for (const dirent of entries) {
      signal?.throwIfAborted();
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
      const candidate = join(projectsDir, dirent.name, `${sessionId}.jsonl`);
      const meta = await scanSessionMetadata(candidate, signal);
      if (meta && meta.id === sessionId) return meta;
    }
  }
  const sessions = await listAllSessions(projectsDir, signal);
  return sessions.find((item) => item.id === sessionId) || null;
}

async function parseFullSession(meta, signal) {
  let customTitle = '';
  let summaryTitle = '';
  let firstUserPrompt = '';
  let model = meta.model || '';
  let updatedAt = meta.updatedAt;
  const messages = [];
  /** @type {Map<string, number>} */
  const assistantIndexById = new Map();

  const stream = createReadStream(meta.filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (signal?.aborted) break;
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.isSidechain) continue;
      if (typeof entry.timestamp === 'string' && entry.timestamp) {
        updatedAt = entry.timestamp;
      }
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
        customTitle = entry.customTitle.trim();
        continue;
      }
      if (entry.type === 'summary' && typeof entry.summary === 'string' && entry.summary.trim()) {
        summaryTitle = entry.summary.trim();
        continue;
      }
      if (entry.type === 'user' && !entry.isMeta) {
        const blocks = extractUserBlocks(entry.message?.content);
        if (!blocks.length) continue;
        if (!firstUserPrompt) {
          const firstText = blocks.find((b) => b.type === 'text')?.text;
          if (firstText) firstUserPrompt = firstText;
        }
        messages.push({ role: 'user', blocks });
      } else if (entry.type === 'assistant') {
        if (typeof entry.message?.model === 'string' && entry.message.model) {
          model = entry.message.model;
        }
        const blocks = extractAssistantBlocks(entry.message?.content);
        if (!blocks.length) continue;
        const messageId = typeof entry.message?.id === 'string' ? entry.message.id : '';
        if (messageId && assistantIndexById.has(messageId)) {
          const index = assistantIndexById.get(messageId);
          mergeAssistantBlocks(messages[index].blocks, blocks);
        } else {
          if (messageId) assistantIndexById.set(messageId, messages.length);
          messages.push({ role: 'assistant', blocks });
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  signal?.throwIfAborted();

  return {
    id: meta.id,
    externalSessionId: meta.externalSessionId,
    title: summarizeTitle(customTitle || summaryTitle || firstUserPrompt || meta.title),
    cwd: meta.cwd,
    updatedAt,
    ...(model ? { model } : {}),
    messages,
  };
}

/**
 * Create a contractVersion 1 external session importer for Claude Code local JSONL history.
 * Zero `@deepseek-ai/*` imports.
 */
export function createClaudeSessionImporter(driver, options = {}) {
  const configDir = resolve(options.configDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
  const projectsDir = resolve(options.projectsDir || join(configDir, 'projects'));

  return {
    contractVersion: 1,
    providerId: driver.provider.id,
    sourceId: configDir,
    displayName: driver.provider.displayName,

    async scan({ signal, emit }) {
      for await (const session of scanSessions(projectsDir, signal)) {
        const { cwd } = session;
        await emit({ id: cwd, path: cwd, title: basename(cwd) || cwd }, session);
      }
    },

    async listProjects({ signal }) {
      const sessions = await listAllSessions(projectsDir, signal);
      sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const seen = new Map();
      for (const session of sessions) {
        if (seen.has(session.cwd)) continue;
        seen.set(session.cwd, {
          id: session.cwd,
          title: basename(session.cwd) || session.cwd,
          path: session.cwd,
        });
      }
      return [...seen.values()];
    },

    async listSessions({ projectId, cursor, signal }) {
      const offset = Number(cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Invalid Claude session cursor.');
      }
      const sessions = (await listAllSessions(projectsDir, signal))
        .filter((item) => item.cwd === projectId)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      const next = offset + PAGE_SIZE;
      return {
        sessions: sessions.slice(offset, next).map(({ id, externalSessionId, title, cwd, updatedAt }) => ({
          id,
          externalSessionId,
          title,
          cwd,
          updatedAt,
        })),
        cursor: next < sessions.length ? String(next) : null,
      };
    },

    async readSession({ sessionId, signal }) {
      const match = await findSessionById(projectsDir, sessionId, signal);
      if (!match) throw new Error('The Claude Code session is unavailable.');
      return parseFullSession(match, signal);
    },
  };
}
