/**
 * ExternalAgentsService (`ctx.externalAgents`):
 * Core driver & turn-contributor registry for DSH external coding agents.
 *
 * Responsibilities:
 *   1. `registerDriver(driver)` — binds an `ExternalAgentDriver` (zero `@deepseek-ai/*`
 *      imports required) to the caller's Cordis `ctx.effect`, registers a dedicated
 *      virtual `LlmAdapter` route in `ctx.llm` per driver, manages background model
 *      catalog discovery, and emits `llm/models-updated` when models change.
 *   2. `registerTurnContributor(contributor)` — registers turn preparation hooks
 *      (MCP server injection, extra env vars, prompt prefix) with LIFO cleanup on
 *      turn end or partial failure.
 *   3. Read-only inspection (`listDrivers`, `getDriver`, `getDriverByProvider`,
 *      `isExternalProvider`) + authenticated HTTP endpoint `/api/dsh-external-agents/drivers`
 *      so browser UI components can discover engines and icons dynamically.
 */

import { createBackgroundEventHub } from './background-events.mjs';
import { createHostJobsMirror } from './host-jobs-mirror.mjs';
import { readCliBinding, saveBackgroundTaskRecord } from './binding-store.mjs';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import { LlmAdapter, LlmError, ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  findBinaryExecutable,
  searchPaths,
  spawnJsonLineProcess,
  stopProcess,
} from './runtime-kit.mjs';
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  MAX_HANDOFF_TOKEN_CAP,
  MIN_HANDOFF_TOKEN_CAP,
} from './handoff-budget.mjs';

export const DRIVERS_LIST_PATH = '/api/dsh-external-agents/drivers';
export const DRIVERS_REFRESH_MODELS_PATH = '/api/dsh-external-agents/refresh-models';
export const DRIVERS_CONFIG_PATH = '/api/dsh-external-agents/config';
export const EXTERNAL_AGENTS_CONTRACT_VERSION = 1;
export const SUPPORTED_CONTRACT_VERSIONS = Object.freeze([1]);
export const EXTERNAL_AGENTS_RUNTIME_KIT = Object.freeze({
  searchPaths,
  findBinaryExecutable,
  stopProcess,
  spawnJsonLineProcess,
});

const DEFAULT_CONTEXT_WINDOW = 200000;
const DEFAULT_REFRESH_COOLDOWN_MS = 8000;
const MAX_DISCOVERY_INFLIGHT_MS = 15000;
const MAX_ICON_PAYLOAD_BYTES = 64 * 1024;
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const CONFIG_SCHEMA_VERSION = 2;
const CONFIG_FILE_NAME = 'external-agents.json';

/**
 * Tools that remain visible in the bridge UI but start disabled by default until
 * opted in per preset (Settings) or per session (Harness Bridge popover).
 */
export const DEFAULT_DISABLED_TOOLS = Object.freeze([
  'create_worktree',
  'ralph',
  'ralph-loop',
  'team_task_*',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'web_fetch',
  'web_search',
  'workflow',
]);

/**
 * Built-in per-provider bridge defaults for host context, native MCP/skills, and DSH host tools.
 * A persisted override is stored only when it differs from the default.
 */
export const DEFAULT_BRIDGE_DEFAULTS = Object.freeze({
  hostContext: true,
  historyRecall: true,
  mcp: true,
  skills: true,
  tools: true,
  disabledSkills: Object.freeze([]),
  disabledMcpServers: Object.freeze([]),
  disabledTools: DEFAULT_DISABLED_TOOLS,
});

const BRIDGE_OVERRIDE_FIELDS = Object.freeze({
  bridgeHostContext: 'hostContext',
  bridgeHistoryRecall: 'historyRecall',
  bridgeMcp: 'mcp',
  bridgeSkills: 'skills',
  bridgeTools: 'tools',
});

const BRIDGE_LIST_OVERRIDE_FIELDS = Object.freeze({
  bridgeDisabledSkills: 'disabledSkills',
  bridgeDisabledMcpServers: 'disabledMcpServers',
  bridgeDisabledTools: 'disabledTools',
});

const PRESET_BRIDGE_BOOL_KEYS = Object.freeze(['hostContext', 'historyRecall', 'mcp', 'skills', 'tools']);
const PRESET_BRIDGE_LIST_KEYS = Object.freeze(['disabledSkills', 'disabledMcpServers', 'disabledTools']);

function normalizeStringList(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 512) break;
  }
  out.sort();
  return out;
}

const EXPLICIT_CLASS_OVERRIDE_KEYS = new Set(['mcp', 'skills']);
const EXPLICIT_CLASS_OVERRIDE_FIELDS = new Set(['bridgeMcp', 'bridgeSkills']);

function normalizePresetBridgeOverride(raw, fallbackBase = DEFAULT_BRIDGE_DEFAULTS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const key of PRESET_BRIDGE_BOOL_KEYS) {
    if (typeof raw[key] !== 'boolean') continue;
    if (EXPLICIT_CLASS_OVERRIDE_KEYS.has(key) || raw[key] !== fallbackBase[key]) {
      out[key] = raw[key];
    }
  }
  for (const key of PRESET_BRIDGE_LIST_KEYS) {
    if (!Array.isArray(raw[key])) continue;
    const list = normalizeStringList(raw[key]);
    const baseList = Array.isArray(fallbackBase[key]) ? fallbackBase[key] : [];
    const same = list.length === baseList.length && list.every((v, i) => v === baseList[i]);
    if (key === 'disabledTools' && raw.legacyDynamicDefaults === true) out.legacyDynamicDefaults = true;
    if (!same || (key === 'disabledTools' && Boolean(out.legacyDynamicDefaults) !== Boolean(fallbackBase.legacyDynamicDefaults))) {
      out[key] = list;
    }
  }
  return out;
}

function normalizePresetBridgeMap(raw, fallbackBase = DEFAULT_BRIDGE_DEFAULTS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const byPreset = {};
  for (const [presetId, entry] of Object.entries(raw)) {
    const id = typeof presetId === 'string' ? presetId.trim() : '';
    if (!id) continue;
    const normalized = normalizePresetBridgeOverride(entry, fallbackBase);
    if (Object.keys(normalized).length > 0) {
      byPreset[id] = normalized;
    }
  }
  return Object.keys(byPreset).length > 0 ? byPreset : undefined;
}

/**
 * Sanitize one persisted provider override entry.
 * @param {any} raw
 */
function normalizeProviderOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entry = {};
  if (typeof raw.enabled === 'boolean') entry.enabled = raw.enabled;
  if (typeof raw.binaryPath === 'string') {
    const trimmed = raw.binaryPath.trim();
    if (trimmed.length > 0) entry.binaryPath = trimmed;
  }
  if (typeof raw.exposeUnavailable === 'boolean') {
    entry.exposeUnavailable = raw.exposeUnavailable;
  }
  for (const [field, classId] of Object.entries(BRIDGE_OVERRIDE_FIELDS)) {
    if (typeof raw[field] === 'boolean') {
      if (EXPLICIT_CLASS_OVERRIDE_FIELDS.has(field) || raw[field] !== DEFAULT_BRIDGE_DEFAULTS[classId]) {
        entry[field] = raw[field];
      }
      else delete entry[field];
    }
  }
  for (const field of Object.keys(BRIDGE_LIST_OVERRIDE_FIELDS)) {
    if (Array.isArray(raw[field])) {
      const normalized = normalizeStringList(raw[field]);
      const key = BRIDGE_LIST_OVERRIDE_FIELDS[field];
      const defaultList = DEFAULT_BRIDGE_DEFAULTS[key] || [];
      const same = normalized.length === defaultList.length && normalized.every((v, i) => v === defaultList[i]);
      if (!same) entry[field] = normalized;
      else delete entry[field];
    }
  }
  const baseDefaults = {};
  if (entry.bridgeDisabledTools && raw.legacyDynamicDefaults === true) {
    entry.legacyDynamicDefaults = baseDefaults.legacyDynamicDefaults = true;
  }
  for (const [field, key] of Object.entries(BRIDGE_OVERRIDE_FIELDS)) {
    baseDefaults[key] = typeof entry[field] === 'boolean' ? entry[field] : DEFAULT_BRIDGE_DEFAULTS[key];
  }
  for (const [field, key] of Object.entries(BRIDGE_LIST_OVERRIDE_FIELDS)) {
    baseDefaults[key] = Array.isArray(entry[field]) ? entry[field] : [...DEFAULT_BRIDGE_DEFAULTS[key]];
  }
  const rawByPreset = raw.bridgeByPreset ?? raw.byPreset;
  const byPreset = normalizePresetBridgeMap(rawByPreset, baseDefaults);
  if (byPreset) entry.bridgeByPreset = byPreset;
  return entry;
}

const bundledDriverIds = ['codex', 'claude', 'antigravity'];
const VALID_REPLY_BADGE_PLACEMENTS = new Set([
  'turn-tail',
  'turn-tail-top',
  'assistant-actions',
  'assistant-actions-start',
  'hidden',
]);
export const DEFAULT_DISPLAY_SETTINGS = Object.freeze({
  replyBadgePlacement: 'turn-tail-top',
  useEngineRunningIcon: true,
  showNativeReplyBadge: true,
});
export const DEFAULT_HANDOFF_SETTINGS = Object.freeze({
  maxTokens: DEFAULT_HANDOFF_TOKEN_CAP,
});

