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

export const RELAY_CONTEXT_SOURCES = Object.freeze(new Set([
  'agent-message',
  'team-message',
  'subagent-settled',
]));

export const NOTICE_CONTEXT_SOURCES = Object.freeze(new Set([
  'schedule',
  'webhook',
  'goal',
  'action-cards',
  'user-question-reply',
  'external-background-task',
]));

export const HOST_ONLY_CONTEXT_SOURCES = Object.freeze(new Set([
  'runtime-context',
  'ptc-mode',
  'tool-registry',
]));

/**
 * Determine the semantic XML wrapper tag for a `context` TurnInputItem.
 * @param {{ source?: string; form?: string }} item
 * @returns {'dsh-relay' | 'dsh-notice' | 'dsh-context'}
 */
export function classifyContextTag(item) {
  const source = typeof item?.source === 'string' ? item.source : '';
  const form = typeof item?.form === 'string' ? item.form : '';
  if (form === 'relay' || RELAY_CONTEXT_SOURCES.has(source)) return 'dsh-relay';
  if (form === 'notice' || NOTICE_CONTEXT_SOURCES.has(source)) return 'dsh-notice';
  return 'dsh-context';
}

/**
 * Protocol-level filter for `TurnInputItem[]` applied before handing items to a
 * driver (never applied to durable session log `claimedMessages`).
 *
 * - `plan-mode`: skipped by default because every external driver receives `input.planMode`.
 * - `agent-instructions`: skips only root `baseline: true` snapshots (external CLIs read root
 *   AGENTS.md / CLAUDE.md natively); non-baseline subdirectory deltas are preserved.
 * - `skill-catalog`: skipped ONLY when `skipSkillCatalog` is true (i.e. host bridge or native
 *   skills already delivered the skill catalog for this turn), so `minimal` preset / bridge-off
 *   turns still see the host skill catalog.
 * - Host-native-only sources (`runtime-context`, `ptc-mode`, `tool-registry`): skipped by default.
 *
 * @param {readonly any[]} items
 * @param {{
 *   skipPlanMode?: boolean;
 *   skipBaselineInstructions?: boolean;
 *   skipSkillCatalog?: boolean;
 *   skipHostOnlySources?: boolean;
 * }} [options]
 * @returns {readonly any[]}
 */
export function filterTurnInputItems(items, options = {}) {
  const {
    skipPlanMode = true,
    skipBaselineInstructions = true,
    skipSkillCatalog = false,
    skipHostOnlySources = true,
  } = options;
  const filtered = [];
  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'context') {
      if (skipPlanMode && item.source === 'plan-mode') continue;
      if (skipBaselineInstructions && item.source === 'agent-instructions' && item.baseline === true) continue;
      if (skipSkillCatalog && item.source === 'skill-catalog') continue;
      if (skipHostOnlySources && HOST_ONLY_CONTEXT_SOURCES.has(item.source)) continue;
    }
    filtered.push(item);
  }
  return Object.freeze(filtered);
}

const OPEN_TAG_RE = /^<([a-zA-Z][\w:-]*)(?:\s[^>]*)?\/?>/;

/**
 * Return true iff `text` (trimmed) is wrapped by a single balanced top-level
 * XML element (and matches `expectedTag` when given). Rejects sibling tags
 * such as `<b>a</b> raw <b>b</b>` and handles self-closing `<tag .../>`.
 * @param {string} text
 * @param {string} [expectedTag]
 */
export function isSingleXmlElement(text, expectedTag) {
  const trimmed = String(text || '').trim();
  const open = trimmed.match(OPEN_TAG_RE);
  if (!open) return false;
  const tag = open[1];
  if (expectedTag && tag !== expectedTag) return false;
  if (open[0].endsWith('/>')) {
    return open[0].length === trimmed.length;
  }
  const closeToken = `</${tag}>`;
  if (!trimmed.endsWith(closeToken)) return false;

  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokenRe = new RegExp(`<(?:(\\/)${escaped}\\s*|${escaped}(?:\\s[^>]*)?\\/??)>`, 'g');
  let depth = 0;
  let match;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    const isClose = Boolean(match[1]);
    if (!isClose && match[0].endsWith('/>')) continue;
    depth += isClose ? -1 : 1;
    if (depth === 0) {
      return tokenRe.lastIndex === trimmed.length;
    }
    if (depth < 0) return false;
  }
  return false;
}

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
    // Legacy/synthetic callers that omit `source` entirely are treated as user prompts;
    // an explicit `source` object with a missing/blank `kind` maps to `'unknown'`.
    const sourceKind =
      message.source == null
        ? 'user'
        : typeof message.source?.kind === 'string' && message.source.kind.trim()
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
    filterOptions,
  } = params;
  const effectiveMessageItems = filterOptions
    ? filterTurnInputItems(messageItems, filterOptions)
    : messageItems;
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
  for (const item of effectiveMessageItems) {
    items.push(item);
  }
  return Object.freeze(items);
}

