import { collectActiveBackgroundTasks } from './history.mjs';
/**
 * Budgeted, turn-aware portable conversation handoff builder for external CLI
 * agents and cross-provider switches.
 *
 * Design:
 *   1. Group prior surface history into complete turns (user -> assistant + tool
 *      activities) while skipping `runtime-context` and `reasoning` traces.
 *   2. Compute a character/token budget from the target model's context window
 *      minus the current user prompt & system overhead, never truncating the
 *      current user message.
 *   3. When the full history fits, preserve it intact. When it exceeds budget,
 *      anchor the first user turn (original intent) and the most recent complete
 *      turns, then fill remaining budget from newest to oldest.
 *   4. Summarize tool calls & tool results into compact, bounded activity lines
 *      (preserving edited file paths, commands, error status, and bounded output).
 *   5. Emit explicit omission markers (turn & seq ranges) and, when the caller
 *      indicates the `dsh_session_history` host tool is available, attach a
 *      pointer so the agent can pull omitted turns on demand.
 */

export const DEFAULT_HANDOFF_TOKEN_CAP = 16000;
export const MIN_HANDOFF_TOKEN_CAP = 1024;
export const MAX_HANDOFF_TOKEN_CAP = 64000;
export const DEFAULT_CONTEXT_WINDOW_SHARE = 0.15;
export const DEFAULT_CHARS_PER_TOKEN = 3.5;
export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 2000;
export const DEFAULT_MAX_MESSAGE_CHARS = 8000;
export const DEFAULT_PINNED_RECENT_TURNS = 2;
export const HISTORY_TOOL_NAME = 'dsh_session_history';

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Conservative character-to-token estimate (handles mixed ASCII + CJK text).
 * @param {string} text
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjkCount = 0;
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
    }
  }
  const nonCjk = text.length - cjkCount;
  return Math.ceil(nonCjk / 4 + cjkCount * 0.75);
}

/**
 * Truncate an oversized string keeping both head and tail so neither the opening
 * context nor the final conclusion/error is silently chopped off.
 * @param {string} text
 * @param {number} maxChars
 */
