import { createCatalog, cursorWindow, projectTree } from './catalog.mjs';
import { createHash } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { groupingFor } from './grouping.mjs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { installModelSelection } from '@deepseek-ai/dsh-agent';
import {
  AssistantStreamAccumulator,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm';
import { KNOWN_SESSION_EVENT_TYPES, Session, appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session';

export const name = 'external-agent-session-import';
export const inject = ['agents', 'externalAgents', 'sessionPersistence', 'sessions'];

const API = '/api/dsh-external-agents/session-import';
const SOURCE_RECORD = 'plugin:dsh-external-agents/session-import';
const CLI_BINDING_RECORD = 'plugin:dsh-external-agents/cli-binding';
const append = { surfaceOp: 'append' };

class ImportError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function digest(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

// Keep the identity lock through setup and live-event flush. A fixed set of
// lock files bounds disk usage. Colliding threads wait but never share data.
// This lock always precedes the short global JSONL publication lock.
async function withImportLock(persistence, key, signal, action) {
  const rawRoot = persistence?.config?.root ?? persistence?.rootPath;
  if (!rawRoot) return action();
  const root = resolve(rawRoot);
  await mkdir(join(root, '.import-staging'), { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(root, '.import-staging', `thread-${key.slice(0, 2)}.sqlite`));
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const deadline = performance.now() + 10000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if ((error?.errcode & 0xff) !== 5 || performance.now() >= deadline) throw error; // SQLITE_BUSY
        await delay(20, undefined, { signal });
      }
    }
    return await action();
  } finally {
    db.close();
  }
}

function requiredString(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) {
    throw new ImportError(400, `Invalid ${field}.`);
  }
  return value;
}

function normalizeSummary(session) {
  return {
    id: requiredString(session?.id, 'session ID'),
    externalSessionId: typeof session?.externalSessionId === 'string' && session.externalSessionId.trim()
      ? session.externalSessionId.trim()
      : null,
    title: typeof session.title === 'string' ? session.title : '',
    cwd: requiredString(session.cwd, 'working directory'),
    updatedAt: typeof session.updatedAt === 'string' || Number.isFinite(session.updatedAt)
      ? session.updatedAt : null,
  };
}

function externalKey(providerId, externalSessionId) {
  return JSON.stringify([providerId, externalSessionId]);
}

function serializeArguments(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '{}';
  }
}

async function localDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const canonical = await realpath(path).catch(() => null);
  return canonical && (await stat(canonical).catch(() => null))?.isDirectory() ? canonical : null;
}

function normalizeBlocks(message) {
  if (Array.isArray(message?.blocks)) {
    const blocks = [];
    for (const raw of message.blocks) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.type === 'text' || raw.type === 'reasoning') {
        if (typeof raw.text !== 'string') throw new ImportError(502, 'The provider returned an invalid block.');
        if (!raw.text.trim()) continue;
        blocks.push({ type: raw.type, text: raw.text });
      } else if (raw.type === 'tool_call') {
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'external_tool';
        const callId = typeof raw.callId === 'string' && raw.callId.trim() ? raw.callId.trim() : '';
        const args = serializeArguments(raw.arguments);
        const output = typeof raw.output === 'string' ? raw.output : undefined;
        blocks.push({
          type: 'tool_call',
          ...(callId ? { callId } : {}),
          name,
          arguments: args,
          ...(output !== undefined ? { output } : {}),
          ...(raw.isError ? { isError: true } : {}),
        });
      } else if (raw.type === 'tool_result') {
        const callId = typeof raw.callId === 'string' && raw.callId.trim() ? raw.callId.trim() : '';
        const text = typeof raw.text === 'string' ? raw.text : '';
        blocks.push({
          type: 'tool_result',
          ...(callId ? { callId } : {}),
          text,
          ...(raw.isError ? { isError: true } : {}),
        });
      }
    }
    return blocks;
  }
  if (typeof message?.text !== 'string') {
    throw new ImportError(502, 'The provider returned an invalid message.');
  }
  if (!message.text.trim()) return [];
  return [{ type: 'text', text: message.text }];
}

async function readSnapshot(source, sessionId, signal) {
  const raw = await source.importer.readSession({ sessionId, signal });
  signal.throwIfAborted();
  const summary = normalizeSummary(raw);
  if (summary.id !== sessionId || !Array.isArray(raw.messages)) {
    throw new ImportError(502, 'The provider returned an invalid session snapshot.');
  }
  const messages = raw.messages.map((item) => {
    if (!item || typeof item !== 'object' || !['user', 'assistant'].includes(item.role)) {
      throw new ImportError(502, 'The provider returned an invalid message.');
    }
    const blocks = normalizeBlocks(item);
    return { role: item.role, blocks };
  }).filter(({ blocks }) => blocks.length > 0);
  const snapshot = {
    id: summary.id,
    externalSessionId: summary.externalSessionId ?? summary.id,
    title: summary.title,
    cwd: summary.cwd,
    model: typeof raw.model === 'string' && raw.model ? raw.model : 'default',
  };
  // Hash the same JSON incrementally, without allocating a session-sized string.
  const hash = createHash('sha256').update(JSON.stringify(snapshot).slice(0, -1) + ',"messages":[');
  for (const [i, { role, blocks }] of messages.entries()) {
    if (i) hash.update(',');
    hash.update('{"role":' + JSON.stringify(role) + ',"blocks":[');
    for (const [j, block] of blocks.entries()) {
      if (j) hash.update(',');
      hash.update(JSON.stringify(block));
    }
    hash.update(']}');
  }
  return { ...snapshot, messages, revision: hash.update(']}').digest('hex') };
}