function normalizeDisplaySettings(raw) {
  const replyBadgePlacement =
    typeof raw?.replyBadgePlacement === 'string' && VALID_REPLY_BADGE_PLACEMENTS.has(raw.replyBadgePlacement)
      ? raw.replyBadgePlacement
      : DEFAULT_DISPLAY_SETTINGS.replyBadgePlacement;
  const showNativeReplyBadge =
    typeof raw?.showNativeReplyBadge === 'boolean'
      ? raw.showNativeReplyBadge
      : DEFAULT_DISPLAY_SETTINGS.showNativeReplyBadge;
  return { replyBadgePlacement, showNativeReplyBadge, useEngineRunningIcon: raw?.useEngineRunningIcon !== false };
}

function normalizeHandoffSettings(raw) {
  const parsed = Number(raw?.maxTokens);
  const maxTokens =
    Number.isFinite(parsed)
      ? Math.max(MIN_HANDOFF_TOKEN_CAP, Math.min(MAX_HANDOFF_TOKEN_CAP, Math.round(parsed)))
      : DEFAULT_HANDOFF_SETTINGS.maxTokens;
  return { maxTokens };
}

function upgradeLegacyToolList(entry, key, version) {
  if (version !== 1 && !entry?.legacyDynamicDefaults) return;
  if (!Array.isArray(entry?.[key])) return;
  const list = normalizeStringList(entry[key]);
  entry[key] = list;
  if (list.includes('team_task_*')) return;
  const fixedTasks = DEFAULT_DISABLED_TOOLS.filter(name => name.startsWith('team_task_') && name !== 'team_task_*');
  const exceptions = fixedTasks.filter(name => !list.includes(name)).map(name => '!' + name);
  const maxBaseLength = 512 - 1 - fixedTasks.length;
  const base = list.length > maxBaseLength ? list.filter(name => !fixedTasks.includes(name)) : list;
  if (base.length > maxBaseLength) {
    entry.legacyDynamicDefaults = true;
    return;
  }
  entry[key] = [...base, 'team_task_*', ...exceptions];
  delete entry.legacyDynamicDefaults;
}

function readPersistedConfig(filePath) {
  const defaults = {
    providers: {},
    driverOrder: bundledDriverIds,
    display: { ...DEFAULT_DISPLAY_SETTINGS },
    handoff: { ...DEFAULT_HANDOFF_SETTINGS },
  };
  if (!filePath || !existsSync(filePath)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const rawProviders = parsed?.providers ?? {};
    if (typeof rawProviders !== 'object' || Array.isArray(rawProviders)) return defaults;
    const providers = {};
    for (const [driverId, rawEntry] of Object.entries(rawProviders)) {
      if (typeof driverId !== 'string' || !driverId.trim()) continue;
      const version = parsed.version ?? 1;
      upgradeLegacyToolList(rawEntry, 'bridgeDisabledTools', version);
      for (const preset of Object.values(rawEntry?.bridgeByPreset ?? rawEntry?.byPreset ?? {})) {
        upgradeLegacyToolList(preset, 'disabledTools', version);
      }
      const normalized = normalizeProviderOverride(rawEntry);
      if (Object.keys(normalized).length > 0) {
        providers[driverId.trim()] = normalized;
      }
    }
    let driverOrder = bundledDriverIds;
    if (Array.isArray(parsed.driverOrder)) {
      driverOrder = parsed.driverOrder.filter(id => typeof id === 'string' && id.trim());
    } else if (Object.values(rawProviders).some(entry => Number.isSafeInteger(entry?.order))) {
      // Preserve preferences from the numeric-order settings format.
      const oldDefaults = { codex: 10, claude: 20, antigravity: 30, 'yi-agent': 40 };
      const rank = id => Number.isSafeInteger(rawProviders[id]?.order)
        ? rawProviders[id].order : (oldDefaults[id] ?? 100);
      driverOrder = [...new Set([...Object.keys(oldDefaults), ...Object.keys(rawProviders)])]
        .sort((a, b) => rank(a) - rank(b));
    }
    const display = normalizeDisplaySettings(parsed?.display);
    const handoff = normalizeHandoffSettings(parsed?.handoff);
    return { providers, driverOrder, display, handoff };
  } catch {
    return defaults;
  }
}

