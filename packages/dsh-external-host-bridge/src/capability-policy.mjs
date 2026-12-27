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
 * Workspace-native tools win over every other match.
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

export function capabilityClass(id) {
  return CLASS_BY_ID.get(id);
}
