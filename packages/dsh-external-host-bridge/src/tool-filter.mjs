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
]);

export const WEB_TOOL_NAMES = Object.freeze(['web_search', 'web_fetch']);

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
  'skill',
  'cordis_inspect_*',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'session_read',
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
 * Extract the MCP server name from a DSH bridged MCP tool name (`mcp__<server>__<tool>`).
 * Returns `null` when `toolName` is not an MCP tool name.
 * @param {string} toolName
 */
export function parseMcpServerName(toolName) {
  if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) return null;
  const rest = toolName.slice('mcp__'.length);
  const sepIdx = rest.indexOf('__');
  if (sepIdx <= 0) return null;
  return rest.slice(0, sepIdx);
}

/**
 * Normalize an MCP server name so `trace-canvas` and `trace_canvas` match consistently.
 * @param {string} name
 */
export function normalizeMcpServerName(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
}

function isNativeMcpServer(serverName, nativeMcpServers) {
  if (!serverName || !nativeMcpServers) return false;
  const normalized = normalizeMcpServerName(serverName);
  if (!normalized) return false;
  for (const candidate of nativeMcpServers) {
    if (normalizeMcpServerName(candidate) === normalized) return true;
  }
  return false;
}

/**
 * Decide whether a visible DSH tool should be exposed over `dsh_host`.
 *
 * Precedence:
 *   1. `excludeTools` always wins (explicit user opt-out).
 *   2. `includeTools` overrides default exclusions and category switches.
 *   3. `DEFAULT_EXCLUDED_TOOLS` are blocked by default.
 *   4. Category switches: `bridgeWebTools`, `bridgeMcpTools`, `bridgeSubagentTools`.
 *   5. `nativeMcpServers` deduplicates MCP servers already connected natively by the external CLI.
 *
 * @param {string} toolName
 * @param {{ bridgeWebTools?: boolean; bridgeMcpTools?: boolean; bridgeSubagentTools?: boolean; includeTools?: string[]; excludeTools?: string[]; nativeMcpServers?: Iterable<string> | null; planMode?: boolean }} [config]
 */
export function shouldBridgeTool(toolName, config = {}) {
  if (typeof toolName !== 'string' || !toolName) return false;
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
  if (config.bridgeMcpTools === false && toolName.startsWith('mcp__')) return false;
  if (config.nativeMcpServers && toolName.startsWith('mcp__')) {
    const serverName = parseMcpServerName(toolName);
    if (isNativeMcpServer(serverName, config.nativeMcpServers)) return false;
  }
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
 * @param {{ bridgeWebTools?: boolean; bridgeMcpTools?: boolean; bridgeSubagentTools?: boolean; includeTools?: string[]; excludeTools?: string[] }} [config]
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
