import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnJsonLineProcess } from '../runtime-kit.mjs';

const PAGE_SIZE = 40;

function normalizeCwd(rawCwd) {
  if (typeof rawCwd !== 'string') return '';
  const trimmed = rawCwd.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      // Fall through to percent-decoding below.
    }
  }
  if (!trimmed.includes('%')) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function normalizeSession(session) {
  const id = typeof session?.sessionId === 'string' ? session.sessionId : '';
  const cwd = normalizeCwd(session?.cwd);
  return {
    id,
    externalSessionId: id,
    title: typeof session?.title === 'string' ? session.title.replace(/\s+/g, ' ').trim().slice(0, 120) : '',
    cwd,
    updatedAt: typeof session?.updatedAt === 'string' ? session.updatedAt : null,
  };
}

/**
 * Create a contractVersion 1 external session importer for Antigravity CLI (`agy acp`).
 * Zero `@deepseek-ai/*` imports.
 */
export function createAntigravitySessionImporter(driver, options = {}) {
  const sourceId = resolve(
    options.sourceDir || process.env.ANTIGRAVITY_HOME || join(homedir(), '.gemini', 'antigravity'),
  );

  async function withAcp(signal, onMessage, action, scanning = false) {
    const binary = driver.getBinaryPath?.();
    if (!binary) throw new Error('Antigravity CLI is unavailable.');
    const deadline = new AbortController();
    const proc = spawnJsonLineProcess({
      binary,
      args: ['acp'],
      signal: AbortSignal.any([signal, deadline.signal]),
      onMessage: onMessage || (() => {}),
    });
    const timeout = setTimeout(() => deadline.abort(), 25_000);
    proc.done.catch(() => {});
    try {
      await proc.rpc('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-external-session-import', version: '1' },
        clientCapabilities: {},
      });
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
      await withAcp(signal, null, async (rpc) => {
        let cursor;
        do {
          signal.throwIfAborted();
          const page = await rpc('session/list', cursor ? { cursor } : {});
          for (const item of page.sessions ?? []) {
            const session = normalizeSession(item);
            if (session.cwd && session.id) {
              await emit({ id: session.cwd, title: basename(session.cwd) || session.cwd, path: session.cwd }, session);
            }
          }
          if (!page.nextCursor || page.nextCursor === cursor) break;
          cursor = page.nextCursor;
        } while (true);
      }, true);
    },

    async listProjects({ signal }) {
      return withAcp(signal, null, async (rpc) => {
        const result = await rpc('session/list', {});
        const sessions = Array.isArray(result?.sessions) ? result.sessions : [];
        const seen = new Map();
        for (const session of sessions) {
          const cwd = normalizeCwd(session?.cwd);
          if (!cwd || seen.has(cwd)) continue;
          seen.set(cwd, {
            id: cwd,
            title: basename(cwd) || cwd,
            path: cwd,
          });
        }
        return [...seen.values()];
      });
    },

    async listSessions({ projectId, cursor, signal }) {
      const offset = Number(cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Invalid Antigravity session cursor.');
      }
      const targetCwd = normalizeCwd(projectId);
      return withAcp(signal, null, async (rpc) => {
        const result = await rpc('session/list', {});
        const sessions = (Array.isArray(result?.sessions) ? result.sessions : [])
          .filter(
            (item) => typeof item?.sessionId === 'string' && item.sessionId && normalizeCwd(item.cwd) === targetCwd,
          )
          .map(normalizeSession);
        const next = offset + PAGE_SIZE;
        return {
          sessions: sessions.slice(offset, next),
          cursor: next < sessions.length ? String(next) : null,
        };
      });
    },

    async readSession({ sessionId, signal }) {
      const messages = [];
      /** @type {Map<string, any>} */
      const toolBlocksById = new Map();

      const ensureAssistant = () => {
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant') return last;
        const msg = { role: 'assistant', blocks: [] };
        messages.push(msg);
        return msg;
      };

      const pushUserText = (text) => {
        if (!text) return;
        const last = messages[messages.length - 1];
        if (last && last.role === 'user') {
          const lastBlock = last.blocks[last.blocks.length - 1];
          if (lastBlock && lastBlock.type === 'text') {
            lastBlock.text += text;
            return;
          }
          last.blocks.push({ type: 'text', text });
        } else {
          messages.push({ role: 'user', blocks: [{ type: 'text', text }] });
        }
      };

      const pushAssistantText = (blockType, text) => {
        if (!text) return;
        const msg = ensureAssistant();
        const lastBlock = msg.blocks[msg.blocks.length - 1];
        if (lastBlock && lastBlock.type === blockType) {
          lastBlock.text += text;
        } else {
          msg.blocks.push({ type: blockType, text });
        }
      };

      const extractAcpOutput = (update) => {
        if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) return update.rawOutput.trim();
        if (update.rawOutput && typeof update.rawOutput === 'object') {
          try {
            return JSON.stringify(update.rawOutput);
          } catch {}
        }
        if (Array.isArray(update.content)) {
          const parts = update.content
            .map((c) => {
              if (!c || typeof c !== 'object') return '';
              if (typeof c.text === 'string') return c.text;
              if (c.content && typeof c.content.text === 'string') return c.content.text;
              return '';
            })
            .filter(Boolean);
          if (parts.length) return parts.join('\n').trim();
        }
        if (typeof update.error === 'string' && update.error.trim()) return update.error.trim();
        if (typeof update.title === 'string' && update.title.trim()) return update.title.trim();
        return '';
      };

      const upsertAcpTool = (update) => {
        const callId = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : '';
        const isError = update.status === 'failed' || update.status === 'error' || Boolean(update.error);
        const output = extractAcpOutput(update);
        const existing = callId ? toolBlocksById.get(callId) : undefined;
        if (existing) {
          if (typeof update.name === 'string' && update.name) existing.name = update.name;
          if (update.args !== undefined || update.rawInput !== undefined) {
            existing.arguments = update.args ?? update.rawInput ?? existing.arguments;
          }
          if (output) existing.output = output;
          if (isError) existing.isError = true;
          return;
        }
        const msg = ensureAssistant();
        const block = {
          type: 'tool_call',
          ...(callId ? { callId } : {}),
          name: (typeof update.name === 'string' && update.name) || update.kind || 'external_tool',
          arguments: update.args ?? update.rawInput ?? {},
          output: output || (isError ? 'Tool failed' : 'Completed'),
          ...(isError ? { isError: true } : {}),
        };
        if (callId) toolBlocksById.set(callId, block);
        msg.blocks.push(block);
      };

      return withAcp(
        signal,
        (msg) => {
          if (msg?.method !== 'session/update') return;
          if (msg.params?.sessionId && msg.params.sessionId !== sessionId) return;
          const update = msg.params?.update;
          if (!update || typeof update !== 'object') return;
          const text = update.content?.type === 'text' && typeof update.content.text === 'string'
            ? update.content.text
            : '';
          if (update.sessionUpdate === 'user_message_chunk') {
            pushUserText(text);
          } else if (update.sessionUpdate === 'agent_thought_chunk') {
            pushAssistantText('reasoning', text);
          } else if (update.sessionUpdate === 'agent_message_chunk') {
            pushAssistantText('text', text);
          } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            upsertAcpTool(update);
          }
        },
        async (rpc) => {
          const listed = await rpc('session/list', {});
          const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
          const match = sessions.find((item) => item?.sessionId === sessionId);
          const normalizedCwd = normalizeCwd(match?.cwd);
          if (!match || !normalizedCwd) {
            throw new Error('The Antigravity session is unavailable.');
          }
          const loaded = await rpc('session/load', {
            sessionId,
            cwd: match.cwd,
            mcpServers: [],
          });
          // Drain queued `session/update` notifications that arrived before the `session/load` response.
          await new Promise((resolveDrain) => setImmediate(resolveDrain));
          const model = typeof loaded?.models?.currentModelId === 'string' && loaded.models.currentModelId
            ? loaded.models.currentModelId
            : undefined;
          const cleanedMessages = messages
            .map(({ role, blocks }) => ({
              role,
              blocks: blocks
                .map((block) => {
                  if (block.type === 'text' || block.type === 'reasoning') {
                    const trimmed = block.text.trim();
                    return trimmed ? { type: block.type, text: trimmed } : null;
                  }
                  return block;
                })
                .filter(Boolean),
            }))
            .filter(({ blocks }) => blocks.length > 0);
          return {
            ...normalizeSession(match),
            ...(model ? { model } : {}),
            messages: cleanedMessages,
          };
        },
      );
    },
  };
}
