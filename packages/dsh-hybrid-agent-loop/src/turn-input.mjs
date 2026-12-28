/**
 * Provider-neutral TurnInputItem intermediate protocol, DSH UserMessage mapping,
 * and backward-compatible default prompt renderer.
 *
 * Zero `@deepseek-ai/*` imports so both the hybrid loop and standalone runtime
 * tests can share this module without a DSH installation.
 */

export const KNOWN_CONTEXT_FORMS = Object.freeze(new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'relay',
  'recall',
]));

const XML_WRAPPED_RE = /^<([a-zA-Z][\w:-]*)(?:\s[^>]*)?>[\s\S]*<\/\1>$/;

function uniqueNonEmptyStrings(list, pick) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const seen = new Set();
  const result = [];
  for (const entry of list) {
    const raw = pick(entry);
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function escapeXmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function freezeItem(item) {
  if (item.attachments) {
    for (const att of item.attachments) Object.freeze(att);
    Object.freeze(item.attachments);
  }
  if (item.paths) Object.freeze(item.paths);
  return Object.freeze(item);
}

/**
 * Extract structured context metadata from a DSH `MessageSource` object.
 * @param {any} source
 */
export function extractContextMetadata(source) {
  const sourceKind =
    typeof source?.kind === 'string' && source.kind.trim()
      ? source.kind.trim()
      : 'unknown';
  const form =
    typeof source?.form === 'string' && KNOWN_CONTEXT_FORMS.has(source.form)
      ? source.form
      : undefined;
  const baseline = source?.baseline === true ? true : undefined;
  const paths = uniqueNonEmptyStrings(source?.changes, entry => entry?.path);

  let label;
  if (sourceKind === 'skill-invocation') {
    if (typeof source?.name === 'string' && source.name.trim()) {
      label = source.name.trim();
    }
  } else if (sourceKind === 'session-reference') {
    const labels = uniqueNonEmptyStrings(source?.references, entry => entry?.label);
    if (labels.length > 0) label = labels.join(', ');
  } else if (sourceKind === 'agent-instructions') {
    if (paths.length > 0) label = paths.join(', ');
  }

  const summary =
    typeof source?.summary === 'string' && source.summary.trim()
      ? source.summary
      : undefined;

  return {
    source: sourceKind,
    ...(form ? { form } : {}),
    ...(baseline ? { baseline: true } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(label ? { label } : {}),
    ...(summary ? { summary } : {}),
  };
}

/**
 * Infer an image MIME type from a filename or path extension when attachment metadata omits it.
 * @param {string} [hint]
 */
export function inferImageMediaType(hint) {
  const normalized = String(hint || '').toLowerCase();
  if (normalized.endsWith('.png')) return 'image/png';
  if (normalized.endsWith('.jpg') || normalized.endsWith('.jpeg')) return 'image/jpeg';
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.gif')) return 'image/gif';
  return undefined;
}

/**
 * Map a batch of DSH `UserMessage` objects into ordered, immutable `TurnInputItem` entries.
 *
 * @param {readonly any[]} messages
 * @param {{
 *   resolveFilePath: (attachment: any) => string | undefined;
 *   resolveImagePath: (attachment: any) => string | undefined;
 *   createInputError: (reason: string, message?: any) => Error;
 *   allowImages?: boolean;
 *   modelName?: string;
 * }} options
 * @returns {readonly any[]}
 */
export function mapMessagesToTurnItems(messages, options) {
  const {
    resolveFilePath,
    resolveImagePath,
    createInputError,
    allowImages = true,
    modelName = '',
  } = options;
  const items = [];

  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue;
    const sourceKind =
      typeof message.source?.kind === 'string' && message.source.kind.trim()
        ? message.source.kind.trim()
        : 'unknown';
    const content = Array.isArray(message.content) ? message.content : [];
    const textParts = [];
    const attachments = [];

    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
      } else if (block?.type === 'file') {
        const hostPath = resolveFilePath(block.attachment);
        if (!hostPath) throw createInputError('Cannot resolve file attachment', message);
        textParts.push(`[File: ${block.attachment?.name || hostPath} at ${hostPath}]`);
      } else if (block?.type === 'image') {
        const hostPath = resolveImagePath(block.attachment);
        if (!hostPath) throw createInputError('Cannot resolve image attachment', message);
        if (!allowImages) {
          throw createInputError(`Model ${modelName} does not support images`, message);
        }
        const name = typeof block.attachment?.name === 'string' ? block.attachment.name : undefined;
        const mediaType =
          (typeof block.attachment?.mediaType === 'string' && block.attachment.mediaType) ||
          inferImageMediaType(name) ||
          inferImageMediaType(hostPath);
        attachments.push({
          path: hostPath,
          ...(mediaType ? { mediaType } : {}),
          ...(name ? { name } : {}),
        });
        textParts.push({ image: attachments.length });
      }
    }

    const mixed = textParts.some(part => typeof part === 'string' && part.trim());
    const text = mixed
      ? textParts.map(part => (typeof part === 'string' ? part : `[Image ${part.image}]`)).join('\n\n')
      : '';

    if (!text && attachments.length === 0) {
      if (sourceKind === 'retry') {
        items.push(freezeItem({ kind: 'retry' }));
      }
      continue;
    }

    if (sourceKind === 'user') {
      items.push(freezeItem({
        kind: 'user',
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      }));
    } else {
      const meta = extractContextMetadata(message.source);
      items.push(freezeItem({
        kind: 'context',
        ...meta,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
      }));
    }
  }

  if (items.length === 0) {
    throw createInputError('External input contains no text or images');
  }
  return Object.freeze(items);
}