function writePersistedConfig(filePath, config) {
  if (!filePath) return;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const payload = `${JSON.stringify({ version: CONFIG_SCHEMA_VERSION, ...config }, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, payload, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

export function normalizeIconUrl(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_ICON_PAYLOAD_BYTES) {
    return undefined;
  }
  return SAFE_RASTER_DATA_URL_RE.test(trimmed) ? trimmed : undefined;
}

export function normalizeIconSvg(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_ICON_PAYLOAD_BYTES) {
    return undefined;
  }
  return trimmed.startsWith('<svg') && trimmed.endsWith('</svg>') ? trimmed : undefined;
}

/**
 * Format a human-readable effort display name.
 * @param {string} effort
 */
function formatEffortLabel(effort) {
  const labels = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra High',
    max: 'Max',
    ultra: 'Ultra',
  };
  return labels[effort] || effort;
}

/**
 * Normalize a driver's advertised model list into immutable entries.
 * @param {any[]} rawModels
 * @param {any} driver
 */
function normalizeEfforts(values) {
  return Array.isArray(values)
    ? [...new Set(values.filter((e) => typeof e === 'string' && e.length > 0))]
    : [];
}

function normalizeModalities(values) {
  const list = Array.isArray(values)
    ? [...new Set(values.filter((m) => typeof m === 'string' && m.length > 0))]
    : [];
  return list.length > 0 ? list : ['text'];
}

function normalizeContextWindow(value, fallback = DEFAULT_CONTEXT_WINDOW) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

export function normalizeCapabilities(rawCapabilities) {
  const cap = rawCapabilities && typeof rawCapabilities === 'object' ? rawCapabilities : {};
  return Object.freeze({
    resume: cap.resume !== false,
    fork: Boolean(cap.fork),
    forkAtTurn: Boolean(cap.forkAtTurn),
    steer: Boolean(cap.steer),
    safeNoticeSteer: Boolean(cap.safeNoticeSteer),
    backgroundEvents: Boolean(cap.backgroundEvents),
    mcpServers: Boolean(cap.mcpServers),
    skills: Boolean(cap.skills),
    reasoningEffort: Boolean(cap.reasoningEffort),
    systemPromptAppend: Boolean(cap.systemPromptAppend),
    permissions: Object.freeze(
      Array.isArray(cap.permissions) && cap.permissions.length > 0
        ? [...new Set(cap.permissions.filter((item) => typeof item === 'string' && item.length > 0))]
        : ['default', 'full'],
    ),
    inputModalities: Object.freeze(normalizeModalities(cap.inputModalities)),
  });
}

function areNormalizedModelsEqual(prevModels, nextModels) {
  if (!Array.isArray(prevModels) || !Array.isArray(nextModels)) return false;
  if (prevModels.length !== nextModels.length) return false;
  for (let i = 0; i < prevModels.length; i += 1) {
    const a = prevModels[i];
    const b = nextModels[i];
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.description !== b.description ||
      a.contextWindow !== b.contextWindow ||
      a.defaultReasoningEffort !== b.defaultReasoningEffort
    ) {
      return false;
    }
    if (
      a.reasoningEfforts.length !== b.reasoningEfforts.length ||
      a.reasoningEfforts.some((v, idx) => v !== b.reasoningEfforts[idx])
    ) {
      return false;
    }
    if (
      a.inputModalities.length !== b.inputModalities.length ||
      a.inputModalities.some((v, idx) => v !== b.inputModalities[idx])
    ) {
      return false;
    }
  }
  return true;
}

function normalizeDriverModels(rawModels, driver) {
  const defaultModalities = normalizeModalities(driver.capabilities?.inputModalities);
  const fallbackEfforts = normalizeEfforts(driver.defaultReasoningEfforts);
  const defaultContextWindow = normalizeContextWindow(driver.defaultContextWindow);

  if (!Array.isArray(rawModels)) return [];
  const result = [];
  const seen = new Set();
  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const efforts = Array.isArray(item.reasoningEfforts) ? normalizeEfforts(item.reasoningEfforts) : fallbackEfforts;
    const modalities =
      Array.isArray(item.inputModalities) && item.inputModalities.length > 0
        ? normalizeModalities(item.inputModalities)
        : defaultModalities;
    result.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name ? item.name : item.id,
      description: typeof item.description === 'string' ? item.description : undefined,
      reasoningEfforts: efforts,
      defaultReasoningEffort:
        typeof item.defaultReasoningEffort === 'string' && efforts.includes(item.defaultReasoningEffort)
          ? item.defaultReasoningEffort
          : undefined,
      contextWindow: normalizeContextWindow(item.contextWindow, defaultContextWindow),
      inputModalities: modalities,
    });
  }
  return result;
}

/**
 * Validate an `ExternalAgentDriver` v1 object at registration time.
 * @param {any} driver
 */
export function assertValidDriver(driver) {
  if (driver?.compact !== undefined && typeof driver.compact !== 'function') {
    throw new TypeError('externalAgents.registerDriver: driver.compact must be a function');
  }
  if (!driver || typeof driver !== 'object') {
    throw new TypeError('externalAgents.registerDriver: driver must be an object');
  }
  if (driver.capabilities?.backgroundEvents && typeof driver.subscribeBackgroundEvents !== 'function') {
    throw new TypeError('backgroundEvents requires subscribeBackgroundEvents');
  }
  if (driver.contractVersion !== 1) {
    throw new TypeError(
      `externalAgents.registerDriver: unsupported contractVersion "${String(driver.contractVersion)}" (expected 1)`,
    );
  }
  if (typeof driver.id !== 'string' || driver.id.trim().length === 0) {
    throw new TypeError('externalAgents.registerDriver: driver.id must be a non-empty string');
  }
  if (
    !driver.provider ||
    typeof driver.provider.id !== 'string' ||
    driver.provider.id.trim().length === 0 ||
    typeof driver.provider.displayName !== 'string' ||
    driver.provider.displayName.trim().length === 0
  ) {
    throw new TypeError(
      'externalAgents.registerDriver: driver.provider must provide non-empty id and displayName',
    );
  }
  if (typeof driver.startTurn !== 'function') {
    throw new TypeError('externalAgents.registerDriver: driver.startTurn must be a function');
  }
}

/**
 * Per-driver virtual `LlmAdapter` registered into `ctx.llm`.
 *
 * Metadata methods (`providerInfo`, `listModels`, `resolveModel`) power DSH's native
 * model picker, reasoning effort selector, and session controller. Direct `stream()`
 * calls fail cleanly because turns on these routes execute via `executeExternalCliTurn`.
 */
export class DriverVirtualLlmAdapter extends LlmAdapter {
  /** @param {() => any} getRecord */
  constructor(getRecord) {
    super();
    this.getRecord = getRecord;
  }

  providerInfo(provider) {
    const record = this.getRecord();
    return {
      id: provider,
      name: record?.driver?.provider?.displayName || provider,
    };
  }

  async listModels(provider) {
    const record = this.getRecord();
    if (!record) return [];
    return record.listLlmModels(provider);
  }

  async resolveModel(provider, model) {
    const record = this.getRecord();
    if (!record) return { provider, id: model, name: model };
    return record.resolveLlmModel(provider, model);
  }

  async *stream(options) {
    throw new LlmError(
      `Provider "${options.provider}" is an external coding agent route and must be executed by dsh-hybrid-agent-loop.`,
      'UNSUPPORTED_OPTION',
    );
  }
}

class DriverRecord {
  /**
   * @param {any} driver
   * @param {{ exposeUnavailable?: boolean; discoverOnStart?: boolean; binaryPath?: string }} options
   */
  constructor(driver, options = {}) {
    this.driver = driver;
    this.options = options;
    this.baseBinaryPath = typeof options.binaryPath === 'string' ? options.binaryPath.trim() : '';
    this.baseExposeUnavailable = Boolean(options.exposeUnavailable);
    this.override = {};
    this.providerId = driver.provider.id;
    this.defaultEfforts = normalizeEfforts(driver.defaultReasoningEfforts);
    this.defaultContextWindow = normalizeContextWindow(driver.defaultContextWindow);
    this.defaultModalities = normalizeModalities(driver.capabilities?.inputModalities);
    this.models = normalizeDriverModels(driver.initialModels || [], driver);
    this.stopDiscovery = null;
    this.discoveryInFlight = false;
    this.discoverySeq = 0;
    this.lastDiscoveryAt = 0;
    this.disposeLlm = null;
    this.adapter = null;
    this.disposed = false;
  }

  isEnabled() {
    return this.override.enabled !== false;
  }

  effectiveExposeUnavailable() {
    return typeof this.override.exposeUnavailable === 'boolean'
      ? this.override.exposeUnavailable
      : this.baseExposeUnavailable;
  }

  configuredBinaryPath() {
    return typeof this.override.binaryPath === 'string' && this.override.binaryPath.length > 0
      ? this.override.binaryPath
      : this.baseBinaryPath;
  }

  /**
   * Effective bridge defaults for this provider, with built-in defaults filled in.
   * When `presetId` is supplied, merges that preset's overrides on top of the
   * provider's top-level fallback defaults (backward compatible with flat configs).
   * When omitted, returns the top-level defaults plus `byPreset` (when present).
   * @param {string} [presetId]
   */
  effectiveBridgeDefaults(presetId) {
    const defaults = {};
    for (const [field, classId] of Object.entries(BRIDGE_OVERRIDE_FIELDS)) {
      defaults[classId] = typeof this.override[field] === 'boolean'
        ? this.override[field]
        : DEFAULT_BRIDGE_DEFAULTS[classId];
    }
    for (const [field, key] of Object.entries(BRIDGE_LIST_OVERRIDE_FIELDS)) {
      defaults[key] = Array.isArray(this.override[field])
        ? [...this.override[field]]
        : [...DEFAULT_BRIDGE_DEFAULTS[key]];
    }
    const byPresetMap = this.override.bridgeByPreset;
    if (typeof presetId === 'string' && presetId.trim()) {
      const presetOverride = byPresetMap?.[presetId.trim()];
      if (presetOverride && typeof presetOverride === 'object') {
        for (const key of PRESET_BRIDGE_BOOL_KEYS) {
          if (typeof presetOverride[key] === 'boolean') defaults[key] = presetOverride[key];
        }
        for (const key of PRESET_BRIDGE_LIST_KEYS) {
          if (Array.isArray(presetOverride[key])) defaults[key] = [...presetOverride[key]];
        }
      }
      return defaults;
    }
    if (byPresetMap && typeof byPresetMap === 'object' && Object.keys(byPresetMap).length > 0) {
      const resolvedByPreset = {};
      for (const [pid, presetOverride] of Object.entries(byPresetMap)) {
        const merged = {
          ...defaults,
          disabledSkills: [...defaults.disabledSkills],
          disabledMcpServers: [...defaults.disabledMcpServers],
          disabledTools: [...defaults.disabledTools],
        };
        for (const key of PRESET_BRIDGE_BOOL_KEYS) {
          if (typeof presetOverride[key] === 'boolean') merged[key] = presetOverride[key];
        }
        for (const key of PRESET_BRIDGE_LIST_KEYS) {
          if (Array.isArray(presetOverride[key])) merged[key] = [...presetOverride[key]];
        }
        resolvedByPreset[pid] = merged;
      }
      defaults.byPreset = resolvedByPreset;
    }
    return defaults;
  }

  /**
   * Summary of explicit class-level overrides across provider & presets for Settings UI baseline resolution.
   */
  explicitBridgeClassSummary() {
    const summary = {};
    if (typeof this.override.bridgeMcp === 'boolean') summary.mcp = this.override.bridgeMcp;
    if (typeof this.override.bridgeSkills === 'boolean') summary.skills = this.override.bridgeSkills;
    const byPresetMap = this.override.bridgeByPreset;
    if (byPresetMap && typeof byPresetMap === 'object') {
      const explicitByPreset = {};
      for (const [pid, presetOverride] of Object.entries(byPresetMap)) {
        const presetExplicit = {};
        if (typeof presetOverride?.mcp === 'boolean') presetExplicit.mcp = presetOverride.mcp;
        if (typeof presetOverride?.skills === 'boolean') presetExplicit.skills = presetOverride.skills;
        if (Object.keys(presetExplicit).length > 0) explicitByPreset[pid] = presetExplicit;
      }
      if (Object.keys(explicitByPreset).length > 0) summary.byPreset = explicitByPreset;
    }
    return Object.keys(summary).length > 0 ? summary : undefined;
  }

  /**
   * Return explicit provider/preset overrides for class-level switches (`mcp`, `skills`)
   * so callers can distinguish an explicit `true` from an inherited built-in default.
   * @param {string} [presetId]
   */
  explicitBridgeClassOverrides(presetId) {
    const overrides = {};
    if (typeof this.override.bridgeMcp === 'boolean') overrides.mcp = this.override.bridgeMcp;
    if (typeof this.override.bridgeSkills === 'boolean') overrides.skills = this.override.bridgeSkills;
    if (typeof presetId === 'string' && presetId.trim()) {
      const presetOverride = this.override.bridgeByPreset?.[presetId.trim()];
      if (presetOverride && typeof presetOverride === 'object') {
        if (typeof presetOverride.mcp === 'boolean') overrides.mcp = presetOverride.mcp;
        if (typeof presetOverride.skills === 'boolean') overrides.skills = presetOverride.skills;
      }
    }
    return Object.keys(overrides).length > 0 ? overrides : undefined;
  }

  supportsBinaryPathOverride() {
    return typeof this.driver.setBinaryPath === 'function';
  }

  applyOverride(nextOverride) {
    this.override = normalizeProviderOverride(nextOverride);
    if (this.supportsBinaryPathOverride()) {
      try {
        this.driver.setBinaryPath(this.configuredBinaryPath());
      } catch {}
    }
  }

  isAvailable() {
    if (typeof this.driver.isAvailable === 'function') {
      try {
        return Boolean(this.driver.isAvailable());
      } catch {
        return false;
      }
    }
    return true;
  }

  binaryPath() {
    if (typeof this.driver.getBinaryPath === 'function') {
      try {
        return this.driver.getBinaryPath() ?? null;
      } catch {
        return null;
      }
    }
    return null;
  }

  shouldExposeRoute() {
    if (!this.isEnabled()) return false;
    return this.effectiveExposeUnavailable() || this.isAvailable();
  }

  isRefreshing(now = Date.now()) {
    return Boolean(
      this.discoveryInFlight &&
      this.lastDiscoveryAt > 0 &&
      now - this.lastDiscoveryAt < MAX_DISCOVERY_INFLIGHT_MS,
    );
  }

  updateModels(nextModels) {
    const normalized = normalizeDriverModels(nextModels, this.driver);
    const changed = !areNormalizedModelsEqual(this.models, normalized);
    this.models = normalized;
    return changed;
  }

  listLlmModels(provider) {
    if (!this.isEnabled()) return [];
    const available = this.isAvailable();
    if (!available && !this.effectiveExposeUnavailable()) return [];
    const fallbackName = `${this.driver.provider.displayName} Default`;
    const description =
      typeof this.driver.describeModel === 'function'
        ? this.driver.describeModel({ available })
        : available
          ? `External CLI (${this.driver.id})`
          : `External CLI (${this.driver.id} — not installed)`;
    if (this.models.length === 0) {
      return [
        {
          provider,
          id: 'default',
          name: fallbackName,
          description,
          inputModalities: [...this.defaultModalities],
        },
      ];
    }

    return this.models.map((entry) => ({
      provider,
      id: entry.id,
      name: entry.id === 'default' ? fallbackName : entry.name,
      description: entry.description ?? description,
      inputModalities: entry.inputModalities,
    }));
  }

  resolveLlmModel(provider, modelId) {
    const matched = this.models.find((entry) => entry.id === modelId);
    const efforts = matched
      ? matched.reasoningEfforts
      : this.defaultEfforts;
    const contextWindow = matched?.contextWindow ?? this.defaultContextWindow;
    const inputModalities = matched?.inputModalities ?? [...this.defaultModalities];
    const name =
      modelId === 'default'
        ? `${this.driver.provider.displayName} Default`
        : matched?.name || modelId;

    return {
      provider,
      id: modelId,
      name,
      inputModalities,
      context: { contextWindow },
      ...(efforts.length > 0
        ? {
            reasoning: {
              efforts: efforts.map((effort) => ({
                id: ReasoningEffortId(effort),
                name: formatEffortLabel(effort),
              })),
              ...(matched?.defaultReasoningEffort
                ? { defaultEffort: ReasoningEffortId(matched.defaultReasoningEffort) }
                : {}),
            },
          }
        : {}),
    };
  }

  toPublicSummary() {
    const ui = this.driver.ui && typeof this.driver.ui === 'object' ? this.driver.ui : {};
    const capabilities = normalizeCapabilities(this.driver.capabilities);
    const iconSvg = normalizeIconSvg(ui.iconSvg);
    const iconUrl = normalizeIconUrl(ui.iconUrl);
    return {
      id: this.driver.id,
      providerId: this.providerId,
      displayName: this.driver.provider.displayName,
      shortLabel: typeof ui.shortLabel === 'string' && ui.shortLabel ? ui.shortLabel : this.driver.provider.displayName,
      iconKey: typeof ui.iconKey === 'string' && ui.iconKey ? ui.iconKey : undefined,
      iconSvg,
      iconUrl,
      enabled: this.isEnabled(),
      available: this.isAvailable(),
      binaryPath: this.binaryPath(),
      configuredBinaryPath: this.configuredBinaryPath(),
      supportsBinaryPathOverride: this.supportsBinaryPathOverride(),
      exposeUnavailable: this.effectiveExposeUnavailable(),
      bridgeDefaults: this.effectiveBridgeDefaults(),
      ...(this.explicitBridgeClassSummary()
        ? { bridgeExplicitClassOverrides: this.explicitBridgeClassSummary() }
        : {}),
      hasOverride: Object.keys(this.override || {}).length > 0,
      refreshing: this.isRefreshing(),
      capabilities: {
        resume: capabilities.resume,
        fork: capabilities.fork,
        forkAtTurn: capabilities.forkAtTurn,
        steer: capabilities.steer,
        mcpServers: capabilities.mcpServers,
        skills: capabilities.skills,
        reasoningEffort: capabilities.reasoningEffort,
        systemPromptAppend: capabilities.systemPromptAppend,
        permissions: [...capabilities.permissions],
        inputModalities: [...capabilities.inputModalities],
      },
      models: this.models.map((m) => m.id),
    };
  }
}

export class ExternalAgentsService extends Service {
  static name = 'externalAgents';
  static inject = ['llm'];

  constructor(ctx) {
    super(ctx, 'externalAgents');
    this.contractVersion = EXTERNAL_AGENTS_CONTRACT_VERSION;
    this.supportedContractVersions = SUPPORTED_CONTRACT_VERSIONS;
    this.runtimeKit = EXTERNAL_AGENTS_RUNTIME_KIT;
    /**
     * Keep the host service's own Context explicitly separate from Cordis's
     * caller-shadowed `this.ctx` inside proxied service methods!
     * - `this.ctx` inside `registerDriver` / `registerTurnContributor` is the CALLER's ctx
     *   (so `this.ctx.effect(...)` auto-cleans when the driver/contributor plugin unloads).
     * - `this.hostCtx` is always the `ExternalAgentsService` owner ctx (for host-scoped
     *   emissions and HTTP route registration).
     */
    this.hostCtx = ctx;
    /** @type {Map<string, DriverRecord>} keyed by driver.id */
    this.driversById = new Map();
    /** @type {Map<string, DriverRecord>} keyed by driver.provider.id */
    this.driversByProvider = new Map();
    this.hostJobsMirror = createHostJobsMirror({
      getJobs: () => ctx.get?.('jobs'),
      getOwnerFiber: id => ctx.get?.('agents')?.get?.(id)?.ctx?.fiber,
      warn: (...args) => ctx.logger?.warn?.(...args),
    });
    this.backgroundEvents = createBackgroundEventHub({
      getAgent: (sessionId) => ctx.get?.('agents')?.get?.(sessionId),
      isArchived: (sessionId) => Boolean(ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(sessionId)),
      readBinding: readCliBinding,
      saveTaskRecord: (session, record) => saveBackgroundTaskRecord(session, record),
      onTaskEvent: ({ sessionId, engine, eventType, task, externalSessionId, driver }) => {
        this.hostJobsMirror.observe({
          sessionId,
          engine,
          eventType,
          task,
          suppressHostDelivery: true,
          onCancel: typeof driver?.cancelBackgroundTask === 'function'
            ? (reason) => driver.cancelBackgroundTask(externalSessionId, task.taskId, reason)
            : undefined,
        });
      },
      createMessage: (input) => createUserMessage(input),
      warn: (...args) => ctx.logger?.warn?.(...args),
    });
    ctx.on('agent/disposed', ({ agent }) => {
      if (agent?.id) {
        this.backgroundEvents.disposeSession(agent.id, agent.session);
        this.hostJobsMirror.disposeSession(agent.id);
      }
    });
    ctx.effect(() => () => {
      this.backgroundEvents.disposeAll();
      this.hostJobsMirror.disposeAll();
    }, 'externalAgents: background-events');
    /** @type {Set<any>} */
    this.contributors = new Set();
    this.sessionImporters = new Map();
    this.refreshCooldownMs = DEFAULT_REFRESH_COOLDOWN_MS;
    this.configFilePath = this._resolveConfigFilePath(ctx);
    /** @type {Record<string, { enabled?: boolean; binaryPath?: string; exposeUnavailable?: boolean }>} */
    const config = readPersistedConfig(this.configFilePath);
    this.providerOverrides = config.providers;
    this.displaySettings = config.display;
    this.handoffSettings = config.handoff;
    // Provider settings historically live under DSH home. Keep card moves in
    // their own file so a drag never rewrites another runtime's provider settings.
    const profileDir = ctx.get?.('profileContext')?.dir;
    this.orderFilePath = profileDir && process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH === undefined
      ? join(profileDir, 'state', 'external-agent-order.json')
      : this.configFilePath && this.configFilePath + '.order.json';
    this.driverOrder = this.orderFilePath && existsSync(this.orderFilePath)
      ? readPersistedConfig(this.orderFilePath).driverOrder : config.driverOrder;
    // Topology events fire during registration, before the driver receives its handle.
    // Coalesce them so native routes added later also stay ahead of external routes.
    let queued = false;
    ctx.on('llm/adapters-updated', () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        try {
          this.syncCatalogOrder();
        } finally {
          queued = false;
        }
      });
    });
  }

  _resolveConfigFilePath(ctx) {
    if (typeof process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH === 'string') {
      const explicit = process.env.DSH_EXTERNAL_AGENTS_CONFIG_PATH.trim();
      return explicit || null;
    }
    try {
      const profile = ctx.get?.('profileContext');
      if (profile && typeof profile.home === 'string' && profile.home) {
        return join(profile.home, 'state', CONFIG_FILE_NAME);
      }
    } catch {}
    try {
      const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
      return join(dshHome, 'state', CONFIG_FILE_NAME);
    } catch {
      return null;
    }
  }

  /** Register a history adapter with the lifetime of the calling Cordis plugin. */
  registerSessionImporter(importer) {
    const { contractVersion, providerId, sourceId, displayName, listProjects, listSessions, readSession } = importer ?? {};
    if (contractVersion !== 1 || ![providerId, sourceId, displayName].every(
      (value) => typeof value === 'string' && value.trim().length > 0,
    ) || ![listProjects, listSessions, readSession].every((method) => typeof method === 'function')) {
      throw new TypeError('Invalid external session importer contract');
    }
    const id = JSON.stringify([providerId, sourceId]);
    if (this.sessionImporters.has(id)) throw new Error(`External session source already registered: ${id}`);
    return this.ctx.effect(() => {
      const lifetime = new AbortController();
      this.sessionImporters.set(id, { id, providerId, sourceId, displayName, importer, signal: lifetime.signal });
      return () => {
        this.sessionImporters.delete(id);
        lifetime.abort();
      };
    }, `externalAgents.registerSessionImporter(${id})`);
  }

  listSessionImporters() {
    const drivers = this.listDrivers();
    return Array.from(this.sessionImporters.values(), ({ id, providerId, displayName }) => {
      const driver = drivers.find(item => item.providerId === providerId);
      return { id, displayName, iconKey: driver?.iconKey, iconUrl: driver?.iconUrl, iconSvg: driver?.iconSvg };
    });
  }

  getSessionImporter(id) {
    return this.sessionImporters.get(id);
  }

  async [Service.init]() {
    this.hostCtx.inject(['connection'], (connCtx) => {
      connCtx.connection.fetch.register({
        path: DRIVERS_LIST_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          const drivers = this.listDrivers();
          return Response.json(
            {
              drivers,
              refreshing: drivers.some((d) => d.refreshing),
              display: this.getDisplaySettings(),
              handoff: this.getHandoffSettings(),
            },
            { headers: { 'cache-control': 'no-store' } },
          );
        },
      });
      connCtx.connection.fetch.register({
        path: DRIVERS_REFRESH_MODELS_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let driverId;
          let force = false;
          try {
            const body = await request.json();
            if (typeof body?.driverId === 'string' && body.driverId.trim()) {
              driverId = body.driverId.trim();
            }
            if (body?.force === true) {
              force = true;
            }
          } catch {
            // Empty or non-JSON body refreshes all registered drivers.
          }
          const refreshed = this.refreshDriverModels(driverId, { force });
          const refreshing = this.isRefreshing(driverId);
          return Response.json(
            { refreshed, refreshing },
            { headers: { 'cache-control': 'no-store' } },
          );
        },
      });
      connCtx.connection.fetch.register({
        path: DRIVERS_CONFIG_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            const drivers = this.listDrivers();
            return Response.json(
              {
                drivers,
                refreshing: drivers.some((d) => d.refreshing),
                overrides: this.getProviderOverrides(),
                display: this.getDisplaySettings(),
                handoff: this.getHandoffSettings(),
              },
              { headers: { 'cache-control': 'no-store' } },
            );
          }
          let body;
          try {
            body = await request.json();
          } catch {
            return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return Response.json({ error: 'Request body must be a JSON object' }, { status: 400 });
          }
          if ('display' in body) {
            const rawDisplay = body.display;
            if (!rawDisplay || typeof rawDisplay !== 'object' || Array.isArray(rawDisplay)) {
              return Response.json({ error: 'display must be an object' }, { status: 400 });
            }
            if (
              'replyBadgePlacement' in rawDisplay &&
              (typeof rawDisplay.replyBadgePlacement !== 'string' ||
                !VALID_REPLY_BADGE_PLACEMENTS.has(rawDisplay.replyBadgePlacement))
            ) {
              return Response.json(
                {
                  error:
                    'display.replyBadgePlacement must be one of turn-tail, turn-tail-top, assistant-actions, assistant-actions-start, hidden',
                },
                { status: 400 },
              );
            }
            for (const key of ['showNativeReplyBadge', 'useEngineRunningIcon']) {
              if (key in rawDisplay && typeof rawDisplay[key] !== 'boolean') {
                return Response.json({ error: `display.${key} must be a boolean` }, { status: 400 });
              }
            }
            try {
              const display = this.updateDisplaySettings(rawDisplay);
              return Response.json(
                {
                  display,
                  drivers: this.listDrivers(),
                },
                { headers: { 'cache-control': 'no-store' } },
              );
            } catch (error) {
              return Response.json(
                { error: error instanceof Error ? error.message : String(error) },
                { status: 500 },
              );
            }
          }
          if ('handoff' in body) {
            const rawHandoff = body.handoff;
            if (!rawHandoff || typeof rawHandoff !== 'object' || Array.isArray(rawHandoff)) {
              return Response.json({ error: 'handoff must be an object' }, { status: 400 });
            }
            if (
              !('maxTokens' in rawHandoff) ||
              typeof rawHandoff.maxTokens !== 'number' ||
              !Number.isInteger(rawHandoff.maxTokens) ||
              rawHandoff.maxTokens < MIN_HANDOFF_TOKEN_CAP ||
              rawHandoff.maxTokens > MAX_HANDOFF_TOKEN_CAP
            ) {
              return Response.json(
                {
                  error: `handoff.maxTokens must be an integer between ${MIN_HANDOFF_TOKEN_CAP} and ${MAX_HANDOFF_TOKEN_CAP}`,
                },
                { status: 400 },
              );
            }
            try {
              const handoff = this.updateHandoffSettings(rawHandoff);
              return Response.json(
                {
                  handoff,
                  drivers: this.listDrivers(),
                },
                { headers: { 'cache-control': 'no-store' } },
              );
            } catch (error) {
              return Response.json(
                { error: error instanceof Error ? error.message : String(error) },
                { status: 500 },
              );
            }
          }
          const driverId = typeof body?.driverId === 'string' ? body.driverId.trim() : '';
          if (!driverId) {
            return Response.json({ error: 'driverId is required' }, { status: 400 });
          }
          const record = this.driversById.get(driverId);
          if (!record) {
            return Response.json({ error: `Unknown driver "${driverId}"` }, { status: 404 });
          }
          if ('move' in body) {
            const { targetId, position } = body.move ?? {};
            if (!this.driversById.has(targetId) || !['before', 'after'].includes(position)) {
              return Response.json({ error: 'Invalid reorder target or position' }, { status: 400 });
            }
            try {
              this.moveDriver(driverId, targetId, position);
              return Response.json({ drivers: this.listDrivers() });
            } catch (error) {
              return Response.json({ error: String(error) }, { status: 500 });
            }
          }
          const patch = {};
          if ('reset' in body) {
            if (typeof body.reset !== 'boolean') {
              return Response.json({ error: 'reset must be a boolean' }, { status: 400 });
            }
            patch.reset = body.reset;
          }
          if ('enabled' in body) {
            if (typeof body.enabled !== 'boolean') {
              return Response.json({ error: 'enabled must be a boolean' }, { status: 400 });
            }
            patch.enabled = body.enabled;
          }
          if ('binaryPath' in body) {
            if (typeof body.binaryPath !== 'string') {
              return Response.json({ error: 'binaryPath must be a string' }, { status: 400 });
            }
            if (!record.supportsBinaryPathOverride()) {
              return Response.json(
                { error: `Driver "${driverId}" does not support binaryPath override` },
                { status: 400 },
              );
            }
            patch.binaryPath = body.binaryPath;
          }
          if ('exposeUnavailable' in body) {
            if (typeof body.exposeUnavailable !== 'boolean') {
              return Response.json({ error: 'exposeUnavailable must be a boolean' }, { status: 400 });
            }
            patch.exposeUnavailable = body.exposeUnavailable;
          }
          for (const field of Object.keys(BRIDGE_OVERRIDE_FIELDS)) {
            if (!(field in body)) continue;
            if (typeof body[field] !== 'boolean') {
              return Response.json({ error: `${field} must be a boolean` }, { status: 400 });
            }
            patch[field] = body[field];
          }
          for (const field of Object.keys(BRIDGE_LIST_OVERRIDE_FIELDS)) {
            if (!(field in body)) continue;
            if (
              !Array.isArray(body[field]) ||
              body[field].length > 512 ||
              body[field].some((item) => typeof item !== 'string')
            ) {
              return Response.json(
                { error: `${field} must be an array of strings (max 512 items)` },
                { status: 400 },
              );
            }
            patch[field] = body[field];
          }
          if ('bridgeByPreset' in body) {
            if (!body.bridgeByPreset || typeof body.bridgeByPreset !== 'object' || Array.isArray(body.bridgeByPreset)) {
              return Response.json({ error: 'bridgeByPreset must be an object keyed by presetId' }, { status: 400 });
            }
            for (const [presetId, entry] of Object.entries(body.bridgeByPreset)) {
              if (!presetId.trim()) {
                return Response.json({ error: 'bridgeByPreset keys must be non-empty strings' }, { status: 400 });
              }
              if (entry === null) continue;
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return Response.json({ error: `bridgeByPreset.${presetId} must be an object or null` }, { status: 400 });
              }
              for (const key of PRESET_BRIDGE_BOOL_KEYS) {
                if (key in entry && entry[key] !== null && typeof entry[key] !== 'boolean') {
                  return Response.json({ error: `bridgeByPreset.${presetId}.${key} must be a boolean or null` }, { status: 400 });
                }
              }
              for (const key of PRESET_BRIDGE_LIST_KEYS) {
                if (key in entry && entry[key] !== null) {
                  if (!Array.isArray(entry[key]) || entry[key].length > 512 || entry[key].some((v) => typeof v !== 'string')) {
                    return Response.json(
                      { error: `bridgeByPreset.${presetId}.${key} must be an array of strings (max 512 items) or null` },
                      { status: 400 },
                    );
                  }
                }
              }
            }
            patch.bridgeByPreset = body.bridgeByPreset;
          }
          try {
            const updated = this.updateDriverConfig(driverId, patch);
            const drivers = this.listDrivers();
            return Response.json(
              {
                driver: updated,
                drivers,
                refreshing: drivers.some((d) => d.refreshing),
              },
              { headers: { 'cache-control': 'no-store' } },
            );
          } catch (error) {
            return Response.json(
              { error: error instanceof Error ? error.message : String(error) },
              { status: 500 },
            );
          }
        },
      });
    });
  }

  syncCatalogOrder() {
    const ordered = this.orderedDriverRecords().filter(record => record.disposeLlm);
    if (!ordered.length) return;
    const catalog = this.hostCtx.llm.listProviders();
    // replace() atomically moves an existing route to the end of the host catalog.
    // Keep the longest prefix already following the last native provider.
    let kept = 0;
    for (const provider of catalog) {
      if (!this.driversByProvider.has(provider.id)) kept = 0;
      else if (provider.id === ordered[kept]?.providerId) kept++;
    }
    for (const record of ordered.slice(kept)) {
      record.disposeLlm.replace([record.providerId]);
    }
  }

  getProviderOverrides() {
    return structuredClone(this.providerOverrides);
  }

  /**
   * Effective bridge defaults for one provider route (used by the host bridge).
   * @param {string | undefined} providerId
   * @param {string | undefined} [presetId]
   */
  getBridgeDefaults(providerId, presetId) {
    if (typeof providerId !== 'string' || !providerId) return undefined;
    const record = this.driversByProvider.get(providerId);
    if (!record) return undefined;
    const defaults = record.effectiveBridgeDefaults(presetId);
    const preset = record.override.bridgeByPreset?.[presetId];
    const source = Array.isArray(preset?.disabledTools) ? preset : record.override;
    if (source.legacyDynamicDefaults) defaults.legacyDynamicDefaults = true;
    return defaults;
  }

  /**
   * Read explicit class-level bridge overrides (`mcp`, `skills`) configured for `providerId` / `presetId`.
   * @param {string | undefined} providerId
   * @param {string | undefined} [presetId]
   */
  getExplicitBridgeClassOverrides(providerId, presetId) {
    if (typeof providerId !== 'string' || !providerId) return undefined;
    return this.driversByProvider.get(providerId)?.explicitBridgeClassOverrides(presetId);
  }

  /**
   * Synchronize a driver's virtual LLM adapter route with its current enabled / availability state.
   * @param {DriverRecord} record
   */
  _syncDriverRoute(record) {
    if (!record || record.disposed) return false;
    const shouldExpose = record.shouldExposeRoute();
    if (shouldExpose && !record.disposeLlm && record.adapter) {
      record.disposeLlm = this.hostCtx.llm.registerAdapter([record.providerId], record.adapter);
      return true;
    }
    if (!shouldExpose && record.disposeLlm) {
      const disposeLlm = record.disposeLlm;
      record.disposeLlm = null;
      try { disposeLlm(); } catch {}
      return true;
    }
    return false;
  }

  getDisplaySettings() {
    return { ...this.displaySettings };
  }

  updateDisplaySettings(patch = {}) {
    const next = normalizeDisplaySettings({
      ...this.displaySettings,
      ...patch,
    });
    const stored = this.configFilePath
      ? readPersistedConfig(this.configFilePath)
      : {
          providers: this.providerOverrides,
          driverOrder: this.driverOrder,
          display: this.displaySettings,
          handoff: this.handoffSettings,
        };
    writePersistedConfig(this.configFilePath, { ...stored, display: next });
    this.displaySettings = next;
    this.hostCtx.emit('external-agent/driver-changed', {
      action: 'display-updated',
      display: next,
    });
    return this.getDisplaySettings();
  }

  getHandoffSettings() {
    return { ...this.handoffSettings };
  }

  updateHandoffSettings(patch = {}) {
    const next = normalizeHandoffSettings({
      ...this.handoffSettings,
      ...patch,
    });
    const stored = this.configFilePath
      ? readPersistedConfig(this.configFilePath)
      : {
          providers: this.providerOverrides,
          driverOrder: this.driverOrder,
          display: this.displaySettings,
          handoff: this.handoffSettings,
        };
    writePersistedConfig(this.configFilePath, { ...stored, handoff: next });
    this.handoffSettings = next;
    this.hostCtx.emit('external-agent/driver-changed', {
      action: 'handoff-updated',
      handoff: next,
    });
    return this.getHandoffSettings();
  }

  /**
   * Update persisted runtime settings for one registered driver and apply them live.
   *
   * @param {string} driverId
   * @param {{ enabled?: boolean; binaryPath?: string; exposeUnavailable?: boolean; bridgeMcp?: boolean; bridgeSkills?: boolean }} patch
   */
  updateDriverConfig(driverId, patch = {}) {
    const record = this.driversById.get(driverId);
    if (!record || record.disposed) {
      throw new Error(`externalAgents: unknown driver "${driverId}"`);
    }
    const prevBinaryPath = record.configuredBinaryPath();
    const prevEnabled = record.isEnabled();
    const stored = this.configFilePath ? readPersistedConfig(this.configFilePath)
      : {
          providers: this.providerOverrides,
          driverOrder: this.driverOrder,
          display: this.displaySettings,
          handoff: this.handoffSettings,
        };
    const current =
      patch.reset === true ? {} : normalizeProviderOverride({ ...stored.providers[driverId] });

    if (patch.reset !== true) {
      if (typeof patch.enabled === 'boolean') {
        if (patch.enabled) delete current.enabled;
        else current.enabled = false;
      }
      if (typeof patch.binaryPath === 'string') {
        if (!record.supportsBinaryPathOverride()) {
          throw new Error(`externalAgents: driver "${driverId}" does not support binaryPath override`);
        }
        const trimmed = patch.binaryPath.trim();
        if (!trimmed || trimmed === record.baseBinaryPath) delete current.binaryPath;
        else current.binaryPath = trimmed;
      }
      if (typeof patch.exposeUnavailable === 'boolean') {
        if (patch.exposeUnavailable === record.baseExposeUnavailable) delete current.exposeUnavailable;
        else current.exposeUnavailable = patch.exposeUnavailable;
      }
      for (const [field, classId] of Object.entries(BRIDGE_OVERRIDE_FIELDS)) {
        if (typeof patch[field] !== 'boolean') continue;
        if (!EXPLICIT_CLASS_OVERRIDE_FIELDS.has(field) && patch[field] === DEFAULT_BRIDGE_DEFAULTS[classId]) delete current[field];
        else current[field] = patch[field];
      }
      for (const field of Object.keys(BRIDGE_LIST_OVERRIDE_FIELDS)) {
        if (!Array.isArray(patch[field])) continue;
        if (field === 'bridgeDisabledTools') delete current.legacyDynamicDefaults;
        const normalized = normalizeStringList(patch[field]);
        const key = BRIDGE_LIST_OVERRIDE_FIELDS[field];
        const defaultList = DEFAULT_BRIDGE_DEFAULTS[key] || [];
        const same = normalized.length === defaultList.length && normalized.every((v, i) => v === defaultList[i]);
        if (same) delete current[field];
        else current[field] = normalized;
      }
      if (patch.bridgeByPreset && typeof patch.bridgeByPreset === 'object' && !Array.isArray(patch.bridgeByPreset)) {
        const baseDefaults = { legacyDynamicDefaults: current.legacyDynamicDefaults };
        for (const [field, key] of Object.entries(BRIDGE_OVERRIDE_FIELDS)) {
          baseDefaults[key] = typeof current[field] === 'boolean' ? current[field] : DEFAULT_BRIDGE_DEFAULTS[key];
        }
        for (const [field, key] of Object.entries(BRIDGE_LIST_OVERRIDE_FIELDS)) {
          baseDefaults[key] = Array.isArray(current[field]) ? current[field] : [...DEFAULT_BRIDGE_DEFAULTS[key]];
        }
        const nextByPreset = { ...(current.bridgeByPreset || {}) };
        for (const [rawId, entry] of Object.entries(patch.bridgeByPreset)) {
          const presetId = typeof rawId === 'string' ? rawId.trim() : '';
          if (!presetId) continue;
          if (entry === null) {
            delete nextByPreset[presetId];
            continue;
          }
          const merged = { ...(nextByPreset[presetId] || {}), ...entry };
          if ('disabledTools' in entry) delete merged.legacyDynamicDefaults;
          for (const [k, v] of Object.entries(entry)) {
            if (v === null) delete merged[k];
          }
          const normalizedEntry = normalizePresetBridgeOverride(merged, baseDefaults);
          if (Object.keys(normalizedEntry).length > 0) nextByPreset[presetId] = normalizedEntry;
          else delete nextByPreset[presetId];
        }
        if (Object.keys(nextByPreset).length > 0) current.bridgeByPreset = nextByPreset;
        else delete current.bridgeByPreset;
      }
    }

    const nextOverrides = { ...stored.providers };
    if (Object.keys(current).length > 0) {
      nextOverrides[driverId] = current;
    } else {
      delete nextOverrides[driverId];
    }

    writePersistedConfig(this.configFilePath, { ...stored, providers: nextOverrides });
    this.providerOverrides = nextOverrides;
    record.applyOverride(current);

    const binaryChanged = prevBinaryPath !== record.configuredBinaryPath();
    const reEnabled = !prevEnabled && record.isEnabled();

    if (!record.isEnabled() || binaryChanged) {
      if (record.stopDiscovery) {
        try { record.stopDiscovery(); } catch {}
        record.stopDiscovery = null;
      }
      record.discoverySeq += 1;
      record.discoveryInFlight = false;
    }
    if (binaryChanged && !record.isAvailable()) {
      record.models = normalizeDriverModels(record.driver.initialModels || [], record.driver);
    }

    const routeToggled = this._syncDriverRoute(record);
    this.syncCatalogOrder();

    if (record.isEnabled() && record.isAvailable() && (binaryChanged || reEnabled)) {
      this._startDiscovery(record);
    } else if (!routeToggled && record.disposeLlm) {
      this.hostCtx.emit('llm/models-updated', record.providerId);
    }

    this.hostCtx.emit('external-agent/driver-changed', {
      action: 'config-updated',
      driverId,
      providerId: record.providerId,
    });

    return record.toPublicSummary();
  }
  /**
   * Whether one driver or any registered driver currently has an active in-flight
   * model discovery probe.
   *
   * @param {string} [driverId]
   * @returns {boolean}
   */
  isRefreshing(driverId) {
    const now = Date.now();
    if (driverId) {
      const record = this.driversById.get(driverId);
      return Boolean(record && record.isRefreshing(now));
    }
    for (const record of this.driversById.values()) {
      if (record.isRefreshing(now)) return true;
    }
    return false;
  }

  /**
   * Re-trigger `discoverModels()` for one driver or all registered drivers.
   * By default, skips drivers that already have an in-flight probe or were refreshed
   * within `refreshCooldownMs`. Pass `{ force: true }` to bypass cooldown and restart
   * any in-flight probe.
   *
   * @param {string} [driverId]
   * @param {{ force?: boolean; cooldownMs?: number }} [options]
   * @returns {string[]} driver IDs whose discovery was triggered
   */
  refreshDriverModels(driverId, options = {}) {
    const force = Boolean(options?.force);
    const cooldownMs =
      typeof options?.cooldownMs === 'number' && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
        ? options.cooldownMs
        : this.refreshCooldownMs;
    const now = Date.now();
    const targets = driverId
      ? [this.driversById.get(driverId)].filter(Boolean)
      : [...this.driversById.values()];
    const refreshed = [];
    for (const record of targets) {
      if (!force) {
        if (record.isRefreshing(now)) {
          continue;
        }
        if (record.lastDiscoveryAt > 0 && now - record.lastDiscoveryAt < cooldownMs) continue;
      }
      if (this._startDiscovery(record, now)) {
        refreshed.push(record.driver.id);
      }
    }
    return refreshed;
  }

  /**
   * @param {DriverRecord} record
   * @param {number} [now]
   * @returns {boolean}
   */
  _startDiscovery(record, now = Date.now()) {
    if (!record || record.disposed) return false;
    if (!record.isEnabled()) return false;
    const { driver, providerId } = record;
    if (typeof driver.discoverModels !== 'function') return false;
    if (!record.isAvailable()) return false;
    if (record.stopDiscovery) {
      try { record.stopDiscovery(); } catch {}
      record.stopDiscovery = null;
    }
    const seq = ++record.discoverySeq;
    record.discoveryInFlight = true;
    record.lastDiscoveryAt = now;
    const hostCtx = this.hostCtx;
    let inSyncCall = true;
    let settled = false;
    const settle = () => {
      if (settled || record.discoverySeq !== seq) return;
      settled = true;
      record.discoveryInFlight = false;
    };
    const notifyComplete = (changed) => {
      hostCtx.emit('external-agent/driver-changed', {
        action: changed ? 'models-updated' : 'models-refreshed',
        changed: Boolean(changed),
        driverId: driver.id,
        providerId,
      });
    };
    let sawAsyncUpdate = false;
    try {
      const stop = driver.discoverModels({
        onUpdate: (nextModels) => {
          if (record.disposed || record.discoverySeq !== seq) return;
          if (!inSyncCall) {
            sawAsyncUpdate = true;
            settle();
          }
          const changed = record.updateModels(nextModels);
          let adapterRegistered = false;
          if (!record.disposeLlm && record.shouldExposeRoute() && record.adapter) {
            try {
              record.disposeLlm = hostCtx.llm.registerAdapter([providerId], record.adapter);
              adapterRegistered = true;
            } catch (error) {
              hostCtx.logger?.warn(`externalAgents: registerAdapter failed for "${driver.id}":`, error);
            }
          } else if (record.disposeLlm && changed) {
            hostCtx.emit('llm/models-updated', providerId);
          }
          notifyComplete(changed || adapterRegistered);
        },
        onDone: () => {
          if (record.disposed || record.discoverySeq !== seq) return;
          const wasSettled = settled;
          settle();
          if (!wasSettled && !sawAsyncUpdate) {
            notifyComplete(false);
          }
        },
      });
      inSyncCall = false;
      if (typeof stop === 'function') {
        if (record.disposed || record.discoverySeq !== seq) {
          settle();
          try { stop(); } catch {}
        } else {
          record.stopDiscovery = stop;
        }
      } else {
        settle();
      }
      return true;
    } catch (error) {
      inSyncCall = false;
      settle();
      hostCtx.logger?.warn(`externalAgents: discoverModels failed for "${driver.id}":`, error);
      return false;
    }
  }

  /**
   * Register an external coding agent driver. Lifecycle is bound to the calling
   * plugin's Cordis `ctx.effect`, so unloading or HMR-reloading the driver plugin
   * automatically stops discovery, unregisters its `ctx.llm` route, and emits
   * `llm/adapters-updated`.
   *
   * @param {any} driver - ExternalAgentDriver v1 object
   * @param {{ exposeUnavailable?: boolean; discoverOnStart?: boolean }} [options]
   * @returns {() => void} disposer function
   */
  registerDriver(driver, options = {}) {
    assertValidDriver(driver);
    const callerCtx = this.ctx;
    const driverId = driver.id;
    const providerId = driver.provider.id;

    if (this.driversById.has(driverId)) {
      throw new Error(`externalAgents: driver "${driverId}" is already registered`);
    }
    if (this.driversByProvider.has(providerId)) {
      throw new Error(`externalAgents: provider route "${providerId}" is already registered`);
    }

    const record = new DriverRecord(driver, {
      exposeUnavailable: Boolean(options.exposeUnavailable),
      discoverOnStart: options.discoverOnStart !== false,
      binaryPath: typeof options.binaryPath === 'string' ? options.binaryPath : '',
    });
    record.applyOverride(this.providerOverrides[driverId]);

    const hostCtx = this.hostCtx;
    const adapter = new DriverVirtualLlmAdapter(() => (record.disposed ? null : record));
    record.adapter = adapter;

    const dispose = callerCtx.effect(() => {
      let registered = false;
      const cleanupRecord = () => {
        if (record.disposed) return;
        record.disposed = true;
        if (record.stopDiscovery) {
          try { record.stopDiscovery(); } catch {}
          record.stopDiscovery = null;
        }
        record.discoverySeq += 1;
        record.discoveryInFlight = false;
        if (record.disposeLlm) {
          try { record.disposeLlm(); } catch {}
          record.disposeLlm = null;
        }
        if (this.driversById.get(driverId) === record) {
          this.driversById.delete(driverId);
        }
        if (this.driversByProvider.get(providerId) === record) {
          this.driversByProvider.delete(providerId);
        }
        this.backgroundEvents.disposeDriver(driverId);
        this.hostJobsMirror.disposeDriver(driverId);
        if (registered) {
          hostCtx.emit('external-agent/driver-changed', {
            action: 'unregistered',
            driverId,
            providerId,
          });
        }
      };

      this.driversById.set(driverId, record);
      this.driversByProvider.set(providerId, record);

      try {
        if (record.shouldExposeRoute()) {
          record.disposeLlm = hostCtx.llm.registerAdapter([providerId], adapter);
        }
      } catch (error) {
        cleanupRecord();
        throw error;
      }

      registered = true;
      hostCtx.emit('external-agent/driver-changed', {
        action: 'registered',
        driverId,
        providerId,
      });

      if (!record.disposed && record.options.discoverOnStart && record.isEnabled()) {
        this._startDiscovery(record);
      }

      return cleanupRecord;
    }, `externalAgents.registerDriver(${driverId})`);

    return () => {
      void dispose();
    };
  }

  /**
   * Register a TurnContributor that can inject MCP servers, env variables, or prompt
   * prefixes before an external CLI turn executes, with guaranteed LIFO cleanup.
   * Bound to the calling plugin's Cordis `ctx.effect`.
   *
   * @param {{ id?: string; prepare: (turnContext: any) => Promise<(() => void | Promise<void>) | void> | (() => void | Promise<void>) | void }} contributor
   * @returns {() => void}
   */
  registerTurnContributor(contributor) {
    if (!contributor || typeof contributor.prepare !== 'function') {
      throw new TypeError('externalAgents.registerTurnContributor: contributor.prepare must be a function');
    }
    const callerCtx = this.ctx;
    const label = contributor.id || 'anonymous';
    const dispose = callerCtx.effect(() => {
      this.contributors.add(contributor);
      return () => {
        this.contributors.delete(contributor);
      };
    }, `externalAgents.registerTurnContributor(${label})`);
    return () => {
      void dispose();
    };
  }

  // A plugin may re-register the same driver object during an old invocation.
  captureDriverRegistration(driver) {
    const record = this.driversById.get(driver.id);
    return () => record?.driver === driver && this.driversById.get(driver.id) === record;
  }

  subscribeBackgroundEvents(sessionId, driver, externalSessionId) {
    return this.backgroundEvents.ensureSubscribed(sessionId, driver, externalSessionId);
  }

  mirrorBackgroundTask(params) {
    return this.hostJobsMirror.observe(params);
  }

  /**
   * Run all registered TurnContributors in registration order, collecting MCP servers,
   * extra env vars, system prompt appends, and prompt prefixes. If any contributor throws,
   * previously acquired cleanups are executed in reverse (LIFO) order before rethrowing.
   *
   * @param {{ sessionId: string; driver: any; permission: string; cwd: string; signal: AbortSignal; isResuming?: boolean; agentPresetId?: string | null; planMode?: boolean }} info
   */
  async prepareTurnContributions(info) {
    /** @type {Record<string, any>} */
    const mcpServers = {};
    /** @type {Array<any>} */
    const skills = [];
    /** @type {Record<string, string>} */
    const env = {};
    /** @type {string[]} */
    const promptPrefixes = [];
    /** @type {string[]} */
    const systemPromptAppends = [];
    /** @type {Array<() => void | Promise<void>>} */
    const cleanups = [];

    const capabilities = normalizeCapabilities(info.driver?.capabilities);

    const turnContext = Object.freeze({
      sessionId: String(info.sessionId),
      cwd: String(info.cwd),
      permission: info.permission,
      isResuming: Boolean(info.isResuming),
      agentPresetId: typeof info.agentPresetId === 'string' && info.agentPresetId ? info.agentPresetId : null,
      planMode: Boolean(info.planMode),
      driverId: String(info.driver?.id || ''),
      providerId: String(info.driver?.provider?.id || ''),
      capabilities,
      signal: info.signal,
      addMcpServer(name, serverConfig) {
        if (typeof name !== 'string' || !name) {
          throw new TypeError('addMcpServer: name must be a non-empty string');
        }
        if (!serverConfig || typeof serverConfig !== 'object') {
          throw new TypeError('addMcpServer: serverConfig must be an object');
        }
        const transport = serverConfig.transport === 'streamable-http' ? 'streamable-http' : 'stdio';
        if (transport === 'stdio') {
          if (typeof serverConfig.command !== 'string' || !serverConfig.command) {
            throw new TypeError('addMcpServer: stdio serverConfig.command must be a non-empty string');
          }
          mcpServers[name] = {
            transport: 'stdio',
            command: serverConfig.command,
            args: Array.isArray(serverConfig.args) ? [...serverConfig.args] : [],
            env: serverConfig.env && typeof serverConfig.env === 'object' ? { ...serverConfig.env } : {},
            ...(typeof serverConfig.cwd === 'string' && serverConfig.cwd
              ? { cwd: serverConfig.cwd }
              : {}),
          };
        } else {
          if (typeof serverConfig.url !== 'string' || !serverConfig.url) {
            throw new TypeError('addMcpServer: streamable-http serverConfig.url must be a non-empty string');
          }
          mcpServers[name] = {
            transport: 'streamable-http',
            url: serverConfig.url,
            headers:
              serverConfig.headers && typeof serverConfig.headers === 'object'
                ? { ...serverConfig.headers }
                : {},
          };
        }
      },
      addSkill(skill) {
        if (!skill || typeof skill !== 'object') {
          throw new TypeError('addSkill: skill must be an object');
        }
        if (typeof skill.name !== 'string' || !skill.name) {
          throw new TypeError('addSkill: skill.name must be a non-empty string');
        }
        if (typeof skill.content !== 'string') {
          throw new TypeError('addSkill: skill.content must be a string');
        }
        const normalized = {
          name: skill.name,
          description: typeof skill.description === 'string' ? skill.description : '',
          content: skill.content,
          ...(typeof skill.whenToUse === 'string' && skill.whenToUse
            ? { whenToUse: skill.whenToUse }
            : {}),
          ...(typeof skill.provider === 'string' && skill.provider ? { provider: skill.provider } : {}),
          ...(typeof skill.source === 'string' && skill.source ? { source: skill.source } : {}),
          ...(skill.resourceBase && typeof skill.resourceBase === 'object'
            ? { resourceBase: skill.resourceBase }
            : {}),
        };
        skills.push(normalized);
      },
      addEnv(key, value) {
        if (typeof key !== 'string' || !key) return;
        env[key] = String(value);
      },
      prependPrompt(text) {
        if (typeof text === 'string' && text.trim().length > 0) {
          promptPrefixes.push(text.trim());
        }
      },
      appendSystemPrompt(text) {
        if (typeof text === 'string' && text.trim().length > 0) {
          systemPromptAppends.push(text.trim());
        }
      },
    });

    const runCleanups = async () => {
      for (let idx = cleanups.length - 1; idx >= 0; idx -= 1) {
        try {
          await cleanups[idx]();
        } catch (cleanupError) {
          this.hostCtx.logger?.warn('externalAgents: turn contributor cleanup failed:', cleanupError);
        }
      }
    };

    try {
      for (const contributor of [...this.contributors]) {
        const cleanup = await contributor.prepare(turnContext);
        if (typeof cleanup === 'function') {
          cleanups.push(cleanup);
        }
      }
    } catch (error) {
      await runCleanups();
      throw error;
    }

    return {
      mcpServers,
      skills,
      env,
      promptPrefixes,
      systemPromptAppends,
      cleanup: runCleanups,
    };
  }

  orderedDriverRecords() {
    const ids = new Set([...this.driverOrder, ...this.driversById.keys()]);
    return [...ids].map(id => this.driversById.get(id)).filter(Boolean);
  }

  moveDriver(driverId, targetId, position) {
    if (driverId === targetId) return;
    const ids = new Set([...this.driverOrder, ...this.driversById.keys()]);
    ids.delete(driverId);
    const next = [...ids];
    next.splice(next.indexOf(targetId) + (position === 'after' ? 1 : 0), 0, driverId);
    writePersistedConfig(this.orderFilePath, { driverOrder: next });
    this.driverOrder = next;
    this.syncCatalogOrder();
    this.hostCtx.emit('external-agent/driver-changed', { action: 'reordered', driverId,
      providerId: this.driversById.get(driverId).providerId });
  }

  /** @returns {Array<ReturnType<DriverRecord['toPublicSummary']>>} */
  listDrivers() {
    const sourceIdByProvider = new Map();
    for (const entry of this.sessionImporters.values()) {
      if (entry?.providerId && !sourceIdByProvider.has(entry.providerId)) {
        sourceIdByProvider.set(entry.providerId, entry.id);
      }
    }
    return this.orderedDriverRecords().map(record => ({
      ...record.toPublicSummary(),
      sessionImportSourceId: sourceIdByProvider.get(record.providerId) || null,
    }));
  }

  /** @param {string} id */
  getDriver(id) {
    return this.driversById.get(id)?.driver;
  }

  /** @param {string | undefined} providerId */
  getDriverByProvider(providerId) {
    if (!providerId) return undefined;
    return this.driversByProvider.get(providerId)?.driver;
  }

  /** @param {string | undefined} providerId */
  isExternalProvider(providerId) {
    return Boolean(providerId && this.driversByProvider.has(providerId));
  }

  /**
   * Resolve model metadata for a registered external driver route.
   * @param {string} providerId
   * @param {string} modelId
   */
  resolveModel(providerId, modelId) {
    const record = this.driversByProvider.get(providerId);
    if (!record) return { provider: providerId, id: modelId, name: modelId };
    return record.resolveLlmModel(providerId, modelId);
  }
}

export default ExternalAgentsService;
