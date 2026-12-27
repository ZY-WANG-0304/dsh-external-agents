/**
 * Tool filtering, MCP-safe name sanitization, and DSH tool result formatting
 * for `dsh-external-host-bridge`. Pure Node (zero `@deepseek-ai/*` imports).
 */

import { createHash } from 'node:crypto';

/**
 * Built-in local coding tools that external CLIs (`codex`, `claude`, `agy`) already
 * provide natively and should not be duplicated over `dsh_host` by default.
 */
export const DEFAULT_EXCLUDED_TOOLS = Object.freeze([
  'read',
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'read_image',
  'glob',
  'grep',
  'bash',
  'pwsh',
  'job_output',
  'job_list',
  'job_kill',
  'terminal_*',
  'working_directory',
  'todo_write',
  'run_code',
  'exit_plan_mode',
  'dsh_session_history',
]);

export const WEB_TOOL_NAMES = Object.freeze(['web_search', 'web_fetch']);

/**
 * Tools that remain visible in the bridge UI (Settings & session panel) so users can
 * opt in per preset or per session, but are disabled by default in the baseline policy:
 *   - web tools (`web_search`, `web_fetch`)
 *   - orchestration / workflow / worktree isolation tools (`create_worktree`, `team_task_*`, `ralph`, `ralph-loop`, `workflow`)
 */
export const DEFAULT_DISABLED_TOOL_PATTERNS = Object.freeze([
  'web_search',
  'web_fetch',
  'create_worktree',
  'team_task_*',
  'ralph',
  'ralph-loop',
  'workflow',
]);

export const DEFAULT_DISABLED_TOOLS = Object.freeze([
  'create_worktree',
  'ralph',
  'ralph-loop',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'web_fetch',
  'web_search',
  'workflow',
]);

export function isDefaultDisabledTool(toolName) {
  if (typeof toolName !== 'string' || !toolName) return false;
  return matchesAnyToolPattern(toolName, DEFAULT_DISABLED_TOOL_PATTERNS);
}