function buildAssistantStream(blocks) {
  const stream = new AssistantStreamAccumulator();
  const now = Date.now();
  blocks.forEach((block, index) => {
    if (block.type === 'reasoning') {
      stream.push({ time: now, chunk: { type: 'block-start', index, blockType: 'reasoning' } });
      stream.push({ time: now, chunk: { type: 'reasoning-delta', index, text: block.text } });
      stream.push({ time: now, chunk: { type: 'block-end', index, block: { type: 'reasoning', text: block.text } } });
    } else if (block.type === 'tool-call') {
      stream.push({ time: now, chunk: { type: 'block-start', index, blockType: 'tool-call' } });
      stream.push({
        time: now,
        chunk: { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments },
      });
      stream.push({ time: now, chunk: { type: 'block-end', index, block } });
    } else {
      stream.push({ time: now, chunk: { type: 'block-start', index, blockType: 'text' } });
      stream.push({ time: now, chunk: { type: 'text-delta', index, text: block.text } });
      stream.push({ time: now, chunk: { type: 'block-end', index, block: { type: 'text', text: block.text } } });
    }
  });
  stream.push({ time: now, chunk: { type: 'finish', reason: { kind: 'stop' } } });
  return stream.snapshot();
}

function makeSeed(sessionId, source, snapshot, titleEnabled, driver, initialModelSelection, executionPath, historyDirectory, historyOnly) {
  const session = Session.create(sessionId);
  if (historyOnly && executionPath && historyDirectory) {
    // Missing history has no executable checkout. Keep the unavailable root
    // so the native directory fallback cannot run it in the parent project.
    if (KNOWN_SESSION_EVENT_TYPES.has('workspace-root/change')) {
      session.append('workspace-root/change', { cwd: executionPath });
    }
    if (historyDirectory.get(session) !== executionPath) {
      session.append('working-directory/change', { cwd: executionPath });
    }
    if (historyDirectory.get(session) !== executionPath) throw new ImportError(409, 'Unsupported working directory history.');
  }
  let turn = 0;
  let step = 0;
  let stepOpen = false;
  let hasAssistant = false;
  let syntheticCallSeq = 0;
  const callIdMap = new Map();
  const pendingToolCalls = new Map();

  const openTurn = () => {
    if (turn > 0) closeTurn();
    session.append('turn/start', { turn: ++turn });
    step = 0;
    stepOpen = false;
    hasAssistant = false;
    openStep();
    if (turn === 1) {
      session.append('system/message', { turn, step, message: createSystemMessage('') }, append);
    }
  };
  const openStep = () => {
    if (stepOpen) return;
    step += 1;
    session.append('step/start', { turn, step });
    stepOpen = true;
  };
  const closeStep = () => {
    if (!stepOpen) return;
    session.append('step/end', { turn, step });
    stepOpen = false;
  };
  const closeTurn = () => {
    closeStep();
    if (turn > 0) {
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
    }
  };

  const appendToolResult = (callId, text, isError) => {
    if (!stepOpen) openStep();
    const summaryText = text || (isError ? 'Tool failed' : 'Completed');
    const message = createToolResultMessage({
      callId: ToolCallId(callId),
      content: [{ type: 'text', text: summaryText }],
      isError: Boolean(isError),
    });
    session.append(
      'tool/result',
      {
        turn,
        step,
        message,
        ...(isError
          ? {
              error: {
                name: 'ExternalToolError',
                code: 'EXTERNAL_TOOL_ERROR',
                reason: summaryText.slice(0, 400),
              },
            }
          : {}),
      },
      append,
    );
    pendingToolCalls.delete(callId);
  };

  const flushPendingToolCalls = () => {
    if (pendingToolCalls.size === 0) return;
    for (const callId of [...pendingToolCalls.keys()]) {
      appendToolResult(callId, 'Completed', false);
    }
    closeStep();
  };

  for (const { role, blocks } of snapshot.messages) {
    if (role === 'user') {
      const toolResults = blocks.filter((block) => block.type === 'tool_result');
      const textBlocks = blocks.filter((block) => block.type === 'text');

      if (toolResults.length > 0 && turn > 0 && pendingToolCalls.size > 0) {
        for (const result of toolResults) {
          const mappedId = result.callId ? callIdMap.get(result.callId) : undefined;
          if (!mappedId || !pendingToolCalls.has(mappedId)) continue;
          appendToolResult(mappedId, result.text, result.isError);
        }
        if (pendingToolCalls.size === 0) closeStep();
      }

      if (textBlocks.length === 0) continue;
      if (turn === 0 || hasAssistant) {
        flushPendingToolCalls();
        openTurn();
      } else if (!stepOpen) {
        openStep();
      }
      const content = textBlocks.map(({ text }) => ({ type: 'text', text }));
      session.append('user/message', createUserMessage({ content, source: { kind: 'user' } }), append);
      continue;
    }

    // Assistant message: may contain reasoning, text, and tool_call blocks in sequence.
    if (turn === 0) openTurn();
    if (pendingToolCalls.size > 0) flushPendingToolCalls();

    /** @type {Array<any>} */
    let contentBlocks = [];
    /** @type {Array<{ callId: string; name: string; arguments: string; output?: string; isError?: boolean }>} */
    let stepToolCalls = [];

    const flushAssistantStep = () => {
      if (contentBlocks.length === 0 && stepToolCalls.length === 0) return;
      if (pendingToolCalls.size > 0) flushPendingToolCalls();
      if (!stepOpen) openStep();
      const message = createAssistantMessage({
        content: contentBlocks,
        source: { provider: source.providerId, model: snapshot.model },
      });
      session.append(
        'assistant/message',
        { turn, step, message, stream: buildAssistantStream(contentBlocks) },
        append,
      );
      hasAssistant = true;

      if (stepToolCalls.length > 0) {
        let allResolvedInline = true;
        for (const tc of stepToolCalls) {
          session.append('tool/call', {
            turn,
            step,
            callId: ToolCallId(tc.callId),
            name: tc.name,
            arguments: tc.arguments,
          });
          pendingToolCalls.set(tc.callId, tc);
          if (tc.output !== undefined) {
            appendToolResult(tc.callId, tc.output, tc.isError);
          } else {
            allResolvedInline = false;
          }
        }
        if (allResolvedInline) closeStep();
      } else {
        closeStep();
      }
      contentBlocks = [];
      stepToolCalls = [];
    };

    for (const block of blocks) {
      if (block.type === 'reasoning') {
        if (stepToolCalls.length > 0 && stepToolCalls.every((tc) => tc.output !== undefined)) {
          flushAssistantStep();
        }
        contentBlocks.push({ type: 'reasoning', text: block.text });
      } else if (block.type === 'text') {
        if (stepToolCalls.length > 0 && stepToolCalls.every((tc) => tc.output !== undefined)) {
          flushAssistantStep();
        }
        contentBlocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'tool_call') {
        syntheticCallSeq += 1;
        const rawId = block.callId || `call_${syntheticCallSeq}`;
        const mappedId = `imp_${turn}_${syntheticCallSeq}_${rawId}`;
        if (block.callId) callIdMap.set(block.callId, mappedId);
        const toolBlock = {
          type: 'tool-call',
          id: ToolCallId(mappedId),
          name: block.name,
          arguments: block.arguments,
        };
        contentBlocks.push(toolBlock);
        stepToolCalls.push({
          callId: mappedId,
          name: block.name,
          arguments: block.arguments,
          output: block.output,
          isError: block.isError,
        });
        if (block.output !== undefined && stepToolCalls.every((tc) => tc.output !== undefined)) {
          flushAssistantStep();
        }
      }
    }
    flushAssistantStep();
  }
  flushPendingToolCalls();
  closeTurn();
  if (turn === 0) {
    throw new ImportError(400, 'This session has no text messages to import.', 'empty-session');
  }
  if (titleEnabled && snapshot.title.trim()) {
    session.append('session/title', {
      title: Array.from(snapshot.title.trim().replace(/\s+/g, ' ')).slice(0, 100).join(''),
      source: { kind: 'user' },
      messageSeqs: [],
    });
  }
  const historyLength = session.snapshotEvents().length;
  function finishImport(targetSession) {
    if (initialModelSelection) {
      targetSession.append('model/selection', initialModelSelection);
    }
    if (driver?.id && snapshot.externalSessionId && driver.capabilities?.resume !== false) {
      const syncedUpToSeq = historyLength;
      appendPluginRecord(targetSession, CLI_BINDING_RECORD, {
        engine: driver.id,
        provider: source.providerId,
        model: snapshot.model === 'default' ? '' : snapshot.model,
        reasoning: '',
        permission: 'default',
        planMode: false,
        externalSessionId: snapshot.externalSessionId,
        dshSessionId: sessionId,
        syncedUpToTurn: turn,
        syncedUpToSeq,
        imported: true,
      });
    }
    appendPluginRecord(targetSession, SOURCE_RECORD, {
      dshSessionId: sessionId,
      providerId: source.providerId,
      sourceId: source.sourceId,
      externalSessionId: snapshot.externalSessionId,
      sourceSessionId: snapshot.id,
      revision: snapshot.revision,
      ...(executionPath && { executionPath }),
    });
  }
  // Only the final source record commits the import, so every earlier prefix
  // remains safe to replay and an aborted setup cannot publish a completed import.
  return { seed: session.snapshotEvents(), historyLength, finishImport };
}