/**
 * Format one `context` item for text-based rendering.
 * - For `dsh-notice` / `dsh-relay`, preserves the text verbatim ONLY when its root
 *   element is already `<dsh-notice>` / `<dsh-relay>`; otherwise wraps it even if the
 *   payload carries a generic `<system-reminder>` wrapper, and includes `summary`.
 * - For ordinary `dsh-context`, preserves any existing single-root XML wrapper.
 * @param {{ source: string; form?: string; label?: string; summary?: string; text: string }} item
 */
export function formatContextItemText(item) {
  const trimmed = String(item.text || '').trim();
  if (!trimmed) return '';
  const tag = classifyContextTag(item);
  if (tag === 'dsh-context') {
    if (isSingleXmlElement(trimmed)) return item.text;
  } else if (isSingleXmlElement(trimmed, tag)) {
    return item.text;
  }
  const attrs = [`source="${escapeXmlAttr(item.source)}"`];
  if (item.form) attrs.push(`form="${escapeXmlAttr(item.form)}"`);
  if (item.label) attrs.push(`label="${escapeXmlAttr(item.label)}"`);
  if (tag !== 'dsh-context' && item.summary) attrs.push(`summary="${escapeXmlAttr(item.summary)}"`);
  return `<${tag} ${attrs.join(' ')}>\n${item.text}\n</${tag}>`;
}

function renumberImagePlaceholders(text, offset, count) {
  if (!text || offset <= 0 || count <= 0) return text;
  return text.replace(/\[Image (\d+)\]/g, (full, rawIndex) => {
    const idx = Number(rawIndex);
    return Number.isSafeInteger(idx) && idx >= 1 && idx <= count
      ? `[Image ${idx + offset}]`
      : full;
  });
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
  const userEntries = [];
  const attachments = [];
  let hasUser = false;
  let hasRetry = false;
  let hasActionableNotice = false;

  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'context') {
      const tag = classifyContextTag(item);
      if (tag === 'dsh-notice' || tag === 'dsh-relay') hasActionableNotice = true;
      const itemAttachments = Array.isArray(item.attachments) ? item.attachments : [];
      const offset = attachments.length;
      if (itemAttachments.length > 0) attachments.push(...itemAttachments);
      const renumberedText = renumberImagePlaceholders(item.text, offset, itemAttachments.length);
      const formatted = formatContextItemText({ ...item, text: renumberedText });
      if (formatted) contextSections.push(formatted);
      continue;
    }
    if (item.kind === 'prefix' || item.kind === 'handoff') {
      if (typeof item.text === 'string' && item.text) leadSections.push(item.text);
      continue;
    }
    if (item.kind === 'user') {
      hasUser = true;
      const itemAttachments = Array.isArray(item.attachments) ? item.attachments : [];
      const offset = attachments.length;
      if (itemAttachments.length > 0) attachments.push(...itemAttachments);
      const renumberedText = renumberImagePlaceholders(item.text || '', offset, itemAttachments.length);
      userEntries.push({ text: renumberedText, offset, imageCount: itemAttachments.length });
      continue;
    }
    if (item.kind === 'retry') {
      hasRetry = true;
    }
  }

  const preamble = [...leadSections, ...contextSections];
  const hasAnyUserText = userEntries.some(entry => entry.text.trim().length > 0);
  const userParts = [];
  if (hasAnyUserText) {
    for (const entry of userEntries) {
      if (entry.text) {
        userParts.push(entry.text);
      } else if (entry.imageCount > 0) {
        for (let i = 1; i <= entry.imageCount; i += 1) {
          userParts.push(`[Image ${entry.offset + i}]`);
        }
      }
    }
  }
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
    if (hasRetry) {
      prompt = `${preamble.join('\n\n')}\n\nContinue.`;
    } else if (hasActionableNotice) {
      prompt = `${preamble.join('\n\n')}\n\nRespond to the host notification or relay above.`;
    } else {
      prompt = preamble.join('\n\n');
    }
  } else if (hasRetry) {
    prompt = 'Continue.';
  } else {
    prompt = '';
  }

  return { prompt, attachments };
}
