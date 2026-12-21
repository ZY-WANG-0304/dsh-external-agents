/**
 * Capability policy for `dsh-external-host-bridge`.
 *
 * DSH's model-facing mechanisms are tools and skills. MCP servers and skills
 * are delivered through the provider's own native mechanisms; the bridge itself
 * only carries DSH-owned host tools over `dsh_host`.
 *
 * The two class switches therefore control provider-native delivery:
 *   - `mcp`: pass DSH MCP server configurations to the provider
 *   - `skills`: pass DSH skill definitions to the provider
 *
 * Pure Node module: no `@deepseek-ai/*` imports.
 */

import { DEFAULT_EXCLUDED_TOOLS, matchesAnyToolPattern } from './tool-filter.mjs';

/** Classes that can be switched per provider or per session. */
export const SESSION_CAPABILITY_CLASS_IDS = Object.freeze(['mcp', 'skills']);

/** Class metadata used by policy resolution and tests. */
export const CAPABILITY_CLASSES = Object.freeze([
  Object.freeze({ id: 'host', kind: 'A', defaultEnabled: true }),
  Object.freeze({ id: 'mcp', kind: 'A', defaultEnabled: true }),
  Object.freeze({ id: 'skills', kind: 'A', defaultEnabled: true }),
  Object.freeze({ id: 'workspace', kind: 'B', defaultEnabled: false }),
]);

const CLASS_BY_ID = new Map(CAPABILITY_CLASSES.map((entry) => [entry.id, entry]));

/** Global plugin-config switches that provide the base value for each class. */
const GLOBAL_SWITCH_BY_CLASS = Object.freeze({
  mcp: 'bridgeMcpTools',
  skills: 'bridgeSkills',
});

/**
 * Classify one DSH tool name for bridge policy.
 * Workspace-native tools win over every other match; skill and MCP tools are
 * identified so the bridge never re-exposes them over `dsh_host`.
 *
 * @param {string} toolName
 * @returns {'host'|'mcp'|'skills'|'workspace'}
 */
export function classifyTool(toolName) {
  if (typeof toolName !== 'string' || !toolName) return 'host';
  if (matchesAnyToolPattern(toolName, DEFAULT_EXCLUDED_TOOLS)) return 'workspace';
  if (toolName === 'skill' || toolName.startsWith('skill_')) return 'skills';
  if (toolName.startsWith('mcp__')) return 'mcp';
  return 'host';
}

/**
 * Resolve the effective policy for provider-native MCP/skill delivery.
 *
 * Precedence (low to high):
 *   1. built-in class default
 *   2. global plugin config (`bridgeMcpTools` / `bridgeSkills`)
 *   3. per-provider settings
 *   4. per-session class override
 *
 * @param {{
 *   config?: Record<string, any>;
 *   providerDefaults?: Record<string, boolean> | null;
 *   sessionOverrides?: Record<string, boolean> | null;
 * }} [input]
 * @returns {Record<string, boolean>}
 */
export function resolveCapabilityPolicy({ config = {}, providerDefaults, sessionOverrides } = {}) {
  const policy = {};
  for (const entry of CAPABILITY_CLASSES) {
    if (entry.id === 'workspace') {
      policy[entry.id] = false;
      continue;
    }
    let enabled = entry.defaultEnabled;
    const globalSwitch = GLOBAL_SWITCH_BY_CLASS[entry.id];
    if (globalSwitch && typeof config?.[globalSwitch] === 'boolean') {
      enabled = config[globalSwitch] !== false;
    }
    if (providerDefaults && typeof providerDefaults[entry.id] === 'boolean') {
      enabled = providerDefaults[entry.id];
    }
    if (sessionOverrides && typeof sessionOverrides[entry.id] === 'boolean') {
      enabled = sessionOverrides[entry.id];
    }
    policy[entry.id] = enabled;
  }
  return policy;
}

/**
 * Normalize a persisted per-session class override object.
 * Unknown class ids and non-boolean values are dropped.
 *
 * @param {any} raw
 * @returns {Record<string, boolean>}
 */
export function normalizeSessionClassOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const next = {};
  for (const id of SESSION_CAPABILITY_CLASS_IDS) {
    if (typeof raw[id] === 'boolean') next[id] = raw[id];
  }
  return next;
}

/**
 * Normalize per-provider delivery defaults. Missing values are omitted; the
 * capability default applies when a provider has no explicit value.
 *
 * @param {any} raw
 * @returns {{ mcp?: boolean; skills?: boolean }}
 */
export function normalizeProviderBridgeDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const next = {};
  for (const id of SESSION_CAPABILITY_CLASS_IDS) {
    if (typeof raw[id] === 'boolean') next[id] = raw[id];
  }
  return next;
}

/**
 * Return the class metadata for one id.
 * @param {string} id
 */
export function capabilityClass(id) {
  return CLASS_BY_ID.get(id);
}

/**
 * Collect tool names whose capability class is disabled. This is retained for
 * callers that still use the class policy to filter schemas; the bridge itself
 * no longer exposes skill/MCP tools over `dsh_host`.
 */
export function collectDisabledClassTools(schemas, policy) {
  if (!Array.isArray(schemas) || !policy) return [];
  const names = [];
  for (const schema of schemas) {
    if (!schema || typeof schema.name !== 'string') continue;
    const cls = classifyTool(schema.name);
    if (cls === 'workspace' || cls === 'host') continue;
    if (policy[cls] === false) names.push(schema.name);
  }
  return names;
}