async function resolveImportedModelSelection(ctx, providerId, preferredModel) {
  const llm = ctx.get?.('llm');
  if (!llm || typeof llm.listModels !== 'function') return undefined;
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
  if (!providers.some((p) => p?.id === providerId)) return undefined;
  const models = await llm.listModels(providerId).catch(() => []);
  if (!Array.isArray(models) || models.length === 0) return undefined;
  const exact = preferredModel && models.find((m) => m?.id === preferredModel);
  if (exact) return { provider: providerId, model: exact.id };
  const fallback = models.find((m) => m?.id === 'default') || models[0];
  return fallback?.id ? { provider: providerId, model: fallback.id } : undefined;
}

function hasImportSource(events, sessionId) {
  return events.some((event) => {
    const record = pluginRecordOf(event);
    return record?.type === SOURCE_RECORD && record.data?.dshSessionId === sessionId;
  });
}

async function existingImport(ctx, sessionId) {
  const handle = await ctx.sessionPersistence.open(sessionId, 'read');
  try {
    const { events } = await handle.read(0);
    return hasImportSource(events, sessionId);
  } finally {
    await handle.close();
  }
}

function extractRecordKeys(sessionId, event) {
  const record = pluginRecordOf(event);
  if (!record || !record.data || typeof record.data !== 'object') return [];
  const data = record.data;
  const keys = [];
  if (record.type === CLI_BINDING_RECORD) {
    // The source record indexes both IDs. A staged binding is not a commit.
    if (data.imported === true) return [];
    if (typeof data.dshSessionId === 'string' && data.dshSessionId !== sessionId) return [];
    if (typeof data.provider === 'string' && data.provider && typeof data.externalSessionId === 'string' && data.externalSessionId) {
      keys.push(externalKey(data.provider, data.externalSessionId));
    }
  } else if (record.type === SOURCE_RECORD) {
    if (typeof data.dshSessionId === 'string' && data.dshSessionId !== sessionId) return [];
    if (typeof data.providerId === 'string' && data.providerId) {
      if (typeof data.externalSessionId === 'string' && data.externalSessionId) {
        keys.push(externalKey(data.providerId, data.externalSessionId));
      }
      if (typeof data.sourceSessionId === 'string' && data.sourceSessionId && data.sourceSessionId !== data.externalSessionId) {
        keys.push(externalKey(data.providerId, data.sourceSessionId));
      }
    }
  }
  return keys;
}

