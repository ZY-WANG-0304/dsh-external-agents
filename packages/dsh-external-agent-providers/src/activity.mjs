/**
 * Protocol activity normalization shared across Codex (app-server),
 * Claude Code (stream-json), and Antigravity (ACP).
 */

/**
 * Map raw protocol status strings into a normalized activity status.
 * @param {unknown} value
 * @param {'running' | 'completed' | 'failed' | 'declined' | 'interrupted' | 'reported'} fallback
 */
function normalizeStatus(value, fallback) {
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
function formatPlanLines(entries) {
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

/**
 * Normalize one Claude stream-json content item into a structured activity event.
 * @param {any} item
 */
export function claudeActivity(item) {
  if (!item || typeof item !== 'object') return undefined;
  if (item.type === 'tool_result' && item.tool_use_id) {
    return {
      id: String(item.tool_use_id),
      activityStatus: item.is_error ? 'failed' : 'completed',
      detail: extractTextResult(item.content),
      isError: Boolean(item.is_error),
    };
  }
  if (item.type !== 'tool_use' || !item.id) return undefined;
  const toolName = String(item.name || 'tool');
  const input = item.input && typeof item.input === 'object' ? item.input : {};
  const todos = /^todowrite$/i.test(toolName) ? normalizePlanTodos(input.todos) : [];
  return {
    id: String(item.id),
    kind: inferActivityKind(toolName),
    toolName,
    arguments: input,
    ...(todos.length > 0 ? { todos } : {}),
    text: input.command || input.file_path || input.description || toolName,
    activityStatus: 'running',
  };
}

/**
 * Normalize one Antigravity ACP `session/update` payload into a structured activity event.
 * @param {any} update
 */
export function acpActivity(update) {
  if (!update || typeof update !== 'object') return undefined;
  if (update.sessionUpdate === 'plan') {
    const todos = normalizePlanTodos(update.entries);
    return {
      id: 'plan',
      kind: 'plan',
      toolName: 'plan',
      arguments: { entries: update.entries ?? [] },
      ...(todos.length > 0 ? { todos } : {}),
      text: 'Task plan',
      detail: formatPlanLines(update.entries),
      activityStatus: 'reported',
    };
  }
  if (
    (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
    !update.toolCallId
  ) {
    return undefined;
  }
  const toolName = String(update.kind || update.title || 'tool');
  const locations = Array.isArray(update.locations)
    ? update.locations.map((loc) => loc?.path).filter(Boolean).join('\n')
    : undefined;
  const status = normalizeStatus(update.status, 'running');
  return {
    id: String(update.toolCallId),
    kind: update.kind ? inferActivityKind(String(update.kind)) : 'tool',
    toolName,
    arguments: update.rawInput && typeof update.rawInput === 'object'
      ? update.rawInput
      : { title: update.title || toolName },
    text: update.title || toolName,
    detail: extractTextResult(update.content) || locations,
    activityStatus: status,
    isError: status === 'failed' || status === 'declined' || status === 'interrupted',
  };
}

/**
 * Normalize one Codex `app-server` notification into a structured activity event.
 * @param {string} method
 * @param {any} params
 */
export function codexActivity(method, params) {
  if (!params || typeof params !== 'object') return undefined;
  if (method === 'turn/plan/updated') {
    const todos = normalizePlanTodos(params.plan);
    return {
      id: 'plan',
      kind: 'plan',
      toolName: 'plan',
      arguments: { plan: params.plan ?? [] },
      ...(todos.length > 0 ? { todos } : {}),
      text: 'Task plan',
      detail: formatPlanLines(params.plan),
      activityStatus: 'reported',
    };
  }
  if (method !== 'item/started' && method !== 'item/completed') return undefined;
  const item = params.item;
  if (!item?.id) return undefined;
  const activityStatus = normalizeStatus(
    item.status,
    method === 'item/started' ? 'running' : 'completed',
  );
  const isError =
    activityStatus === 'failed' ||
    activityStatus === 'declined' ||
    activityStatus === 'interrupted';
  const base = {
    id: String(item.id),
    activityStatus,
    isError,
  };
  switch (item.type) {
    case 'commandExecution':
      return {
        ...base,
        kind: 'command',
        toolName: 'codex_command',
        arguments: { command: item.command ?? '' },
        text: item.command || 'command',
        detail: typeof item.aggregatedOutput === 'string'
          ? item.aggregatedOutput.slice(-8000)
          : undefined,
      };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map((change) => change?.path).filter(Boolean);
      const diffSections = [];
      const structuredChanges = [];
      for (const change of changes) {
        if (!change || typeof change !== 'object') continue;
        const path = typeof change.path === 'string' ? change.path : '';
        const kind = typeof change.kind === 'string' ? change.kind : undefined;
        const diff = typeof change.diff === 'string' ? change.diff.slice(0, 8000) : undefined;
        if (path || diff) {
          structuredChanges.push({ ...(path ? { path } : {}), ...(kind ? { kind } : {}), ...(diff ? { diff } : {}) });
        }
        if (diff) {
          diffSections.push(path ? `--- ${path}\n${diff}` : diff);
        }
      }
      const detail = diffSections.length > 0
        ? diffSections.join('\n\n').slice(0, 8000)
        : (paths.join('\n') || undefined);
      return {
        ...base,
        kind: 'file',
        toolName: 'codex_file_change',
        arguments: { paths },
        text: paths.length > 0 ? `Edit ${paths.join(', ')}` : 'File change',
        detail,
        ...(structuredChanges.length > 0 ? { meta: { kind: 'file-change', changes: structuredChanges } } : {}),
      };
    }
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const label = [item.server || item.namespace, item.tool].filter(Boolean).join('.');
      return {
        ...base,
        kind: 'tool',
        toolName: label || 'mcp_tool',
        arguments: item.arguments && typeof item.arguments === 'object' ? item.arguments : {},
        text: label || 'MCP tool',
        detail: extractTextResult(item.result?.content ?? item.output),
      };
    }
    case 'collabAgentToolCall':
      return {
        ...base,
        kind: 'agent',
        toolName: item.tool || 'subagent',
        arguments: { prompt: item.prompt ?? '' },
        text: item.tool || 'Subagent',
        detail: item.prompt,
      };
    case 'subAgentActivity':
      return {
        ...base,
        kind: 'agent',
        toolName: 'subagent',
        arguments: { agentPath: item.agentPath ?? '' },
        text: item.agentPath || 'Subagent',
        detail: typeof item.kind === 'string' ? item.kind : undefined,
      };
    case 'contextCompaction': {
      const failed = Boolean((isError && activityStatus !== 'interrupted') || item.error || params.error);
      return {
        ...base,
        kind: 'compaction',
        trigger: 'unknown',
        activityStatus: failed ? 'failed' : method === 'item/started' ? 'running' : activityStatus,
        isError: failed,
        toolName: 'compaction',
        arguments: {},
        text: 'Context compaction',
      };
    }
    case 'plan':
      return {
        ...base,
        kind: 'plan',
        toolName: 'plan',
        arguments: {},
        text: 'Plan',
        detail: item.text,
      };
    case 'webSearch':
      return {
        ...base,
        kind: 'tool',
        toolName: 'web_search',
        arguments: { query: item.query ?? '' },
        text: item.query || 'Web search',
        detail: item.query,
      };
    default:
      return undefined;
  }
}
