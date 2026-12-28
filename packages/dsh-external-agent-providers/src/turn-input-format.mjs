/**
 * Shared zero-@deepseek-ai/* TurnInputItem formatting helpers for built-in external drivers.
 */

export const SKIPPED_EXTERNAL_CONTEXT_SOURCES = Object.freeze(new Set([
  'plan-mode',
  'agent-instructions',
  'skill-catalog',
]));

const OPEN_TAG_RE = /^<([a-zA-Z][\w:-]*)(?:\s[^>]*)?\/?>/;

export function escapeXmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Return true iff `text` (trimmed) is wrapped by one balanced top-level XML
 * element (and matches `expectedTag` when specified). Rejects sibling tags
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

/**
 * Format one `context` TurnInputItem into text, preserving an existing single-root XML wrapper.
 * @param {{ source?: string; form?: string; label?: string; text?: string }} item
 */
export function formatExternalContextText(item) {
  const trimmed = String(item?.text || '').trim();
  if (!trimmed) return '';
  if (isSingleXmlElement(trimmed)) return item.text;
  const attrs = [`source="${escapeXmlAttr(item.source || 'unknown')}"`];
  if (item.form) attrs.push(`form="${escapeXmlAttr(item.form)}"`);
  if (item.label) attrs.push(`label="${escapeXmlAttr(item.label)}"`);
  return `<dsh-context ${attrs.join(' ')}>\n${item.text}\n</dsh-context>`;
}
