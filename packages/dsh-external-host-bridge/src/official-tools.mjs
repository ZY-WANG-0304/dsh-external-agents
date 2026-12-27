/**
 * Curated labels for tools shipped by DSH's official preinstalled packages.
 *
 * DSH's tool registry does not expose the registering plugin, so this mapping
 * is deliberately an explicit allowlist of known official tool names. Tools
 * contributed by user-installed plugins are intentionally absent and must stay
 * untagged until DSH exposes real ownership metadata.
 */

const OFFICIAL_TOOL_TAG_RULES = Object.freeze({
  plugin: ['plugin_manager'],
  schedule: ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'],
  goal: ['get_goal', 'create_goal', 'update_goal'],
  session: [
    'session_search',
    'session_trace',
    'session_event_search',
    'session_event_read',
    'session_event_trace',
  ],
  cordis: ['cordis_inspect_list', 'cordis_inspect_query'],
  team: ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'],
  worktree: ['create_worktree'],
  workflow: ['workflow'],
  ralph: ['ralph', 'ralph-loop'],
  'ask-user': ['ask_user_question'],
  present: ['present'],
  'action-cards': ['propose_action'],
  'mcp-resources': [
    'list_mcp_resources',
    'list_mcp_resource_templates',
    'read_mcp_resource',
  ],
  subagent: [
    'subagent',
    'subagent_fork',
    'list_subagent_models',
    'list_agents',
    'wait_agent',
    'send_message',
    'interrupt_agent',
  ],
  web: ['web_search', 'web_fetch'],
  office: ['office_render', 'office_convert', 'office_recalculate'],
});

const TOOL_TO_TAG = new Map();
for (const [tag, names] of Object.entries(OFFICIAL_TOOL_TAG_RULES)) {
  for (const name of names) TOOL_TO_TAG.set(name, tag);
}

/**
 * Return the curated official tag for a tool, or null for tools outside the
 * official preinstalled allowlist (notably user-installed plugin tools).
 * @param {string} toolName
 * @returns {string | null}
 */
export function officialToolTag(toolName) {
  if (typeof toolName !== 'string' || !toolName) return null;
  return TOOL_TO_TAG.get(toolName) ?? null;
}
