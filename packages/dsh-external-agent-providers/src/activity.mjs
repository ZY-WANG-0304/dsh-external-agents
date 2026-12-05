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
  return {
    id: String(item.id),
    kind: inferActivityKind(toolName),
    toolName,
    arguments: input,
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
    return {
      id: 'plan',
      kind: 'plan',
      toolName: 'plan',
      arguments: { entries: update.entries ?? [] },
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
  const status = normalizeStatus(
    update.status,
    update.sessionUpdate === 'tool_call' ? 'running' : 'reported',
  );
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
    return {
      id: 'plan',
      kind: 'plan',
      toolName: 'plan',
      arguments: { plan: params.plan ?? [] },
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
      const paths = Array.isArray(item.changes)
        ? item.changes.map((change) => change?.path).filter(Boolean)
        : [];
      return {
        ...base,
        kind: 'file',
        toolName: 'codex_file_change',
        arguments: { paths },
        text: paths.length > 0 ? `Edit ${paths.join(', ')}` : 'File change',
        detail: paths.join('\n') || undefined,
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
    case 'contextCompaction':
      return {
        ...base,
        kind: 'compaction',
        toolName: 'compaction',
        arguments: {},
        text: 'Context compaction',
      };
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
