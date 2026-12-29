/**
 * Map raw protocol status strings into a normalized activity status.
 * @param {unknown} value
 * @param {'running' | 'completed' | 'failed' | 'declined' | 'interrupted' | 'reported'} fallback
 */
export function normalizeStatus(value, fallback) {
  if (
    value === 'completed' ||
    value === 'failed' ||
    value === 'declined' ||
    value === 'interrupted'
  ) {
    return value;
  }
  if (value === 'in_progress' || value === 'inProgress' || value === 'pending') {
    return 'running';
  }
  return fallback;
}

/**
 * Infer coarse activity kind from a tool name.
 * @param {string} name
 * @returns {'command' | 'file' | 'tool' | 'agent' | 'plan' | 'approval' | 'compaction'}
 */
export function inferActivityKind(name) {
  if (/^(bash|shell|execute|terminal|command)$/i.test(name)) return 'command';
  if (/^(read|edit|write|multiedit|notebookedit|delete|move|apply_patch|file)$/i.test(name)) {
    return 'file';
  }
  if (/^(agent|task|subagent|delegate_task)$/i.test(name)) return 'agent';
  if (/^(todowrite|plan|update_plan)$/i.test(name)) return 'plan';
  return 'tool';
}

/**
 * Flatten tool output blocks into a bounded text excerpt.
 * @param {unknown} content
 * @returns {string | undefined}
 */
export function extractTextResult(content) {
  if (typeof content === 'string') return content.slice(0, 8000);
  if (Array.isArray(content)) {
    const joined = content
      .map((entry) => entry?.text ?? entry?.content?.text)
      .filter((segment) => typeof segment === 'string')
      .join('\n')
      .slice(0, 8000);
    return joined || undefined;
  }
  return undefined;
}

/**
 * Format plan steps as readable lines.
 * @param {unknown} entries
 * @returns {string | undefined}
 */
export function formatPlanLines(entries) {
  if (!Array.isArray(entries)) return undefined;
  return entries
    .map((entry) => [entry?.status, entry?.step || entry?.content].filter(Boolean).join(' · '))
    .filter(Boolean)
    .join('\n');
}

/**
 * Normalize external plan/todo entries into portable `{ content, status }` items.
 * @param {unknown} entries
 * @returns {Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>}
 */
export function normalizePlanTodos(entries) {
  if (!Array.isArray(entries)) return [];
  const todos = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const text = entry.content ?? entry.step ?? entry.title ?? entry.text;
    if (typeof text !== 'string' || !text.trim()) continue;
    const raw = String(entry.status ?? 'pending').toLowerCase().replace(/-/g, '_');
    const status =
      raw === 'completed' || raw === 'done'
        ? 'completed'
        : raw === 'in_progress' || raw === 'inprogress' || raw === 'running'
          ? 'in_progress'
          : 'pending';
    todos.push({ content: text.trim(), status });
  }
  return todos;
}