export function collectDefaultDisabledTools(toolNames) {
  if (!Array.isArray(toolNames) || toolNames.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const name of toolNames) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    if (isDefaultDisabledTool(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  out.sort();
  return out;
}

export const SUBAGENT_TOOL_NAMES = Object.freeze([
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'list_agents',
  'wait_agent',
  'send_message',
  'interrupt_agent',
]);

/**
 * Conservative allowlist of strictly read-only DSH host tools permitted over `dsh_host`
 * while Plan mode is active. Unknown or mutating tools (e.g. `plugin_manager`,
 * `schedule_create`, `subagent*`, third-party tools) are excluded fail-closed.
 */
export const PLAN_MODE_SAFE_HOST_TOOLS = Object.freeze([
  'cordis_inspect_*',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'session_read',
  'dsh_session_history',
  'get_goal',
  'goal_get',
  'goal_list',
  'schedule_list',
  'schedule_view',
  'schedule_get',
  'list_subagent_models',
  'list_agents',
]);

const INVALID_MCP_NAME_RE = /[^a-zA-Z0-9_-]/g;
const MAX_MCP_TOOL_NAME_LENGTH = 64;

/**
 * Match a tool name against a simple wildcard pattern (`prefix_*` or exact match).
 * @param {string} name
 * @param {string} pattern
 */
export function matchesToolPattern(name, pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  if (pattern === name) return true;
  if (pattern.endsWith('*')) {
    return name.startsWith(pattern.slice(0, -1));
  }
  return false;
}

export function expandProviderToolRules(rules, names) {
  const entries = new Set(rules);
  if (!entries.delete('team_task_*')) return rules;
  for (const rule of entries) {
    if (!rule.startsWith('!team_task_')) continue;
    entries.delete(rule.slice(1));
  }
  for (const name of names) {
    if (name.startsWith('team_task_') && !entries.has('!' + name)) entries.add(name);
  }
  return [...entries].filter(rule => !rule.startsWith('!team_task_'));
}

/**
 * Match a tool name against an array of patterns.
 * @param {string} name
 * @param {readonly string[]} patterns
 */
export function matchesAnyToolPattern(name, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  for (const pattern of patterns) {
    if (matchesToolPattern(name, pattern)) return true;
  }
  return false;
}

/**
 * Decide whether a visible DSH tool should be exposed over `dsh_host`.
 *
 * Skills and MCP servers are delivered through provider-native mechanisms and
 * are never bridged as tools. For the remaining host tools:
 *   1. `excludeTools` always wins (explicit user opt-out).
 *   2. `includeTools` overrides default exclusions and category switches.
 *   3. `DEFAULT_EXCLUDED_TOOLS` are blocked by default.
 *   4. `bridgeWebTools` / `bridgeSubagentTools` remain optional global filters.
 *
 * @param {string} toolName
 * @param {{ bridgeWebTools?: boolean; bridgeSubagentTools?: boolean; includeTools?: string[]; excludeTools?: string[] }} [config]
 */
export function shouldBridgeTool(toolName, config = {}) {
  if (typeof toolName !== 'string' || !toolName) return false;
  // Native delivery owns these capabilities; never duplicate them as host tools.
  if (toolName === 'skill' || toolName.startsWith('skill_') || toolName.startsWith('mcp__')) {
    return false;
  }
  if (config.planMode) {
    const excludeTools = Array.isArray(config.excludeTools) ? config.excludeTools : [];
    if (matchesAnyToolPattern(toolName, excludeTools)) return false;
    if (!matchesAnyToolPattern(toolName, PLAN_MODE_SAFE_HOST_TOOLS)) return false;
    if (config.bridgeSubagentTools === false && SUBAGENT_TOOL_NAMES.includes(toolName)) {
      return false;
    }
    return true;
  }
  const excludeTools = Array.isArray(config.excludeTools) ? config.excludeTools : [];
  const includeTools = Array.isArray(config.includeTools) ? config.includeTools : [];

  if (matchesAnyToolPattern(toolName, excludeTools)) return false;
  if (matchesAnyToolPattern(toolName, includeTools)) return true;

  if (matchesAnyToolPattern(toolName, DEFAULT_EXCLUDED_TOOLS)) return false;
  if (!config.bridgeWebTools && WEB_TOOL_NAMES.includes(toolName)) return false;
  if (config.bridgeSubagentTools === false && SUBAGENT_TOOL_NAMES.includes(toolName)) return false;

  return true;
}

/**
 * Sanitize an arbitrary DSH tool name to MCP-safe `[a-zA-Z0-9_-]` (<= 64 chars)
 * while preventing collisions against already-allocated names.
 * @param {string} rawName
 * @param {Set<string>} usedNames
 */
export function sanitizeMcpToolName(rawName, usedNames) {
  const cleaned = rawName.replace(INVALID_MCP_NAME_RE, '_');
  let candidate = cleaned.length > 0 ? cleaned : 'tool';
  if (candidate.length > MAX_MCP_TOOL_NAME_LENGTH) {
    const hash = createHash('sha256').update(rawName).digest('hex').slice(0, 8);
    candidate = `${candidate.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9)}_${hash}`;
  }
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }
  const hash = createHash('sha256').update(rawName).digest('hex').slice(0, 8);
  let attempt = `${candidate.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9)}_${hash}`;
  let suffix = 2;
  while (usedNames.has(attempt)) {
    const tag = `_${hash}_${suffix}`;
    attempt = `${candidate.slice(0, Math.max(1, MAX_MCP_TOOL_NAME_LENGTH - tag.length))}${tag}`;
    suffix += 1;
  }
  usedNames.add(attempt);
  return attempt;
}

/**
 * Filter visible DSH tool schemas and construct the MCP tool catalog + bidirectional name map.
 *
 * @param {Array<{ name: string; description?: string; parameters?: any }>} schemas
 * @param {{ bridgeWebTools?: boolean; bridgeSubagentTools?: boolean; includeTools?: string[]; excludeTools?: string[] }} [config]
 * @returns {{ mcpTools: Array<{ name: string; description: string; inputSchema: any }>; mcpToDsh: Map<string, string>; dshToMcp: Map<string, string> }}
 */
export function buildBridgedToolCatalog(schemas, config = {}) {
  const mcpTools = [];
  const mcpToDsh = new Map();
  const dshToMcp = new Map();
  const usedNames = new Set();

  for (const schema of schemas || []) {
    if (!schema || typeof schema.name !== 'string') continue;
    if (!shouldBridgeTool(schema.name, config)) continue;
    const mcpName = sanitizeMcpToolName(schema.name, usedNames);
    mcpToDsh.set(mcpName, schema.name);
    dshToMcp.set(schema.name, mcpName);
    const inputSchema =
      schema.parameters && typeof schema.parameters === 'object'
        ? schema.parameters
        : { type: 'object', properties: {} };
    mcpTools.push({
      name: mcpName,
      description: typeof schema.description === 'string' ? schema.description : '',
      inputSchema,
    });
  }

  return { mcpTools, mcpToDsh, dshToMcp };
}

/**
 * Convert a DSH `ToolResult` (`{ content, isError, error }`) into an MCP `tools/call` result.
 * @param {any} toolResult
 */
export function formatDshToolResultForMcp(toolResult) {
  if (!toolResult || typeof toolResult !== 'object') {
    return { content: [{ type: 'text', text: String(toolResult ?? '') }] };
  }
  const blocks = [];
  if (Array.isArray(toolResult.content)) {
    for (const block of toolResult.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        blocks.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
        blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      } else {
        blocks.push({ type: 'text', text: JSON.stringify(block) });
      }
    }
  }
  if (blocks.length === 0) {
    const fallback = toolResult.error?.message || (toolResult.isError ? 'Tool execution failed' : '(no output)');
    blocks.push({ type: 'text', text: String(fallback) });
  }
  return {
    content: blocks,
    ...(toolResult.isError ? { isError: true } : {}),
  };
}