function createSessionIndex(ctx, indexSignal) {
  /** @type {Map<string, { revision: unknown, nativeId?: string, keys: Set<string>, imports: Set<string> }>} */
  const bySession = new Map();
  /** @type {Map<string, Set<string>>} */
  const byExternal = new Map();
  let syncing = null;

  function addMapping(sessionId, key) {
    let owners = byExternal.get(key);
    if (!owners) {
      owners = new Set();
      byExternal.set(key, owners);
    }
    owners.add(sessionId);
  }

  function removeSession(sessionId) {
    const entry = bySession.get(sessionId);
    if (!entry) return;
    for (const key of entry.keys) {
      const owners = byExternal.get(key);
      if (!owners) continue;
      owners.delete(sessionId);
      if (!owners.size) byExternal.delete(key);
    }
    bySession.delete(sessionId);
  }

  function recordEvent(sessionId, event, stored = false) {
    const record = pluginRecordOf(event);
    // Live bindings prevent importing an active native thread. Only persisted
    // source records can prove that an import completed.
    if (!stored && record?.type === SOURCE_RECORD) return;
    const keys = extractRecordKeys(sessionId, event);
    if (!keys.length) return;
    let entry = bySession.get(sessionId);
    if (!entry) {
      entry = { revision: undefined, keys: new Set(), imports: new Set() };
      bySession.set(sessionId, entry);
    }
    const imported = record?.type === SOURCE_RECORD;
    if (imported && typeof record.data?.externalSessionId === 'string' && record.data.externalSessionId) {
      entry.nativeId = record.data.externalSessionId;
    }
    for (const key of keys) {
      if (imported) entry.imports.add(key);
      entry.keys.add(key);
      addMapping(sessionId, key);
    }
  }

  async function indexStoredSession(sessionId, revision, signal, strict) {
    let handle;
    try {
      handle = await ctx.sessionPersistence.open(sessionId, 'read');
    } catch (error) {
      // Browsing is best-effort. A lock-protected duplicate check must be complete.
      if (strict) throw error;
      return;
    }
    try {
      const { events } = await handle.read(0);
      signal?.throwIfAborted();
      removeSession(sessionId);
      bySession.set(sessionId, { revision, keys: new Set(), imports: new Set() });
      for (const event of events) recordEvent(sessionId, event, true);
    } finally {
      await handle.close();
    }
  }

  async function refresh(strict) {
    const listed = await ctx.sessionPersistence.list({ signal: indexSignal });
    const liveSessions = ctx.get('sessions')?.list?.() ?? [];
    const seen = new Set();
    for (const item of listed) {
      indexSignal?.throwIfAborted();
      const id = item?.header?.id;
      if (typeof id !== 'string' || !id) continue;
      seen.add(id);
      const existing = bySession.get(id);
      if (existing && existing.revision !== undefined && existing.revision === item.revision) continue;
      await indexStoredSession(id, item.revision, indexSignal, strict);
    }
    for (const live of liveSessions) {
      const id = live?.id;
      if (typeof id !== 'string' || !id) continue;
      seen.add(id);
      if (typeof live.snapshotEvents !== 'function') continue;
      for (const event of live.snapshotEvents()) {
        recordEvent(id, event);
      }
    }
    for (const id of [...bySession.keys()]) {
      if (!seen.has(id)) removeSession(id);
    }
  }

  async function sync(signal, strict = false) {
    if (typeof ctx.sessionPersistence.list !== 'function') return;
    signal?.throwIfAborted();
    while (syncing) {
      const current = syncing;
      try {
        await current.promise;
      } catch (error) {
        // Browsing can retry a failed strict scan with its own read policy.
        if (strict || !current.strict) throw error;
        signal?.throwIfAborted();
        continue;
      }
      signal?.throwIfAborted();
      if (!strict) return;
    }
    syncing = { strict, promise: refresh(strict) };
    try {
      await syncing.promise;
    } finally {
      syncing = null;
    }
    signal?.throwIfAborted();
  }

  function findSessionId(providerId, candidates, importsOnly = false) {
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate) continue;
      const key = externalKey(providerId, candidate);
      for (const owner of byExternal.get(key) ?? []) {
        if (!importsOnly || bySession.get(owner)?.imports.has(key)) return owner;
      }
    }
    return undefined;
  }

  ctx.on('session/event', (subject, event) => {
    const sessionId = subject?.id;
    if (typeof sessionId === 'string' && sessionId) recordEvent(sessionId, event);
  });

  return { sync, findSessionId, removeSession, nativeId: (id) => bySession.get(id)?.nativeId };
}

