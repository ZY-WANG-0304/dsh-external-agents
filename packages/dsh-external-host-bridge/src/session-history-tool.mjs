/**
 * Built-in read-only `dsh_session_history` MCP tool for `dsh_host`.
 * Allows external coding agents to inspect full original messages and tool
 * outputs from earlier turns of the CURRENT DSH session on demand when
 * `<conversation-handoff>` omitted turns to stay within context budget.
 */

import { collectSessionSurfaceItems, historyTurns, sliceTurns } from 'dsh-hybrid-agent-loop/history';

export const SESSION_HISTORY_TOOL_NAME = 'dsh_session_history';
const DEFAULT_MAX_CHARS = 16000;
const HARD_MAX_CHARS = 64000;

export const SESSION_HISTORY_TOOL_DESCRIPTOR = Object.freeze({
  name: SESSION_HISTORY_TOOL_NAME,
  description:
    'Read full original conversation messages and tool outputs from earlier turns of the current DSH session. Use when <conversation-handoff> omitted turns due to budget limits.',
  inputSchema: {
    type: 'object',
    properties: {
      fromTurn: {
        type: 'integer',
        minimum: 1,
        description: '1-based start turn index (inclusive).',
      },
      toTurn: {
        type: 'integer',
        minimum: 1,
        description: '1-based end turn index (inclusive).',
      },
      fromSeq: {
        type: 'integer',
        minimum: 0,
        description: 'Start session event seq (inclusive).',
      },
      toSeq: {
        type: 'integer',
        minimum: 0,
        description: 'End session event seq (inclusive).',
      },
      includeToolResults: {
        type: 'boolean',
        description: 'Include tool call arguments and tool results (default: true).',
      },
      maxChars: {
        type: 'integer',
        minimum: 500,
        maximum: HARD_MAX_CHARS,
        description: 'Maximum characters to return (default: 16000, max: 64000).',
      },
    },
    additionalProperties: false,
  },
});

/**
 * Execute `dsh_session_history` against a live DSH `Session` object.
 * @param {any} session
 * @param {Record<string, any>} [args]
 */
export function executeSessionHistoryTool(session, args = {}) {
  if (!session) {
    return {
      content: [{ type: 'text', text: 'Current DSH session is unavailable.' }],
      isError: true,
    };
  }
  const includeToolResults = args?.includeToolResults !== false;
  const maxChars = Math.max(
    500,
    Math.min(
      HARD_MAX_CHARS,
      typeof args?.maxChars === 'number' && Number.isFinite(args.maxChars)
        ? Math.floor(args.maxChars)
        : DEFAULT_MAX_CHARS,
    ),
  );
  const fromTurn =
    typeof args?.fromTurn === 'number' && Number.isFinite(args.fromTurn)
      ? Math.floor(args.fromTurn)
      : undefined;
  const toTurn =
    typeof args?.toTurn === 'number' && Number.isFinite(args.toTurn)
      ? Math.floor(args.toTurn)
      : undefined;
  const fromSeq =
    typeof args?.fromSeq === 'number' && Number.isFinite(args.fromSeq)
      ? Math.floor(args.fromSeq)
      : undefined;
  const toSeq =
    typeof args?.toSeq === 'number' && Number.isFinite(args.toSeq)
      ? Math.floor(args.toSeq)
      : undefined;

  const turns = historyTurns(collectSessionSurfaceItems(session));
  if (turns.length === 0) {
    return {
      content: [{ type: 'text', text: 'No conversation history recorded in this session yet.' }],
      isError: false,
    };
  }

  const matched = sliceTurns(turns.filter(turn =>
    (fromTurn === undefined || turn.turnIndex >= fromTurn) &&
    (toTurn === undefined || turn.turnIndex <= toTurn)), fromSeq, toSeq);

  if (matched.length === 0) {
    return {
      content: [
        {
          type: 'text',
          text: `No matching turns found (session has ${turns.length} turns, seq ${turns[0].firstSeq}..${turns[turns.length - 1].lastSeq}).`,
        },
      ],
      isError: false,
    };
  }

  const header = `DSH session history (${matched.length}/${turns.length} turns, seq ${matched[0].firstSeq}..${matched[matched.length - 1].lastSeq}):`;
  const chunks = [header];
  let used = header.length;
  let truncated = false;

  for (const turn of matched) {
    const lines = [`--- Turn ${turn.turnIndex} (seq ${turn.firstSeq}..${turn.lastSeq}) ---`];
    for (const item of turn.items) {
      if (item.role === 'user') {
        lines.push(`User [seq ${item.seq}]:\n${item.text}`);
      } else if (item.role === 'assistant') {
        if (item.text) lines.push(`Assistant [seq ${item.seq}]:\n${item.text}`);
      } else if (item.role === 'call' && includeToolResults) {
        lines.push(`ToolCall ${item.name} (${item.callId}): ${item.arguments}`);
      } else if (item.role === 'tool' && includeToolResults) {
        const status = item.isError ? 'error' : 'ok';
        lines.push(`ToolResult (${item.callId || 'tool'}, ${status}) [seq ${item.seq}]:\n${item.text}`);
      }
    }
    const block = lines.join('\n');
    if (used + block.length + 2 > maxChars) {
      const remaining = maxChars - used - 64;
      if (remaining > 120) {
        chunks.push(`${block.slice(0, remaining)}\n...[truncated; narrow fromTurn/toTurn or fromSeq/toSeq]`);
      }
      truncated = true;
      break;
    }
    chunks.push(block);
    used += block.length + 2;
  }

  if (truncated) {
    chunks.push(`[Output capped at ${maxChars} chars. Request a narrower turn/seq range for remaining history.]`);
  }

  return {
    content: [{ type: 'text', text: chunks.join('\n\n') }],
    isError: false,
  };
}