export function truncateHeadTail(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars < 80) return text.slice(0, maxChars);
  const approxMarkerLen = `\n...[truncated ${text.length} chars]...\n`.length;
  if (maxChars <= approxMarkerLen + 16) return text.slice(0, maxChars);
  const initialBudget = maxChars - approxMarkerLen;
  let omittedCount = text.length - initialBudget;
  let marker = `\n...[truncated ${omittedCount} chars]...\n`;
  const budget = Math.max(0, maxChars - marker.length);
  omittedCount = text.length - budget;
  marker = `\n...[truncated ${omittedCount} chars]...\n`;
  if (marker.length >= maxChars) return text.slice(0, maxChars);
  const finalBudget = maxChars - marker.length;
  const headLen = Math.ceil(finalBudget * 0.65);
  const tailLen = Math.max(0, finalBudget - headLen);
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(-tailLen) : ''}`;
}

/**
 * Compute the effective character budget for `<conversation-handoff>`.
 * Guarantees `reservedChars` (current prompt + system prompt) is respected and
 * never produces a negative budget.
 *
 * @param {{
 *   maxChars?: number;
 *   maxTokens?: number;
 *   contextWindow?: number;
 *   reservedChars?: number;
 * }} [options]
 */
export function computeHandoffCharBudget(options = {}) {
  if (Number.isFinite(options.maxChars)) {
    return Math.max(0, Math.floor(options.maxChars));
  }
  const rawCap =
    typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)
      ? options.maxTokens
      : DEFAULT_HANDOFF_TOKEN_CAP;
  const tokenCap = clamp(Math.floor(rawCap), MIN_HANDOFF_TOKEN_CAP, MAX_HANDOFF_TOKEN_CAP);
  const contextWindow =
    typeof options.contextWindow === 'number' && Number.isFinite(options.contextWindow) && options.contextWindow > 0
      ? options.contextWindow
      : 200000;
  const reservedTokens =
    typeof options.reservedText === 'string' && options.reservedText.length > 0
      ? estimateTokens(options.reservedText)
      : Math.ceil(Math.max(0, options.reservedChars || 0) / 3);
  const availableWindowTokens = Math.max(0, contextWindow - reservedTokens - 2048);
  const windowShareTokens = Math.floor(availableWindowTokens * DEFAULT_CONTEXT_WINDOW_SHARE);
  const effectiveTokens = Math.max(0, Math.min(tokenCap, windowShareTokens));
  return Math.floor(effectiveTokens * DEFAULT_CHARS_PER_TOKEN);
}

function extractMessageText(msg) {
  if (!msg || !Array.isArray(msg.content)) return '';
  return msg.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n');
}

function extractToolCalls(msg) {
  if (!msg || !Array.isArray(msg.content)) return [];
  const calls = [];
  for (const block of msg.content) {
    if (block?.type === 'tool-call' && typeof block.name === 'string') {
      calls.push({
        id: typeof block.id === 'string' ? block.id : '',
        name: block.name,
        arguments: typeof block.arguments === 'string' ? block.arguments : '',
      });
    }
  }
  return calls;
}

function summarizeToolArgs(argsJson) {
  if (typeof argsJson !== 'string' || !argsJson.trim()) return '';
  try {
    const parsed = JSON.parse(argsJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return truncateHeadTail(argsJson.trim(), 160);
    }
    const priorityKeys = [
      'command',
      'cmd',
      'path',
      'file_path',
      'filePath',
      'pattern',
      'query',
      'url',
      'text',
      'input',
    ];
    const parts = [];
    for (const key of priorityKeys) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        const val = parsed[key].trim().replace(/\s+/g, ' ');
        parts.push(`${key}=${truncateHeadTail(val, 140)}`);
      }
      if (parts.length >= 2) break;
    }
    if (parts.length > 0) return parts.join(', ');
    const keys = Object.keys(parsed);
    if (keys.length === 0) return '';
    const compact = JSON.stringify(parsed);
    return truncateHeadTail(compact, 160);
  } catch {
    return truncateHeadTail(argsJson.trim().replace(/\s+/g, ' '), 160);
  }
}

function extractToolResultText(msg) {
  if (!msg) return '';
  const parts = [];
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
  }
  return parts.join('\n');
}

/**
 * Extract ordered `(msg, seq)` pairs from a DSH session, honoring `afterSeq`.
 * Works with both full `Session` instances and lightweight test doubles.
 * @param {any} session
 * @param {number | undefined} afterSeq
 */
export function collectSessionSurfaceItems(session, afterSeq) {
  const items = [];
  const surfaceSeqs = session?.surface?.nodes ?? [];
  const derived = session?.deriveMessages?.() ?? [];

  if (Array.isArray(derived) && derived.length > 0) {
    const hasAlignedSeqs = Array.isArray(surfaceSeqs) && surfaceSeqs.length === derived.length;
    if (typeof afterSeq !== 'number' || hasAlignedSeqs) {
      for (let idx = 0; idx < derived.length; idx += 1) {
        const seq = hasAlignedSeqs && typeof surfaceSeqs[idx] === 'number' ? surfaceSeqs[idx] : idx;
        if (typeof afterSeq === 'number' && seq <= afterSeq) continue;
        items.push({ seq, message: derived[idx] });
      }
      return items;
    }
  }

  const events = session?.snapshotEvents?.() ?? [];
  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (typeof afterSeq === 'number' && seq <= afterSeq) continue;
    if (event?.type === 'user/message') {
      items.push({ seq, message: event.data });
    } else if (event?.type === 'assistant/message') {
      items.push({ seq, message: event.data?.message });
    } else if (event?.type === 'tool/result') {
      items.push({ seq, message: event.data?.message });
    }
  }
  return items;
}

const SKIPPED_HISTORY_SOURCES = new Set([
  'runtime-context',
  'agent-instructions',
  'skill-catalog',
  'time-context',
  'tmux-context',
  'plan-mode',
]);

/**
 * Group surface items into logical conversation turns (`user -> assistant/tools`).
 * @param {Array<{ seq: number; message: any }>} items
 */
export function groupItemsIntoTurns(items) {
  /** @type {Array<{ turnIndex: number; firstSeq: number; lastSeq: number; userTexts: string[]; assistantTexts: string[]; activities: Array<{ callId: string; name: string; argsSummary: string; isError: boolean; output: string }> }>} */
  const turns = [];
  /** @type {Map<string, { callId: string; name: string; argsSummary: string; isError: boolean; output: string }>} */
  const callsById = new Map();

  let current = null;
  const ensureTurn = (seq) => {
    if (!current) {
      current = {
        turnIndex: turns.length + 1,
        firstSeq: seq,
        lastSeq: seq,
        userTexts: [],
        assistantTexts: [],
        activities: [],
      };
      turns.push(current);
    } else {
      current.lastSeq = Math.max(current.lastSeq, seq);
    }
    return current;
  };

  for (const { seq, message } of items) {
    if (!message || typeof message !== 'object') continue;
    if (SKIPPED_HISTORY_SOURCES.has(message.source?.kind)) continue;

    if (message.role === 'user') {
      const text = extractMessageText(message);
      if (!text) continue;
      if (current && (current.assistantTexts.length > 0 || current.activities.length > 0)) {
        current = null;
      }
      const turn = ensureTurn(seq);
      turn.userTexts.push(text);
      continue;
    }

    if (message.role === 'assistant') {
      const text = extractMessageText(message);
      const toolCalls = extractToolCalls(message);
      if (!text && toolCalls.length === 0) continue;
      const turn = ensureTurn(seq);
      if (text) turn.assistantTexts.push(text);
      for (const tc of toolCalls) {
        const entry = {
          callId: tc.id,
          name: tc.name,
          argsSummary: summarizeToolArgs(tc.arguments),
          isError: false,
          output: '',
        };
        turn.activities.push(entry);
        if (tc.id) callsById.set(tc.id, entry);
      }
      continue;
    }

    if (message.role === 'tool') {
      const output = extractToolResultText(message);
      const isError = Boolean(message.isError);
      const callId = typeof message.callId === 'string' ? message.callId : '';
      const matched = callId ? callsById.get(callId) : undefined;
      if (matched) {
        matched.isError = matched.isError || isError;
        if (output) {
          matched.output = matched.output ? `${matched.output}\n${output}` : output;
        }
        if (current) current.lastSeq = Math.max(current.lastSeq, seq);
      } else if (output) {
        const turn = ensureTurn(seq);
        turn.activities.push({
          callId,
          name: 'tool',
          argsSummary: '',
          isError,
          output,
        });
      }
    }
  }

  return turns.filter(
    (turn) =>
      turn.userTexts.length > 0 ||
      turn.assistantTexts.length > 0 ||
      turn.activities.length > 0,
  );
}

function formatActiveBackgroundTasksBlock(tasks, limit) {
  if (!Array.isArray(tasks) || tasks.length === 0 || limit < 100) return '';
  const lines = ['<active-background-tasks>'];
  let used = 100; // tags and omission count
  for (const task of tasks) {
    const waitLabel = task.awaited ? 'awaited' : 'detached';
    const desc = task.description ? ` — ${truncateHeadTail(task.description, 160)}` : '';
    const detail = task.detail ? ` (${truncateHeadTail(task.detail, 120)})` : '';
    const line = `- [${task.engine}/${task.kind}] ${task.taskId} (${task.status}, ${waitLabel})${desc}${detail}`;
    used += line.length + 1;
    if (used > limit) {
      lines.push(`[${tasks.length - lines.length + 1} active tasks omitted]`);
      break;
    }
    lines.push(line);
  }
  lines.push('</active-background-tasks>');
  return lines.join('\n');
}

function formatTurn(turn, { maxMessageChars, maxToolOutputChars }) {
  const sections = [];
  if (turn.userTexts.length > 0) {
    const userJoined = turn.userTexts.join('\n\n');
    sections.push(`User: ${truncateHeadTail(userJoined, maxMessageChars)}`);
  }
  if (turn.activities.length > 0) {
    const activityLines = turn.activities.map((act) => {
      const status = act.isError ? 'error' : 'ok';
      const header = act.argsSummary
        ? `- [${act.name} (${status})] ${act.argsSummary}`
        : `- [${act.name} (${status})]`;
      const rawOutput = act.output.trim();
      if (!rawOutput || rawOutput === 'Completed') return header;
      const bounded = truncateHeadTail(rawOutput, maxToolOutputChars);
      const indented = bounded.includes('\n')
        ? `\n  ${bounded.replace(/\n/g, '\n  ')}`
        : ` -> ${bounded}`;
      return `${header}${indented}`;
    });
    sections.push(`Activities:\n${activityLines.join('\n')}`);
  }
  if (turn.assistantTexts.length > 0) {
    const assistantJoined = turn.assistantTexts.join('\n\n');
    sections.push(`Assistant: ${truncateHeadTail(assistantJoined, maxMessageChars)}`);
  }
  return sections.join('\n');
}

/**
 * Format a bounded, turn-aware `<conversation-handoff>` block with metadata about
 * any omitted turns.
 *
 * @param {any} session
 * @param {{
 *   maxChars?: number;
 *   maxTokens?: number;
 *   contextWindow?: number;
 *   reservedChars?: number;
 *   afterSeq?: number;
 *   header?: string;
 *   maxToolOutputChars?: number;
 *   maxMessageChars?: number;
 *   pinnedRecentTurns?: number;
 *   historyToolAvailable?: boolean;
 *   historyToolName?: string;
 * }} [options]
 * @returns {{
 *   text: string;
 *   totalTurns: number;
 *   includedTurns: number;
 *   omittedRanges: Array<{ fromTurn: number; toTurn: number; fromSeq: number; toSeq: number }>;
 *   charBudget: number;
 * }}
 */
export function buildBudgetedHandoff(session, options = {}) {
  const afterSeq = options.afterSeq;
  const header =
    options.header ??
    'Prior conversation summary from this DSH session (previous provider/model):';
  const maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
  const maxMessageChars = options.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  const pinnedRecentTurns = Math.max(1, options.pinnedRecentTurns ?? DEFAULT_PINNED_RECENT_TURNS);
  const charBudget = computeHandoffCharBudget(options);

  const activeBgTasks = collectActiveBackgroundTasks(session, {
    ...(options.bootId !== undefined ? { bootId: options.bootId } : {}),
    ...(options.throughSeq !== undefined ? { throughSeq: options.throughSeq } : {}),
  });
  const frameSize = ['<conversation-handoff>', header, '', '', '</conversation-handoff>'].join('\n').length;
  const bgTasksBlock = formatActiveBackgroundTasksBlock(activeBgTasks,
    Math.min(Math.floor(charBudget / 3), charBudget - frameSize));
  const historyBudget = bgTasksBlock
    ? Math.max(0, charBudget - bgTasksBlock.length - frameSize)
    : charBudget;

  // Group the full session first so `turnIndex` always matches the global 1-based
  // turn numbering used by `dsh_session_history`, then filter by `afterSeq`.
  const allItems = collectSessionSurfaceItems(session, undefined);
  const allTurns = groupItemsIntoTurns(allItems);
  const turns =
    typeof afterSeq === 'number'
      ? allTurns.filter((turn) => turn.lastSeq > afterSeq)
      : allTurns;
  if (turns.length === 0 || charBudget <= 0) {
    return {
      text: bgTasksBlock
        ? ['<conversation-handoff>', header, bgTasksBlock, '</conversation-handoff>'].join('\n')
        : '',
      totalTurns: 0,
      includedTurns: 0,
      omittedRanges: [],
      charBudget,
    };
  }

  const formattedTurns = turns.map((turn) =>
    formatTurn(turn, { maxMessageChars, maxToolOutputChars }),
  );
  const fullJoined = formattedTurns.join('\n\n');
  if (fullJoined.length <= historyBudget) {
    return {
      text: ['<conversation-handoff>', header, fullJoined, ...(bgTasksBlock ? [bgTasksBlock] : []), '</conversation-handoff>'].join('\n'),
      totalTurns: turns.length,
      includedTurns: turns.length,
      omittedRanges: [],
      charBudget,
    };
  }

  // Budget exceeded: prioritize first turn (original user intent) + most recent
  // turns, then fill remaining budget from newest to oldest.
  const selected = new Set();
  let usedChars = 0;
  const sepCost = 2;
  // Reserve a small allowance for omission notice lines.
  const omissionReserve = Math.min(320, Math.floor(charBudget * 0.25));
  const selectionBudget = Math.max(80, historyBudget - omissionReserve);

  const trySelect = (idx, forceTruncate = false) => {
    if (selected.has(idx) || idx < 0 || idx >= turns.length) return false;
    const cost = formattedTurns[idx].length + (selected.size > 0 ? sepCost : 0);
    if (usedChars + cost <= selectionBudget) {
      selected.add(idx);
      usedChars += cost;
      return true;
    }
    if (forceTruncate) {
      const remaining = selectionBudget - usedChars - (selected.size > 0 ? sepCost : 0);
      if (remaining >= 160) {
        formattedTurns[idx] = truncateHeadTail(formattedTurns[idx], remaining);
        selected.add(idx);
        usedChars += formattedTurns[idx].length + (selected.size > 1 ? sepCost : 0);
        return true;
      }
    }
    return false;
  };

  // 1. Always anchor the latest turn first (fit or head/tail trim if a single turn exceeds budget).
  trySelect(turns.length - 1, true);

  // 2. Anchor the first turn (initial user goal) if distinct from the latest turn.
  if (turns.length > 1) {
    const firstIdx = 0;
    const maxAnchorChars = Math.min(formattedTurns[firstIdx].length, Math.floor(selectionBudget * 0.3));
    if (formattedTurns[firstIdx].length > maxAnchorChars && maxAnchorChars >= 200) {
      const saved = formattedTurns[firstIdx];
      formattedTurns[firstIdx] = truncateHeadTail(saved, maxAnchorChars);
      if (!trySelect(firstIdx, false)) {
        formattedTurns[firstIdx] = saved;
      }
    } else {
      trySelect(firstIdx, false);
    }
  }

  // 3. Pin remaining recent turns (newest -> older), then fill middle turns newest -> older.
  const recentStart = Math.max(0, turns.length - pinnedRecentTurns);
  for (let idx = turns.length - 2; idx >= recentStart; idx -= 1) {
    trySelect(idx, false);
  }
  for (let idx = recentStart - 1; idx >= 1; idx -= 1) {
    trySelect(idx, false);
  }

  // Build ordered body with explicit omission markers between non-contiguous turns.
  const omittedRanges = [];
  const bodyBlocks = [];
  let omitStartIdx = -1;

  const flushOmission = (endIdx) => {
    if (omitStartIdx < 0) return;
    const first = turns[omitStartIdx];
    const last = turns[endIdx];
    omittedRanges.push({
      fromTurn: first.turnIndex,
      toTurn: last.turnIndex,
      fromSeq: first.firstSeq,
      toSeq: last.lastSeq,
    });
    const label =
      first.turnIndex === last.turnIndex
        ? `turn ${first.turnIndex}`
        : `turns ${first.turnIndex}-${last.turnIndex}`;
    bodyBlocks.push(
      `[Omitted ${label} (seq ${first.firstSeq}..${last.lastSeq}) to fit handoff budget]`,
    );
    omitStartIdx = -1;
  };

  for (let idx = 0; idx < turns.length; idx += 1) {
    if (selected.has(idx)) {
      flushOmission(idx - 1);
      bodyBlocks.push(formattedTurns[idx]);
    } else if (omitStartIdx < 0) {
      omitStartIdx = idx;
    }
  }
  flushOmission(turns.length - 1);

  const lines = ['<conversation-handoff>', header];
  if (omittedRanges.length > 0 && options.historyToolAvailable) {
    const toolName = options.historyToolName || HISTORY_TOOL_NAME;
    lines.push(
      `Note: Some earlier turns were omitted to stay within context budget. You can call \`${toolName}\` with \`fromSeq\`/\`toSeq\` or \`fromTurn\`/\`toTurn\` to inspect full original messages and tool outputs on demand.`,
    );
  }
  // Omission ranges and the optional tool hint have variable length.
  const body = bodyBlocks.join('\n\n');
  if (bgTasksBlock && lines.length > 2 && body.length + lines[2].length + 1 > historyBudget) lines.pop();
  lines.push(bgTasksBlock ? truncateHeadTail(body, historyBudget).slice(0, historyBudget) : body);
  if (bgTasksBlock) lines.push(bgTasksBlock);
  lines.push('</conversation-handoff>');

  return {
    text: lines.join('\n'),
    totalTurns: turns.length,
    includedTurns: selected.size,
    omittedRanges,
    charBudget,
  };
}
