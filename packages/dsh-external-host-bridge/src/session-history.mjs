/**
 * Built-in `dsh_session_history` MCP tool for on-demand recall of the current
 * DSH session's conversation history. Controlled by the dedicated
 * `historyRecall` toggle under Host Context rather than appearing in the
 * generic DSH tools list.
 */

export const SESSION_HISTORY_TOOL_NAME = 'dsh_session_history';

export const SESSION_HISTORY_MCP_TOOL = Object.freeze({
  name: SESSION_HISTORY_TOOL_NAME,
  description:
    'Read or search earlier conversation turns from the current DSH session on demand. Use this when prior context was omitted, truncated, or occurred in another engine/model.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Optional case-insensitive substring to filter messages by content.',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Zero-based offset into the matched messages (default: 0).',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 30,
        description: 'Maximum number of messages to return (default: 10, max: 30).',
      },
      order: {
        type: 'string',
        enum: ['latest', 'oldest'],
        description: 'Sort order before slicing: "latest" (default) returns most recent first; "oldest" starts from the beginning.',
      },
      maxCharsPerMessage: {
        type: 'integer',
        minimum: 200,
        maximum: 8000,
        description: 'Maximum characters per returned message (default: 2000).',
      },
    },
    additionalProperties: false,
  },
});

function extractMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const content = msg.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n');
}

export function collectSessionHistoryMessages(session) {
  if (!session || typeof session !== 'object') return [];
  const rawMessages = [];
  if (typeof session.deriveMessages === 'function') {
    const derived = session.deriveMessages() ?? [];
    for (const msg of derived) rawMessages.push(msg);
  } else if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents() ?? [];
    for (const event of events) {
      if (event?.type === 'user/message') rawMessages.push(event.data);
      else if (event?.type === 'assistant/message') rawMessages.push(event.data?.message);
    }
  }
  const messages = [];
  for (const msg of rawMessages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue;
    if (msg.source?.kind === 'runtime-context') continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    messages.push({
      index: messages.length + 1,
      role: msg.role,
      text,
    });
  }
  return messages;
}

export function querySessionHistory(session, args = {}) {
  const allMessages = collectSessionHistoryMessages(session);
  if (allMessages.length === 0) {
    return {
      content: [{ type: 'text', text: 'No conversation history is available in the current DSH session.' }],
      isError: false,
    };
  }
  const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
  const order = args?.order === 'oldest' ? 'oldest' : 'latest';
  const limitRaw = Number.isFinite(Number(args?.limit)) ? Math.floor(Number(args.limit)) : 10;
  const limit = Math.max(1, Math.min(30, limitRaw));
  const offsetRaw = Number.isFinite(Number(args?.offset)) ? Math.floor(Number(args.offset)) : 0;
  const offset = Math.max(0, offsetRaw);
  const maxCharsRaw = Number.isFinite(Number(args?.maxCharsPerMessage))
    ? Math.floor(Number(args.maxCharsPerMessage))
    : 2000;
  const maxCharsPerMessage = Math.max(200, Math.min(8000, maxCharsRaw));

  let matched = query
    ? allMessages.filter((item) => item.text.toLowerCase().includes(query))
    : allMessages.slice();
  if (order === 'latest') {
    matched = matched.slice().reverse();
  }
  const sliced = matched.slice(offset, offset + limit);
  if (sliced.length === 0) {
    return {
      content: [
        {
          type: 'text',
          text: query
            ? `No messages matched "${args.query}" (total history messages: ${allMessages.length}).`
            : `No messages in range offset=${offset}, limit=${limit} (total history messages: ${allMessages.length}).`,
        },
      ],
      isError: false,
    };
  }
  const header = [
    `DSH session history: showing ${sliced.length} of ${matched.length} matched messages (total: ${allMessages.length}, order: ${order}, offset: ${offset}).`,
    query ? `Filter query: "${args.query}"` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const body = sliced
    .map((item) => {
      const roleLabel = item.role === 'user' ? 'User' : 'Assistant';
      const truncated =
        item.text.length > maxCharsPerMessage
          ? `${item.text.slice(0, maxCharsPerMessage)}… [truncated, ${item.text.length} chars total]`
          : item.text;
      return `[#${item.index} ${roleLabel}]\n${truncated}`;
    })
    .join('\n\n---\n\n');

  return {
    content: [{ type: 'text', text: `${header}\n\n${body}` }],
    isError: false,
  };
}