export function apply(ctx) {
  const pending = new Map();
  const lifetime = new AbortController();
  const index = createSessionIndex(ctx, lifetime.signal);
  ctx.effect(() => () => lifetime.abort(), 'external-session-import requests');

  // Failed imports can leave append-only history behind. Refuse activation
  // before queued work runs, including direct resume of older partial logs.
  ctx.on('agent/created', ({ agent }) => {
    const { session } = agent;
    if (
      /^session-import-[0-9a-f]{64}(?:-\d+)?$/.test(session.id) &&
      !hasImportSource(session.snapshotEvents(), session.id)
    ) {
      throw new Error('Incomplete import. Retry the original import before continuing.');
    }
  });

  // DSH normally recovers a missing directory by moving to the header cwd.
  // A grouping decision must never authorize that move for an external session.
  ctx.on('working-directory/access', async ({ agent, path }, next) => {
    if (path === null) {
      const current = ctx.get('workingDirectory')?.get(agent.session);
      if (current && current !== agent.session.header.cwd && await localDirectory(current) !== current) {
        const imported = agent.session.snapshotEvents().some(event => {
          const record = pluginRecordOf(event);
          return record?.type === SOURCE_RECORD && record.data.executionPath === current;
        });
        if (imported) throw new Error('Imported working directory unavailable. Restore it or explicitly choose another directory.');
      }
    }
    return next();
  });

  async function importSession(source, sessionId, workspace, signal, project, origin) {
    const destination = workspace?.path ?? project?.path;
    const outcome = await ensureSession(source, sessionId, destination, signal, origin);
    if (!workspace && !project) return outcome;
    signal.throwIfAborted();
    if (outcome.existing) {
      // Imported worktrees store the grouping directory in the header. The
      // active execution directory may be a child and must not replace it.
      const header = ctx.agents.get(outcome.sessionId)?.session?.header
        ?? (await ctx.sessionPersistence.stat(outcome.sessionId))?.header;
      const existingCwd = await localDirectory(header?.cwd);
      if (!existingCwd) {
        throw new ImportError(409, 'Cannot verify the stored session directory.', 'workspace-unavailable');
      }
      if (existingCwd !== destination) {
        throw new ImportError(400, 'The session working directory differs from the workspace path.', 'workspace-mismatch');
      }
    }
    let reusedWorkspace;
    if (project) {
      const registry = ctx.get('workspaceRegistry');
      const existing = await registry.resolveByPath(project.path);
      workspace = existing ?? await registry.create(project.path, project.title);
      reusedWorkspace = Boolean(existing);
      // Attachment can fail independently after the registry has changed.
      if (!existing) project.created?.set(project.path, workspace.id);
    }
    const attached = !workspace.sessionIds.includes(outcome.sessionId);
    if (attached) await workspace.attachSession(outcome.sessionId);
    return { ...outcome, attached, ...(project ? { workspaceId: workspace.id, reusedWorkspace } : {}) };
  }

  async function ensureSession(source, sessionId, workspacePath, signal, origin) {
    const baseId = `session-import-${digest([source.providerId, source.sourceId, sessionId])}`;
    const previous = pending.get(baseId);
    if (previous) {
      const outcome = await previous;
      return { sessionId: outcome.sessionId, existing: true };
    }

    const operation = (async () => {
      await index.sync(signal);
      const known = index.findSessionId(source.providerId, [sessionId]);
      const snapshot = known ? null : await readSnapshot(source, sessionId, signal);
      const nativeId = snapshot?.externalSessionId ?? index.nativeId(known) ?? sessionId;
      const key = digest([source.providerId, nativeId]);
      return withImportLock(ctx.sessionPersistence, key, signal, async () => {
        // A different process may have finished while this request waited.
        await index.sync(signal, true);
        const existing = index.findSessionId(source.providerId, [sessionId, nativeId]);
        if (existing) return { sessionId: existing, existing: true };
        if (!snapshot) throw new ImportError(409, 'The original session changed. Retry the import.');
        return createImported(snapshot);
      });
    })();
    pending.set(baseId, operation);
    try {
      return await operation;
    } finally {
      pending.delete(baseId);
    }

    async function createImported(snapshot) {
      // DSH storage is append-only. Never overwrite or attach a failed partial log.
      let target = baseId;
      for (let attempt = 1; await ctx.sessionPersistence.stat(target); attempt++) {
        signal.throwIfAborted();
        if (await existingImport(ctx, target)) return { sessionId: target, existing: true };
        target = `${baseId}-${attempt}`;
      }
      if (!snapshot.messages.length) throw new ImportError(400, 'This session has no text messages to import.', 'empty-session');
      const currentPath = await localDirectory(snapshot.cwd);
      const sourcePath = origin?.path;
      const historyOnly = origin?.missing && !currentPath && snapshot.cwd === sourcePath && workspacePath !== sourcePath;
      if (origin?.missing && !historyOnly) throw new ImportError(409, 'Source directory changed. Reopen the import dialog.');
      const cwd = historyOnly ? sourcePath : currentPath;
      if (!cwd) {
        throw new ImportError(400, 'The source working directory is unavailable on the Harness host.', 'invalid-path');
      }
      if (workspacePath && cwd !== (sourcePath ?? workspacePath)) {
        throw new ImportError(400, 'The session working directory differs from the workspace path.', 'workspace-mismatch');
      }

      signal.throwIfAborted();
      const defaults = ctx.get('agentDefaultModel');
      const agentOptions = defaults ? {
        get provider() { return defaults.currentSelection().provider; },
        get model() { return defaults.currentSelection().model; },
        get reasoningEffort() { return defaults.currentSelection().reasoningEffort; },
      } : {};
      const presets = ctx.get('agentPresets');
      const preset = presets ? (await presets.resolve(undefined)).id : undefined;
      const driver = ctx.externalAgents.getDriverByProvider?.(source.providerId);
      const initialModelSelection = await resolveImportedModelSelection(ctx, source.providerId, snapshot.model);
      const executionPath = workspacePath && cwd !== workspacePath ? cwd : undefined;
      const directory = ctx.get('workingDirectory');
      if (executionPath && !directory?.set) throw new ImportError(503, 'Working directory service unavailable.');
      const { seed, historyLength, finishImport } = makeSeed(
        target,
        source,
        snapshot,
        Boolean(ctx.get('sessionTitle')),
        driver,
        initialModelSelection,
        executionPath,
        directory,
        historyOnly,
      );
      const handle = await ctx.agents.create({
        sessionId: target,
        seed,
        importHistoryLength: historyLength,
        meta: { cwd: workspacePath ?? cwd, ...(preset === undefined ? {} : { agentPreset: preset }) },
        agentOptions,
        signal,
        async setup(agentCtx, agent) {
          installModelSelection(agentCtx);
          if (presets) await presets.mount(agentCtx, preset);
          if (executionPath && !historyOnly) {
            await directory.set(agent, executionPath, signal);
            signal.throwIfAborted();
            if (directory.get(agent.session) !== executionPath) {
              throw new ImportError(409, 'Working directory mismatch.');
            }
          }
          signal.throwIfAborted();
          return { commit: () => finishImport(agent.session) };
        },
      });
      try {
        // setup.commit appends live events after the factory flushes the seed.
        // Only the active session writer can confirm this suffix is durable.
        if (!(await ctx.sessions.flush(handle.agent.session))) {
          throw new Error('No session persistence listener confirmed the import.');
        }
        return { sessionId: target, existing: false };
      } catch (error) {
        try {
          await handle.dispose();
        } catch (cleanupError) {
          ctx.logger?.warn('Failed to close import after a write error', cleanupError);
        }
        index.removeSession(target);
        throw error;
      }
    }
  }

  ctx.inject(['connection'], (scope) => {
    const register = (path, method, action) => {
      scope.effect(() => scope.connection.fetch.register({
        path: API + path,
        methods: [method],
        requestBody: 'buffered',
        async fetch(request) {
          const headers = { 'cache-control': 'no-store' };
          try {
            if (request.headers.get('sec-fetch-site') === 'cross-site') {
              throw new ImportError(403, 'External sessions are available to the Harness client.');
            }
            return Response.json(await action(request), { headers });
          } catch (error) {
            if (!(error instanceof ImportError)) {
              const signal = request.signal;
              if (!signal.aborted) ctx.logger?.warn('External session import request failed', error);
            }
            const message = error instanceof Error ? error.message : 'The provider request failed.';
            const status = error instanceof ImportError ? error.status : 502;
            const code = error instanceof ImportError ? error.code : undefined;
            return Response.json({ error: message, code }, { status, headers });
          }
        },
      }), `external-session-import ${method} ${path}`);
    };

    function resolveSource(id, request) {
      const source = ctx.externalAgents.getSessionImporter(requiredString(id, 'source'));
      if (!source) throw new ImportError(404, 'The selected provider is unavailable.');
      return { source, signal: AbortSignal.any([source.signal, lifetime.signal, request.signal]) };
    }

    register('/sources', 'GET', () => ({ sources: ctx.externalAgents.listSessionImporters() }));
    register('/workspaces', 'GET', () => ({
      workspaces: ctx.get('workspaceRegistry')?.list().map(({ id, title, path }) => ({ id, title, path })) ?? [],
    }));
    const catalogs = new Map();
    let treeCache;
    function choicesFor(overrides = []) {
      if (!Array.isArray(overrides) || overrides.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
          pair.some(value => typeof value !== 'string'))) throw new ImportError(400, 'Invalid grouping choices.');
      return new Map(overrides);
    }
    function inheritedPick(pick, path) {
      return pick?.preserved.has(path) ? pick.preserved.get(path) : pick?.checked;
    }
    function discard(key) {
      catalogs.get(key)?.catalog.close();
      catalogs.delete(key);
      treeCache = undefined;
    }
    scope.effect(() => {
      const timer = setInterval(() => {
        for (const [key, entry] of catalogs) {
          if (Date.now() - entry.used > 120_000 || entry.source.signal.aborted) discard(key);
        }
      }, 30_000);
      timer.unref();
      return () => {
        clearInterval(timer);
        for (const key of catalogs.keys()) discard(key);
      };
    });
    register('/scan/close', 'POST', async request => {
      const { key } = await requestBody(request);
      discard(key);
      return {};
    });
    // One confirmation can span several providers. Ignore only workspaces
    // created by this confirmation when rechecking the original Git boundaries.
    register('/scan/batch', 'POST', async request => {
      const { keys } = await requestBody(request);
      if (!Array.isArray(keys) || !keys.length || keys.length > 64) throw new ImportError(400, 'Invalid batch');
      const entries = keys.map(key => catalogs.get(key));
      if (entries.some(e => !e || e.source.signal.aborted)) throw new ImportError(410, 'Scan expired');
      const created = new Map();
      for (const entry of entries) entry.created = created;
      return {};
    });
    for (const operation of ['select','selected','finishProject','finishBatch']) {
      register('/scan/' + operation, 'POST', async request => {
        const body = await requestBody(request);
        const entry = catalogs.get(body.key);
        if (!entry || entry.source.signal.aborted) throw new ImportError(410, 'Scan expired. Reopen the import dialog.');
        entry.used = Date.now();
        if (operation === 'selected') {
          const rows = entry.catalog.selected(body.after || 0, body.project);
          if (body.project == null) for (const row of rows) row.target = entry.plans.get(row.path)?.target;
          return { rows };
        }
        if (operation === 'select') {
          if (body.historyPath !== undefined) {
            const plan = entry.plans.get(body.historyPath);
            if ((!plan || plan.missing) && typeof body.historyPath === 'string' && isAbsolute(body.historyPath)) entry.catalog.allowHistory(body.historyPath, body.enabled === true);
          } else if (body.destination !== undefined) {
            const target = requiredString(body.destination, 'destination');
            const choices = choicesFor(body.overrides);
            // An override can be known from another provider before this one
            // discovers the directory. Save that choice just like a child click.
            const previous = entry.targetPicks.get(target);
            const preserved = new Map();
            for (const [path, destination] of choices) {
              if (destination === target) entry.catalog.select({ group:path, checked:body.checked });
              else preserved.set(path, inheritedPick(previous, path));
            }
            entry.targetPicks.set(target, { checked:body.checked === true, preserved });
            for (const [path, plan] of entry.plans) {
              if (!choices.has(path) && plan.target === target) entry.catalog.select({ group:path, checked:body.checked });
            }
          } else {
            if (body.group == null && body.session == null && body.project == null) entry.targetPicks.clear();
            entry.catalog.select(body);
          }
        }
        if (operation === 'finishProject') entry.catalog.finishProject(body.project);
        if (operation === 'finishBatch') {
          delete entry.created;
          entry.catalog.finishBatch();
        }
        return {};
      });
    }
    register('/scan/view', 'POST', async request => {
      const { keys, pane, showInvalid, hideImported, cursor, overrides = [], collapsed = [] } = await requestBody(request);
      if (!Array.isArray(keys) || keys.length > 64 || !['projects','sessions','summary'].includes(pane) ||
          (cursor != null && (typeof cursor.path !== 'string' || (cursor.id !== undefined &&
            (pane !== 'sessions' || typeof cursor.id !== 'string' || typeof cursor.source !== 'string' ||
              typeof cursor.project !== 'string' || !Number.isFinite(cursor.time)))))) {
        throw new ImportError(400, 'Invalid view cursor');
      }
      const entries = [...new Set(keys)].map(key => catalogs.get(key));
      if (entries.some(e => !e || e.source.signal.aborted)) throw new ImportError(410, 'Scan expired');
      const signature = JSON.stringify([keys, entries.map(e => e.catalog.status().revision), overrides, !!showInvalid]);
      if (treeCache?.signature !== signature) {
        treeCache = { signature, tree:projectTree(entries, choicesFor(overrides), showInvalid) };
      }
      const { tree } = treeCache;
      if (pane === 'sessions') return cursorWindow(entries, {pane, cursor, tree, hideImported:hideImported === true});
      if (pane === 'summary') return { ...tree.summary, destinations:tree.summary.chosen };
      if (!Array.isArray(collapsed) || collapsed.some(path => typeof path !== 'string')) {
        throw new ImportError(400, 'Invalid collapsed projects.');
      }
      const layout = JSON.stringify(collapsed);
      if (treeCache.layout !== layout) {
        treeCache.layout = layout;
        treeCache.page = tree.window(new Set(collapsed));
      }
      return treeCache.page(cursor);
    });
    register('/scan', 'GET', async request => {
      const params = new URL(request.url).searchParams;
      const { source } = resolveSource(params.get('source'), request);
      const key = requiredString(params.get('key'), 'scan key');
      if (!/^[a-zA-Z0-9-]{16,64}$/.test(key)) throw new ImportError(400, 'Invalid scan key');
      let entry = catalogs.get(key);
      if (entry && entry.source !== source) throw new ImportError(409, 'Provider changed');
      const workspaceId = params.get('workspaceId');
      if (entry && entry.workspaceId !== workspaceId) throw new ImportError(409, 'Workspace changed');
      if (!entry) {
        if (params.get('resume') === '1') throw new ImportError(410, 'Scan expired. Reopen the import dialog.');
        if (catalogs.size >= 64) throw new ImportError(429, 'Too many open scans');
        const registered = new Set(ctx.get('workspaceRegistry')?.list().map(w => w.path));
        const boundaries = [...registered];
        const workspace = workspaceId === null ? null : ctx.get('workspaceRegistry')?.get(workspaceId);
        if (workspaceId !== null && !workspace) throw new ImportError(404, 'The destination workspace is unavailable.');
        const plans = new Map();
        const targetPicks = new Map();
        const catalog = createCatalog(source, async p => {
          const path = await localDirectory(p.path);
          if (!path && typeof p.path === 'string' && isAbsolute(p.path)) plans.set(p.path, { missing:true, target:p.path, candidates:[] });
          if (path && !plans.has(path)) plans.set(path, await groupingFor(path, boundaries, source.signal));
          if (workspace && plans.get(path)?.target !== workspace.path) return null;
          const pick = targetPicks.get(plans.get(path)?.target);
          return { ...p, path: path || p.path || p.id, invalid: !path, existing: registered.has(path),
            initialPick: inheritedPick(pick, path) };
        }, raw => {
          const row = normalizeSummary(raw);
          const ids = [row.externalSessionId, row.id];
          const importedId = index.findSessionId(source.providerId, ids, true);
          if (importedId) return { ...row, importedId };
          // Native DSH bindings without an import record stay out of the importer.
          return index.findSessionId(source.providerId, ids) ? null : row;
        }, lifetime.signal);
        entry = { catalog, source, workspaceId, plans, targetPicks };
        catalogs.set(key, entry);
        void catalog.start(signal => index.sync(signal));
      }
      entry.used = Date.now();
      const offset = name => {
        const n = Number(params.get(name) || 0);
        if (!Number.isSafeInteger(n) || n < 0) throw new ImportError(400, 'Invalid page offset');
        return n;
      };
      if (params.get('status') === '1') {
        const status = entry.catalog.status();
        // A destination selection can precede the first project in this scan.
        if (!status.done && !status.bulk) status.bulk = [...entry.targetPicks.values()].some(pick => pick.checked || [...pick.preserved.values()].includes(true));
        return params.get('revision') === status.revision ? {done: status.done, unchanged:true} : status;
      }
      return entry.catalog.read({
        offset: offset('offset'), sessionOffset: offset('sessionOffset'),
        revision: params.get('revision'), projectId: params.get('projectId'), showInvalid: params.get('invalid') === '1',
      });
    });
    register('/projects', 'GET', async (request) => {
      const params = new URL(request.url).searchParams;
      const { source, signal } = resolveSource(params.get('source'), request);
      const projects = await source.importer.listProjects({ signal });
      const registeredPaths = new Set(ctx.get('workspaceRegistry')?.list().map(({ path }) => path));
      const items = await Promise.all(projects.map(async (project) => {
        const canonical = await localDirectory(project.path);
        return {
          id: requiredString(project.id, 'project ID'),
          title: requiredString(project.title, 'project title'),
          ...(typeof project.path === 'string' ? { path: project.path } : {}),
          invalid: !canonical,
          existing: canonical !== null && registeredPaths.has(canonical),
        };
      }));
      signal.throwIfAborted();
      return { projects: items };
    });
    register('/sessions', 'GET', async (request) => {
      const params = new URL(request.url).searchParams;
      const { source, signal } = resolveSource(params.get('source'), request);
      const projectId = requiredString(params.get('projectId'), 'project ID');
      const [result] = await Promise.all([
        source.importer.listSessions({
          projectId, cursor: params.get('cursor') ?? undefined, signal,
        }),
        index.sync(signal),
      ]);
      signal.throwIfAborted();
      const sessions = result.sessions
        .map(normalizeSummary)
        .filter((item) => !index.findSessionId(source.providerId, [item.externalSessionId, item.id]));
      return {
        sessions,
        cursor: typeof result.cursor === 'string' ? result.cursor : null,
      };
    });
    async function requestBody(request) {
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        throw new ImportError(415, 'Import expects a JSON request.');
      }
      return request.json().catch(() => null);
    }

    register('/import', 'POST', async (request) => {
      const body = await requestBody(request);
      const { source, signal } = resolveSource(body?.source, request);
      const sessionId = requiredString(body.sessionId, 'session ID');
      if (body.projectId !== undefined) {
        const entry = catalogs.get(body.key);
        const project = entry?.source === source && entry.catalog.project(requiredString(body.projectId, 'project ID'));
        if (!project || !entry.catalog.isSelected(project.id, sessionId)) throw new ImportError(400, 'Select a session to import.');
        const path = project.path;
        const actual = await localDirectory(path);
        const registry = ctx.get('workspaceRegistry');
        if (!registry) throw new ImportError(503, 'The Harness workspace registry is unavailable.');
        const plan = entry.plans.get(path);
        const target = body.target ?? plan?.target;
        const changed = () => new ImportError(409, 'Project changed. Reopen the import dialog.', 'project-changed');
        if (!plan || !target || await localDirectory(target) !== target) throw changed();
        if (plan.missing ? actual || !body.manual || !body.workspaceId : actual !== path) throw changed();
        const workspace = await registry.resolveByPath(target);
        if (body.workspaceId && workspace?.id !== body.workspaceId) throw changed();
        if (target !== path && !plan.missing) {
          const boundaries = registry.list().filter(w => entry.created?.get(w.path) !== w.id);
          const fresh = await groupingFor(path, boundaries.map(w => w.path), signal);
          if (fresh.root !== plan.root || fresh.main !== plan.main) throw changed();
          if (!body.manual && (target !== plan.target || fresh.target !== target)) throw changed();
          if (body.manual && !workspace && !fresh.candidates.includes(target)) throw changed();
        }
        if (entry.workspaceId !== null && workspace?.id !== entry.workspaceId) throw changed();
        if (workspace) {
          const result = await importSession(source, sessionId, workspace, signal, undefined, { path, missing:plan.missing });
          return { ...result, workspaceId: workspace.id, reusedWorkspace: true };
        }
        return importSession(source, sessionId, undefined, signal, {
          path: target, title: target === path ? project.title : basename(target), created:entry.created,
        }, { path });
      }
      const workspace = body.workspaceId === undefined ? undefined
        : ctx.get('workspaceRegistry')?.get(requiredString(body.workspaceId, 'workspace ID'));
      if (body.workspaceId !== undefined && !workspace) {
        throw new ImportError(404, 'The destination workspace is unavailable.');
      }
      return importSession(source, sessionId, workspace, signal);
    });
  });
}
