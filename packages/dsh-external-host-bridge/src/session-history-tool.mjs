/**
 * Built-in read-only `dsh_session_history` MCP tool for `dsh_host`.
 * Allows external coding agents to inspect full original messages and tool
 * outputs from earlier turns of the CURRENT DSH session on demand when
 * `<conversation-handoff>` omitted turns to stay within context budget.
 */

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

function extractTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n');
}

function extractToolCalls(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => block?.type === 'tool-call' && typeof block.name === 'string')
    .map((block) => ({
      id: typeof block.id === 'string' ? block.id : '',
      name: block.name,
      arguments: typeof block.arguments === 'string' ? block.arguments : '',
    }));
}

function collectSurfaceEntries(session) {
  const entries = [];
  const surfaceSeqs = session?.surface?.nodes ?? [];
  const derived = session?.deriveMessages?.() ?? [];
  if (Array.isArray(derived) && derived.length > 0) {
    const aligned = Array.isArray(surfaceSeqs) && surfaceSeqs.length === derived.length;
    for (let idx = 0; idx < derived.length; idx += 1) {
      const seq = aligned && typeof surfaceSeqs[idx] === 'number' ? surfaceSeqs[idx] : idx;
      entries.push({ seq, message: derived[idx] });
    }
    return entries;
  }
  const events = session?.snapshotEvents?.() ?? [];
  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx];
    const seq = typeof event?.seq === 'number' ? event.seq : idx;
    if (event?.type === 'user/message') {
      entries.push({ seq, message: event.data });
    } else if (event?.type === 'assistant/message') {
      entries.push({ seq, message: event.data?.message });
    } else if (event?.type === 'tool/result') {
      entries.push({ seq, message: event.data?.message });
    }
  }
  return entries;
}

function buildTurns(entries) {
  const turns = [];
  let current = null;
  const ensureTurn = (seq) => {
    if (!current) {
      current = {
        turnIndex: turns.length + 1,
        firstSeq: seq,
        lastSeq: seq,
        items: [],
      };
      turns.push(current);
    } else {
      current.lastSeq = Math.max(current.lastSeq, seq);
    }
    return current;
  };

  for (const { seq, message } of entries) {
    if (!message || typeof message !== 'object') continue;
    if (message.source?.kind === 'runtime-context') continue;
    if (message.role === 'user') {
      const text = extractTextBlocks(message.content);
      if (!text) continue;
      if (current && current.items.some((item) => item.role !== 'user')) {
        current = null;
      }
      ensureTurn(seq).items.push({ role: 'user', seq, text });
      continue;
    }
    if (message.role === 'assistant') {
      const text = extractTextBlocks(message.content);
      const toolCalls = extractToolCalls(message.content);
      if (!text && toolCalls.length === 0) continue;
      ensureTurn(seq).items.push({ role: 'assistant', seq, text, toolCalls });
      continue;
    }
    if (message.role === 'tool') {
      const text = extractTextBlocks(message.content);
      ensureTurn(seq).items.push({
        role: 'tool',
        seq,
        callId: typeof message.callId === 'string' ? message.callId : '',
        isError: Boolean(message.isError),
        text,
      });
    }
  }
  return turns;
}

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

  const turns = buildTurns(collectSurfaceEntries(session));
  if (turns.length === 0) {
    return {
      content: [{ type: 'text', text: 'No conversation history recorded in this session yet.' }],
      isError: false,
    };
  }

  const matched = turns.filter((turn) => {
    if (fromTurn !== undefined && turn.turnIndex < fromTurn) return false;
    if (toTurn !== undefined && turn.turnIndex > toTurn) return false;
    if (fromSeq !== undefined && turn.lastSeq < fromSeq) return false;
    if (toSeq !== undefined && turn.firstSeq > toSeq) return false;
    return true;
  });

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
        if (includeToolResults && item.toolCalls?.length) {
          for (const tc of item.toolCalls) {
            lines.push(`ToolCall ${tc.name} (${tc.id}): ${tc.arguments}`);
          }
        }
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