/**
 * Assemble the deterministic, immutable `input.items` sequence for one external turn.
 *
 * @param {{
 *   combinedSystemPromptAppend?: string;
 *   supportsSystemPromptAppend?: boolean;
 *   promptPrefixes?: readonly string[];
 *   handoffMode?: 'fresh' | 'fork' | 'incremental';
 *   priorHandoff?: string;
 *   messageItems: readonly any[];
 * }} params
 */
export function assembleTurnInputItems(params) {
  const {
    combinedSystemPromptAppend = '',
    supportsSystemPromptAppend = false,
    promptPrefixes = [],
    handoffMode = 'fresh',
    priorHandoff = '',
    messageItems = [],
  } = params;
  const items = [];

  if (combinedSystemPromptAppend && !supportsSystemPromptAppend) {
    items.push(freezeItem({ kind: 'prefix', text: combinedSystemPromptAppend }));
  }
  for (const prefix of promptPrefixes) {
    if (typeof prefix === 'string' && prefix.trim()) {
      items.push(freezeItem({ kind: 'prefix', text: prefix }));
    }
  }
  if (priorHandoff) {
    items.push(freezeItem({ kind: 'handoff', mode: handoffMode, text: priorHandoff }));
  }
  for (const item of messageItems) {
    items.push(item);
  }
  return Object.freeze(items);
}

/**
 * Format one `context` item for text-based rendering, preserving existing XML wrappers.
 * @param {{ source: string; form?: string; label?: string; text: string }} item
 */
export function formatContextItemText(item) {
  const trimmed = String(item.text || '').trim();
  if (!trimmed) return '';
  if (XML_WRAPPED_RE.test(trimmed)) return item.text;
  const attrs = [`source="${escapeXmlAttr(item.source)}"`];
  if (item.form) attrs.push(`form="${escapeXmlAttr(item.form)}"`);
  if (item.label) attrs.push(`label="${escapeXmlAttr(item.label)}"`);
  return `<dsh-context ${attrs.join(' ')}>\n${item.text}\n</dsh-context>`;
}

/**
 * Backward-compatible default renderer: turns `TurnInputItem[]` into `{ prompt, attachments }`
 * for legacy v1 drivers that only read `input.prompt` and `input.attachments`.
 *
 * @param {readonly any[]} items
 * @returns {{ prompt: string; attachments: Array<{ path: string; mediaType?: string; name?: string }> }}
 */
export function renderDefaultTurnPrompt(items) {
  const leadSections = [];
  const contextSections = [];
  const userParts = [];
  const attachments = [];
  let hasUser = false;
  let hasRetry = false;

  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'context') {
      if (
        item.source === 'plan-mode' ||
        item.source === 'agent-instructions' ||
        item.source === 'skill-catalog'
      ) {
        continue;
      }
      const formatted = formatContextItemText(item);
      if (formatted) contextSections.push(formatted);
      if (Array.isArray(item.attachments)) attachments.push(...item.attachments);
      continue;
    }
    if (item.kind === 'prefix' || item.kind === 'handoff') {
      if (typeof item.text === 'string' && item.text) leadSections.push(item.text);
      continue;
    }
    if (item.kind === 'user') {
      hasUser = true;
      if (typeof item.text === 'string' && item.text) userParts.push(item.text);
      if (Array.isArray(item.attachments)) attachments.push(...item.attachments);
      continue;
    }
    if (item.kind === 'retry') {
      hasRetry = true;
    }
  }

  const preamble = [...leadSections, ...contextSections];
  const userText = userParts.join('\n\n');

  let prompt;
  if (hasUser) {
    if (userText) {
      prompt =
        preamble.length > 0
          ? `${preamble.join('\n\n')}\n\nCurrent user request:\n${userText}`
          : userText;
    } else {
      prompt = preamble.length > 0 ? preamble.join('\n\n') : '';
    }
  } else if (preamble.length > 0) {
    prompt = hasRetry ? `${preamble.join('\n\n')}\n\nContinue.` : preamble.join('\n\n');
  } else if (hasRetry) {
    prompt = 'Continue.';
  } else {
    prompt = '';
  }

  return { prompt, attachments };
}
