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

import { collectActiveBackgroundTasks, collectSessionSurfaceItems, historyTurns, sliceTurns } from './history.mjs';
export { collectActiveBackgroundTasks, collectSessionSurfaceItems };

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
  if (typeof text !== 'string' || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const head = length => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '');
  if (maxChars < 80) return head(maxChars);
  const marker = count => `\n...[truncated ${count} chars]...\n`;
  const budget = maxChars - marker(text.length).length;
  const headLen = Math.ceil(budget * 0.65);
  const prefix = head(headLen);
  const suffix = text.slice(text.length - (budget - headLen)).replace(/^[\uDC00-\uDFFF]/, '');
  return prefix + marker(text.length - prefix.length - suffix.length) + suffix;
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

function summarizeTurn(turn) {
  const calls = new Map();
  const items = [];
  for (const item of turn.items) {
    if (item.role === 'call') {
      const call = { role: 'call', name: item.name, callId: item.callId,
        argsSummary: summarizeToolArgs(item.arguments), hasResult: false, isError: false, output: '' };
      items.push(call);
      if (item.callId) calls.set(item.callId, call);
    } else if (item.role === 'tool') {
      const call = calls.get(item.callId);
      if (call) {
        call.hasResult = true;
        call.isError ||= item.isError;
      }
      if (call && items.at(-1) === call) call.output = item.text;
      else items.push({ role: 'result', name: call?.name ?? 'tool', isError: item.isError, output: item.text });
    } else items.push(item);
  }
  return { ...turn, items };
}

export function groupItemsIntoTurns(items) {
  return historyTurns(items).map(summarizeTurn);
}

const RELAY_HISTORY_SOURCES = new Set(['agent-message', 'team-message', 'subagent-settled']);
const NOTICE_HISTORY_SOURCES = new Set([
  'schedule',
  'webhook',
  'goal',
  'action-cards',
  'user-question-reply',
  'external-background-task',
]);

function formatUserRoleLabel(item) {
  const kind = item.sourceKind;
  if (!kind || kind === 'user') return 'User';
  if (kind === 'compact-checkpoint') return '[Compacted Summary]';
  if (kind === 'session-reference' || item.sourceForm === 'recall') return '[Recalled Session]';
  if (item.sourceForm === 'relay' || RELAY_HISTORY_SOURCES.has(kind)) return `[Relay (${kind})]`;
  if (item.sourceForm === 'notice' || NOTICE_HISTORY_SOURCES.has(kind)) return `[Notice (${kind})]`;
  return `[Context (${kind})]`;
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
  return turn.items.map(item => {
    if (item.role === 'user' || item.role === 'assistant') {
      const roleLabel = item.role === 'user' ? formatUserRoleLabel(item) : 'Assistant';
      return `${roleLabel}: ${truncateHeadTail(item.text, maxMessageChars)}`;
    }
    const status = item.hasResult === false ? 'unknown' : item.isError ? 'error' : 'ok';
    const label = item.role === 'call' ? 'Activity' : 'Result';
    const header = `${label}: [${item.name} (${status})]${item.argsSummary ? ` ${item.argsSummary}` : ''}`;
    const output = item.output.trim();
    if (!output || output === 'Completed') return header;
    return `${header} -> ${truncateHeadTail(output, maxToolOutputChars)}`;
  }).join('\n');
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

  const allTurns = historyTurns(collectSessionSurfaceItems(session));
  const turns = sliceTurns(allTurns, typeof afterSeq === 'number' ? afterSeq + 1 : undefined, options.throughSeq)
    .map(summarizeTurn);
  if (turns.length === 0) {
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

  const hint = turn => options.historyToolAvailable
    ? `[Truncated; use ${options.historyToolName || HISTORY_TOOL_NAME} fromSeq=${turn.firstSeq} toSeq=${turn.lastSeq}]\n`
    : '';
  const render = (turn, limit) => {
    const clipped = turn.items.some(item => item.text?.length > limit || item.output?.length > maxToolOutputChars);
    return (clipped ? hint(turn) : '') + formatTurn(turn, { maxMessageChars: limit, maxToolOutputChars });
  };
  const formattedTurns = turns.map(turn => {
    if (options.maxMessageChars !== undefined || !turn.items.some(item => item.text?.length > maxMessageChars)) {
      return render(turn, maxMessageChars);
    }
    const clipped = render(turn, maxMessageChars);
    if (turn.items.reduce((sum, item) => sum + (item.text?.length ?? 0), 0) > clipped.length) return clipped;
    const complete = render(turn, Infinity);
    return complete.length <= clipped.length ? complete : clipped;
  });
  let remainingChars = historyBudget - 2 * (turns.length - 1) - formattedTurns.reduce((total, text) => total + text.length, 0);
  if (options.maxMessageChars === undefined) {
    for (let index = turns.length - 1; index >= 0 && remainingChars >= 0; index--) {
      const turn = turns[index];
      if (!turn.items.some(item => item.text?.length > maxMessageChars) || turn.items.some(item => item.text?.length > charBudget)) continue;
      const expanded = render(turn, Infinity);
      const extra = expanded.length - formattedTurns[index].length;
      if (extra > remainingChars) continue;
      formattedTurns[index] = expanded;
      remainingChars -= extra;
    }
  }
  if (remainingChars >= 0) {
    const out = ['<conversation-handoff>', header, formattedTurns.join('\n\n')];
    if (bgTasksBlock) out.push(bgTasksBlock);
    out.push('</conversation-handoff>');
    return {
      text: out.join('\n'),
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
  const selectionBudget = historyBudget - omissionReserve;
  const trimTurn = (index, limit) => {
    const prefix = hint(turns[index]);
    const text = formattedTurns[index];
    const body = text.startsWith(prefix) ? text.slice(prefix.length) : text;
    return prefix + truncateHeadTail(body, limit - prefix.length);
  };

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
      if (remaining >= Math.max(160, hint(turns[idx]).length + 80)) {
        formattedTurns[idx] = trimTurn(idx, remaining);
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
    if (formattedTurns[firstIdx].length > maxAnchorChars && maxAnchorChars >= Math.max(200, hint(turns[firstIdx]).length + 80)) {
      const saved = formattedTurns[firstIdx];
      formattedTurns[firstIdx] = trimTurn(firstIdx, maxAnchorChars);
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
  lines.push(bgTasksBlock ? truncateHeadTail(body, historyBudget) : body);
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
