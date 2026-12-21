/**
 * Cordis service plugin `dsh-external-host-bridge`:
 * Bridges DSH host tools into external coding agents via a per-turn,
 * secret-authenticated local MCP server (`dsh_host`), executes calls through DSH's
 * native `ctx.tools.execute` pipeline, and injects concise, incremental
 * `<dsh-host-environment>` context. DSH skills and MCP server configs are handed to
 * the driver for provider-native delivery and are not exposed as bridged tools.
 *
 * Registers itself as a `TurnContributor` on `ctx.externalAgents` whenever mounted,
 * keeping `dsh-hybrid-agent-loop` completely decoupled.
 */

import { createHash, randomUUID } from 'node:crypto';
import { Service, symbols as cordisSymbols } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session';
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline';
import z from '@deepseek-ai/schemastery';
import { openLocalMcpBridge } from './bridge.mjs';
import { officialToolTag } from './official-tools.mjs';
import {
  buildDshHostEnvironmentBlock,
  collectVisibleSkillDefinitions,
  collectVisibleSkills,
} from './host-context.mjs';
import {
  SESSION_CAPABILITY_CLASS_IDS,
  normalizeProviderBridgeDefaults,
  normalizeSessionClassOverrides,
  resolveCapabilityPolicy,
} from './capability-policy.mjs';
import {
  DEFAULT_DISABLED_TOOLS,
  buildBridgedToolCatalog,
  collectDefaultDisabledTools,
  formatDshToolResultForMcp,
  matchesAnyToolPattern,
} from './tool-filter.mjs';
import {
  SESSION_HISTORY_TOOL_DESCRIPTOR,
  SESSION_HISTORY_TOOL_NAME,
  executeSessionHistoryTool,
} from './session-history-tool.mjs';

export { openLocalMcpBridge } from './bridge.mjs';
export {
  buildDshHostEnvironmentBlock,
  collectVisibleSkillDefinitions,
  collectVisibleSkills,
} from './host-context.mjs';
export {
  SESSION_CAPABILITY_CLASS_IDS,
  classifyTool,
  collectDisabledClassTools,
  normalizeProviderBridgeDefaults,
  normalizeSessionClassOverrides,
  resolveCapabilityPolicy,
} from './capability-policy.mjs';
export {
  SESSION_HISTORY_TOOL_DESCRIPTOR,
  SESSION_HISTORY_TOOL_NAME,
  executeSessionHistoryTool,
} from './session-history-tool.mjs';
export {
  DEFAULT_DISABLED_TOOLS,
  DEFAULT_DISABLED_TOOL_PATTERNS,
  DEFAULT_EXCLUDED_TOOLS,
  PLAN_MODE_SAFE_HOST_TOOLS,
  SUBAGENT_TOOL_NAMES,
  WEB_TOOL_NAMES,
  buildBridgedToolCatalog,
  collectDefaultDisabledTools,
  formatDshToolResultForMcp,
  isDefaultDisabledTool,
  sanitizeMcpToolName,
  shouldBridgeTool,
} from './tool-filter.mjs';

export const HOST_MCP_SERVER_NAME = 'dsh_host';
export const HOST_BRIDGE_SESSION_EVENT_TYPE = 'plugin:dsh-external-host-bridge/session';
export const HOST_BRIDGE_SESSION_PROJECTION_KEY = 'externalHostBridge';
export const HOST_BRIDGE_SESSION_API_PATH = '/api/dsh-external-agents/host-bridge/session';
export const HOST_BRIDGE_CATALOG_API_PATH = '/api/dsh-external-agents/host-bridge/catalog';
const MAX_TRACKED_CONTEXT_SESSIONS = 256;
const EMPTY_LIST = Object.freeze([]);
const EMPTY_CLASS_OVERRIDES = Object.freeze({});
const DEFAULT_SESSION_BRIDGE_STATE = Object.freeze({
  enabled: true,
  hostContext: true,
  historyRecall: true,
  tools: true,
  disabledTools: EMPTY_LIST,
  disabledSkills: EMPTY_LIST,
  disabledMcpServers: EMPTY_LIST,
  classOverrides: EMPTY_CLASS_OVERRIDES,
  customized: false,
});

function normalizeDisabledTools(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return EMPTY_LIST;
  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  unique.sort();
  return unique.length === 0 ? EMPTY_LIST : Object.freeze(unique);
}

function normalizeSessionBridgeState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_SESSION_BRIDGE_STATE;
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
  const hostContext = typeof raw.hostContext === 'boolean' ? raw.hostContext : true;
  const historyRecall = typeof raw.historyRecall === 'boolean' ? raw.historyRecall : true;
  const tools = typeof raw.tools === 'boolean' ? raw.tools : true;
  const disabledTools = normalizeDisabledTools(raw.disabledTools);
  const disabledSkills = normalizeDisabledTools(raw.disabledSkills);
  const disabledMcpServers = normalizeDisabledTools(raw.disabledMcpServers);
  const classOverrides = normalizeSessionClassOverrides(raw.classOverrides);
  const customized =
    typeof raw.customized === 'boolean'
      ? raw.customized
      : !(
          enabled &&
          hostContext &&
          historyRecall &&
          tools &&
          disabledTools.length === 0 &&
          disabledSkills.length === 0 &&
          disabledMcpServers.length === 0 &&
          Object.keys(classOverrides).length === 0
        );
  if (
    !customized &&
    enabled &&
    hostContext &&
    historyRecall &&
    tools &&
    disabledTools.length === 0 &&
    disabledSkills.length === 0 &&
    disabledMcpServers.length === 0 &&
    Object.keys(classOverrides).length === 0
  ) {
    return DEFAULT_SESSION_BRIDGE_STATE;
  }
  return Object.freeze({
    enabled,
    hostContext,
    historyRecall,
    tools,
    disabledTools,
    disabledSkills,
    disabledMcpServers,
    classOverrides,
    customized,
  });
}

function sessionBridgeStateEquals(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.enabled !== b.enabled ||
    a.hostContext !== b.hostContext ||
    a.historyRecall !== b.historyRecall ||
    (a.tools !== false) !== (b.tools !== false) ||
    Boolean(a.customized) !== Boolean(b.customized)
  ) {
    return false;
  }
  if (a.disabledTools.length !== b.disabledTools.length) return false;
  for (let i = 0; i < a.disabledTools.length; i += 1) {
    if (a.disabledTools[i] !== b.disabledTools[i]) return false;
  }
  const aSkills = a.disabledSkills || [];
  const bSkills = b.disabledSkills || [];
  if (aSkills.length !== bSkills.length) return false;
  for (let i = 0; i < aSkills.length; i += 1) {
    if (aSkills[i] !== bSkills[i]) return false;
  }
  const aServers = a.disabledMcpServers || [];
  const bServers = b.disabledMcpServers || [];
  if (aServers.length !== bServers.length) return false;
  for (let i = 0; i < aServers.length; i += 1) {
    if (aServers[i] !== bServers[i]) return false;
  }
  const aOverrides = a.classOverrides || {};
  const bOverrides = b.classOverrides || {};
  const aKeys = Object.keys(aOverrides);
  const bKeys = Object.keys(bOverrides);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (aOverrides[key] !== bOverrides[key]) return false;
  }
  return true;
}

function summarizeToolDescription(description) {
  if (typeof description !== 'string') return '';
  const firstLine = description.trim().split(/\r?\n/)[0]?.trim() || '';
  if (firstLine.length <= 120) return firstLine;
  return `${firstLine.slice(0, 117)}…`;
}


/**
 * Build the provider-grouped skill view used by the bridge menu and the API.
 * DSH's skill registry exposes both `provider` and `source`; group by provider
 * and keep source as per-skill metadata.
 *
 * @param {Array<{ name: string; description?: string; provider?: string; source?: string }>} skills
 * @param {Record<string, boolean>} policy
 * @param {{ disabledSkills?: readonly string[] }} sessionState
 */
function buildSkillGroups(skills, policy, sessionState) {
  const disabled = new Set(Array.isArray(sessionState?.disabledSkills) ? sessionState.disabledSkills : []);
  const groups = new Map();
  const flat = [];
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (!skill || typeof skill.name !== 'string') continue;
    const provider =
      typeof skill.provider === 'string' && skill.provider ? skill.provider : 'unknown';
    const source = typeof skill.source === 'string' && skill.source ? skill.source : 'custom';
    const key = `provider:${provider}`;
    const label = provider;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: key,
        label,
        kind: 'provider',
        total: 0,
        enabledCount: 0,
        skills: [],
      };
      groups.set(key, group);
    }
    const enabled = policy.skills !== false && !disabled.has(skill.name);
    group.total += 1;
    if (enabled) group.enabledCount += 1;
    const entry = {
      name: skill.name,
      description: typeof skill.description === 'string' ? skill.description : '',
      provider,
      source,
      enabled,
    };
    group.skills.push(entry);
    flat.push(entry);
  }
  const list = Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label));
  return { skills: flat, groups: list };
}

/** True when a DSH MCP entry contains credential templates the external
 * provider cannot resolve. Such servers need a DSH-side proxy instead. */
function mcpEntryHasCredentialTemplate(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const values = [
    entry.command,
    entry.url,
    ...(Array.isArray(entry.args) ? entry.args : []),
    ...Object.values(entry.env && typeof entry.env === 'object' ? entry.env : {}),
    ...Object.values(entry.headers && typeof entry.headers === 'object' ? entry.headers : {}),
  ];
  return values.some((value) => typeof value === 'string' && value.includes('${'));
}

/**
 * Convert one DSH MCP manager entry to the provider-neutral server config
 * understood by the turn contract/drivers.
 * @param {any} entry
 */
function mcpConfigFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.transport === 'streamable-http') {
    if (typeof entry.url !== 'string' || !entry.url) return undefined;
    return {
      transport: 'streamable-http',
      url: entry.url,
      headers:
        entry.headers && typeof entry.headers === 'object' ? { ...entry.headers } : {},
    };
  }
  if (entry.transport === 'stdio') {
    if (typeof entry.command !== 'string' || !entry.command) return undefined;
    return {
      transport: 'stdio',
      command: entry.command,
      args: Array.isArray(entry.args) ? [...entry.args] : [],
      env: entry.env && typeof entry.env === 'object' ? { ...entry.env } : {},
      ...(typeof entry.cwd === 'string' && entry.cwd ? { cwd: entry.cwd } : {}),
    };
  }
  return undefined;
}

const sessionBridgeStateSchema = Object.freeze({
  parse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('externalHostBridge state must be an object');
    }
    if (typeof value.enabled !== 'boolean') {
      throw new Error('externalHostBridge state.enabled must be a boolean');
    }
    return normalizeSessionBridgeState(value);
  },
});

export const externalHostBridgeProjectionDefinition = Object.freeze({
  key: HOST_BRIDGE_SESSION_PROJECTION_KEY,
  stateVersion: 8,
  stateSchema: sessionBridgeStateSchema,
  init: () => DEFAULT_SESSION_BRIDGE_STATE,
  apply: (state, event) => {
    const record = pluginRecordOf(event);
    if (!record || record.type !== HOST_BRIDGE_SESSION_EVENT_TYPE) return state;
    const data = record.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return state;
    if (data.reset === true) {
      return DEFAULT_SESSION_BRIDGE_STATE;
    }
    const next = normalizeSessionBridgeState({
      enabled: typeof data.enabled === 'boolean' ? data.enabled : state?.enabled,
      hostContext: typeof data.hostContext === 'boolean' ? data.hostContext : state?.hostContext,
      historyRecall: typeof data.historyRecall === 'boolean' ? data.historyRecall : state?.historyRecall,
      tools: typeof data.tools === 'boolean' ? data.tools : state?.tools,
      disabledTools: Array.isArray(data.disabledTools) ? data.disabledTools : state?.disabledTools,
      disabledSkills: Array.isArray(data.disabledSkills) ? data.disabledSkills : state?.disabledSkills,
      disabledMcpServers: Array.isArray(data.disabledMcpServers)
        ? data.disabledMcpServers
        : state?.disabledMcpServers,
      classOverrides:
        data.classOverrides && typeof data.classOverrides === 'object' && !Array.isArray(data.classOverrides)
          ? data.classOverrides
          : state?.classOverrides,
      customized: typeof data.customized === 'boolean' ? data.customized : true,
    });
    return sessionBridgeStateEquals(state, next) ? state : next;
  },
  wire: {
    viewSchema: sessionBridgeStateSchema,
    view: (state) => normalizeSessionBridgeState(state),
    summary: true,
  },
});

function sha256(text) {
  return createHash('sha256').update(String(text || '')).digest('hex');
}

function unwrapCordisService(service) {
  let current = service;
  for (
    let depth = 0;
    depth < 8 && current && (typeof current === 'object' || typeof current === 'function');
    depth += 1
  ) {
    const original = current[cordisSymbols.original];
    if (!original || original === current) break;
    current = original;
  }
  return current;
}

function isSameCordisService(left, right) {
  if (!left || !right) return false;
  return left === right || unwrapCordisService(left) === unwrapCordisService(right);
}

export class ExternalHostBridgeService extends Service {
  static inject = [];

  static Config = z.object({
    enabled: z.boolean().default(true),
    bridgeWebTools: z.boolean().default(true),
    bridgeMcpTools: z.boolean().default(true),
    bridgeSkills: z.boolean().default(true),
    activateSkillGatedTools: z.boolean().default(true),
    bridgeSubagentTools: z.boolean().default(true),
    includeTools: z.array(z.string()).default([]),
    excludeTools: z.array(z.string()).default([]),
  });

  constructor(ctx, config) {
    super(ctx, 'externalHostBridge');
    this.hostCtx = ctx;
    this.config = config;
    /** @type {Set<() => void>} */
    this.openClosers = new Set();
    /** @type {Map<string, string>} `${sessionId}:${driverId}` -> sha256 of last injected prompt-fallback `<dsh-host-environment>` */
    this.lastContextHashBySession = new Map();
    /**
     * Direct native tool execution pipelines keyed by owning agent/root Cordis context
     * (mirrors `@deepseek-ai/dsh-tool-executor-native`).
     * Bypasses PTC's `only run_code is callable directly` restriction so external agents in
     * `ptc` preset can still invoke bridged DSH host tools directly while keeping full schema
     * validation, `when` guards, native `ctx.approval.request`, and `userQuestions` intact
     * within the agent's isolated Preset scope.
     * @type {WeakMap<object, ToolExecutionPipeline>}
     */
    this.directPipelines = new WeakMap();
    /** @type {any} */
    this.sessionProjection = null;
    /** @type {Map<string, { enabled: boolean; hostContext: boolean; disabledTools: readonly string[] }>} Fallback in-memory session override when session/projection APIs are unavailable */
    this.sessionOverridesFallback = new Map();
    /** @type {WeakMap<object, Set<string>>} DSH skills whose host-side activation was already performed for an agent */
    this.activatedSkillsByAgent = new WeakMap();
  }

  async [Service.init]() {
    this.ctx.effect(() => () => {
      for (const close of this.openClosers) {
        try { close(); } catch {}
      }
      this.openClosers.clear();
      this.lastContextHashBySession.clear();
      this.directPipelines = new WeakMap();
      this.sessionProjection = null;
      this.sessionOverridesFallback.clear();
      this.activatedSkillsByAgent = new WeakMap();
    }, 'externalHostBridge.cleanup');

    this.ctx.inject(['externalAgents'], (extCtx) => {
      extCtx.externalAgents.registerTurnContributor({
        id: 'dsh-external-host-bridge',
        prepare: async (turnContext) => this.prepareTurn(turnContext),
      });
    });

    this.hostCtx.inject(['sessionProjections'], async (projCtx) => {
      let disposed = false;
      let handle = null;
      projCtx.effect(() => () => {
        disposed = true;
        if (handle && this.sessionProjection === handle) {
          this.sessionProjection = null;
        }
        try { handle?.dispose?.(); } catch {}
      }, 'externalHostBridge.sessionProjection');
      const registered = await projCtx.sessionProjections.register(externalHostBridgeProjectionDefinition);
      if (disposed) {
        try { registered?.dispose?.(); } catch {}
        return;
      }
      handle = registered;
      this.sessionProjection = handle;
    });

    this.hostCtx.inject(['connection'], (connCtx) => {
      connCtx.connection.fetch.register({
        path: HOST_BRIDGE_SESSION_API_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => this.handleSessionBridgeRequest(request),
      });
      connCtx.connection.fetch.register({
        path: HOST_BRIDGE_CATALOG_API_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => this.handleBridgeCatalogRequest(request),
      });
    });
  }

  /**
   * Resolve live Session object by sessionId via `agents` or `sessions` service.
   * @param {string} sessionId
   */
  resolveSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return undefined;
    const agent = this.hostCtx.get?.('agents')?.get?.(sessionId);
    if (agent?.session) return agent.session;
    return this.hostCtx.get?.('sessions')?.get?.(sessionId);
  }

  /**
   * Read whether host bridging is enabled for a given session.
   * Defaults to `true` (deferring to global `this.config.enabled` and preset rules).
   * @param {string} sessionId
   * @param {any} [session]
   */
  getSessionBridgeState(sessionId, session = this.resolveSession(sessionId)) {
    if (session && this.sessionProjection && typeof this.sessionProjection.stateOf === 'function') {
      try {
        const projected = this.sessionProjection.stateOf(session);
        if (projected && typeof projected.enabled === 'boolean') {
          return normalizeSessionBridgeState(projected);
        }
      } catch {}
    }
    if (session && typeof session.events === 'function') {
      let current = DEFAULT_SESSION_BRIDGE_STATE;
      let found = false;
      for (const event of session.events()) {
        const record = pluginRecordOf(event);
        if (record && record.type === HOST_BRIDGE_SESSION_EVENT_TYPE && record.data && typeof record.data === 'object') {
          current = externalHostBridgeProjectionDefinition.apply(current, event);
          found = true;
        }
      }
      if (found) return current;
    }
    if (typeof sessionId === 'string' && this.sessionOverridesFallback.has(sessionId)) {
      return normalizeSessionBridgeState(this.sessionOverridesFallback.get(sessionId));
    }
    return DEFAULT_SESSION_BRIDGE_STATE;
  }

  /**
   * Read whether host bridging is enabled for a given session.
   * @param {string} sessionId
   * @param {any} [session]
   */
  isSessionBridgeEnabled(sessionId, session = this.resolveSession(sessionId)) {
    return this.getSessionBridgeState(sessionId, session).enabled !== false;
  }

  /**
   * Resolve the active Agent Preset ID for a live agent/session.
   * @param {any} parentAgent
   * @param {any} [session]
   */
  resolveAgentPresetId(parentAgent, session = parentAgent?.session) {
    const presets = this.hostCtx.get?.('agentPresets');
    const id =
      presets?.composedPreset?.(parentAgent?.ctx) ??
      presets?.presetForSession?.(session) ??
      session?.header?.agentPreset ??
      null;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  /**
   * Resolve whether Plan mode is currently active for a live agent/session.
   * @param {any} parentAgent
   * @param {any} [session]
   */
  resolvePlanModeActive(parentAgent, session = parentAgent?.session) {
    const presets = this.hostCtx.get?.('agentPresets');
    const planModeService =
      presets?.serviceFor?.(parentAgent, 'planMode') ??
      parentAgent?.ctx?.get?.('planMode') ??
      this.hostCtx.get?.('planMode');
    if (!planModeService) return false;
    try {
      if (typeof planModeService.selectedActive === 'function') {
        return Boolean(planModeService.selectedActive(session));
      }
      if (typeof planModeService.loggedActive === 'function') {
        return Boolean(planModeService.loggedActive(session));
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Resolve whether the session's active external driver supports per-turn MCP servers.
   * Defaults to `true` when unknown (e.g. unit tests without externalAgents registry).
   * @param {any} parentAgent
   */
  resolveDriverSupportsMcp(parentAgent) {
    const providerId = parentAgent?.model?.current?.()?.provider;
    if (!providerId) return true;
    const externalAgents = this.hostCtx.get?.('externalAgents');
    const drivers = externalAgents?.listDrivers?.();
    if (!Array.isArray(drivers)) return true;
    const activeDriver = drivers.find((drv) => drv && drv.providerId === providerId);
    if (!activeDriver) return true;
    return activeDriver.capabilities?.mcpServers !== false;
  }

  /**
   * Resolve whether the session's active external driver supports native skills.
   * Defaults to `true` when unknown (e.g. unit tests without externalAgents registry).
   * @param {any} parentAgent
   */
  resolveDriverSupportsSkills(parentAgent) {
    const providerId = parentAgent?.model?.current?.()?.provider;
    if (!providerId) return true;
    const externalAgents = this.hostCtx.get?.('externalAgents');
    const drivers = externalAgents?.listDrivers?.();
    if (!Array.isArray(drivers)) return true;
    const activeDriver = drivers.find((drv) => drv && drv.providerId === providerId);
    if (!activeDriver) return true;
    return activeDriver.capabilities?.skills !== false;
  }

  /**
   * Read the raw granular bridge defaults configured for the active provider.
   * @param {any} parentAgent
   * @param {string | null} [presetId]
   */
  resolveRawProviderBridgeDefaults(parentAgent, presetId = this.resolveAgentPresetId(parentAgent, parentAgent?.session)) {
    const providerId = parentAgent?.model?.current?.()?.provider;
    if (!providerId) return null;
    const externalAgents = this.hostCtx.get?.('externalAgents');
    const raw = externalAgents?.getBridgeDefaults?.(providerId, presetId || undefined);
    if (!raw || typeof raw !== 'object') return null;
    return {
      hostContext: typeof raw.hostContext === 'boolean' ? raw.hostContext : true,
      historyRecall: typeof raw.historyRecall === 'boolean' ? raw.historyRecall : true,
      mcp: typeof raw.mcp === 'boolean' ? raw.mcp : true,
      skills: typeof raw.skills === 'boolean' ? raw.skills : true,
      tools: typeof raw.tools === 'boolean' ? raw.tools : true,
      disabledSkills: normalizeDisabledTools(raw.disabledSkills),
      disabledMcpServers: normalizeDisabledTools(raw.disabledMcpServers),
      disabledTools: normalizeDisabledTools(raw.disabledTools),
    };
  }

  /**
   * Resolve effective session bridge state, falling back to the provider's configured
   * granular defaults when the session itself has no explicit overrides.
   * @param {string} sessionId
   * @param {any} parentAgent
   * @param {any} session
   * @param {readonly string[]} [allCandidateToolNames]
   * @param {string | null} [presetId]
   */
  resolveEffectiveSessionState(
    sessionId,
    parentAgent,
    session = parentAgent?.session,
    allCandidateToolNames = [],
    presetId = this.resolveAgentPresetId(parentAgent, session),
  ) {
    const stored = this.getSessionBridgeState(sessionId, session);
    const providerDefaults = this.resolveRawProviderBridgeDefaults(parentAgent, presetId);
    const defaultDisabledFromCandidates = collectDefaultDisabledTools(allCandidateToolNames);
    const baselineToolsEnabled = providerDefaults ? providerDefaults.tools !== false : true;
    const baselineDisabledTools = providerDefaults
      ? allCandidateToolNames.length > 0
        ? normalizeDisabledTools([
            ...providerDefaults.disabledTools.filter((name) => allCandidateToolNames.includes(name)),
            ...defaultDisabledFromCandidates.filter(
              (name) => !DEFAULT_DISABLED_TOOLS.includes(name),
            ),
          ])
        : providerDefaults.disabledTools
      : defaultDisabledFromCandidates;
    const baselineState = normalizeSessionBridgeState({
      enabled: true,
      hostContext: providerDefaults ? providerDefaults.hostContext : true,
      historyRecall: providerDefaults ? providerDefaults.historyRecall : true,
      tools: baselineToolsEnabled,
      disabledTools: baselineDisabledTools,
      disabledSkills: providerDefaults ? providerDefaults.disabledSkills : EMPTY_LIST,
      disabledMcpServers: providerDefaults ? providerDefaults.disabledMcpServers : EMPTY_LIST,
      classOverrides: EMPTY_CLASS_OVERRIDES,
      customized: false,
    });
    const hasExplicitOverride =
      Boolean(stored.customized) || !sessionBridgeStateEquals(stored, DEFAULT_SESSION_BRIDGE_STATE);
    if (!hasExplicitOverride) {
      return { state: baselineState, hasSessionOverrides: false };
    }
    const effectiveDiffersFromBaseline =
      stored.enabled !== baselineState.enabled ||
      stored.hostContext !== baselineState.hostContext ||
      stored.historyRecall !== baselineState.historyRecall ||
      (stored.tools !== false) !== (baselineState.tools !== false) ||
      !sessionBridgeStateEquals(
        normalizeSessionBridgeState({ ...stored, customized: false }),
        baselineState,
      );
    return {
      state: stored,
      hasSessionOverrides: effectiveDiffersFromBaseline,
    };
  }

  /**
   * Read the active provider's bridge defaults from the external-agent registry.
   * Returns undefined when no provider/driver is known; the global config then applies.
   * @param {any} parentAgent
   * @param {string | null} [presetId]
   */
  resolveProviderBridgeDefaults(parentAgent, presetId = this.resolveAgentPresetId(parentAgent, parentAgent?.session)) {
    const providerId = parentAgent?.model?.current?.()?.provider;
    if (!providerId) return undefined;
    const externalAgents = this.hostCtx.get?.('externalAgents');
    if (typeof externalAgents?.getExplicitBridgeClassOverrides === 'function') {
      const explicit = externalAgents.getExplicitBridgeClassOverrides(providerId, presetId || undefined);
      const normalizedExplicit = normalizeProviderBridgeDefaults(explicit);
      return Object.keys(normalizedExplicit).length > 0 ? normalizedExplicit : undefined;
    }
    const defaults = externalAgents?.getBridgeDefaults?.(providerId, presetId || undefined);
    const normalized = normalizeProviderBridgeDefaults(defaults);
    // Apply only explicit departures from the built-in class defaults. This keeps the
    // plugin-level `bridge*` switches as the base for native MCP/skill delivery.
    const overrides = {};
    const builtins = { mcp: true, skills: true };
    for (const [classId, value] of Object.entries(normalized)) {
      if (value !== builtins[classId]) overrides[classId] = value;
    }
    return Object.keys(overrides).length > 0 ? overrides : undefined;
  }

  /**
   * Resolve the effective A/B/C class policy for one live session.
   * @param {any} parentAgent
   * @param {any} sessionState
   * @param {string | null} [presetId]
   */
  resolveSessionCapabilityPolicy(parentAgent, sessionState, presetId) {
    return resolveCapabilityPolicy({
      config: this.config,
      providerDefaults: this.resolveProviderBridgeDefaults(parentAgent, presetId),
      sessionOverrides: sessionState?.classOverrides,
    });
  }

  /**
   * Inspect the real candidate DSH tools currently bridgeable for a live session.
   * Respects the session's active Preset (`minimal` supports none) and Plan mode.
   * @param {string} sessionId
   */
  async inspectSessionTools(sessionId) {
    const parentAgent = this.hostCtx.get?.('agents')?.get?.(sessionId);
    const session = parentAgent?.session ?? this.resolveSession(sessionId);
    const presetId = this.resolveAgentPresetId(parentAgent, session);
    const planMode = this.resolvePlanModeActive(parentAgent, session);
    const hostContextSupported = presetId !== 'minimal';
    const storedState = this.getSessionBridgeState(sessionId, session);
    const empty = {
      tools: [],
      skills: [],
      skillGroups: [],
      mcpServers: [],
      disabledMcpServers: [...storedState.disabledMcpServers],
      classOverrides: storedState.classOverrides,
      effectiveState: storedState,
      hasSessionOverrides: !sessionBridgeStateEquals(storedState, DEFAULT_SESSION_BRIDGE_STATE),
      classPolicies: { mcp: false, skills: false },
      presetId,
      planMode,
      hostContextSupported,
      hostContextPreview: '',
      historyRecallSupported: false,
    };
    if (!parentAgent || presetId === 'minimal') return empty;
    const driverSupportsMcp = this.resolveDriverSupportsMcp(parentAgent);
    const historyRecallExcludedByConfig = matchesAnyToolPattern(
      SESSION_HISTORY_TOOL_NAME,
      Array.isArray(this.config.excludeTools) ? this.config.excludeTools : [],
    );
    const historyRecallSupported =
      hostContextSupported && driverSupportsMcp && !historyRecallExcludedByConfig;
    const toolsService = this.resolveToolsService(parentAgent);

    let toolSet = undefined;
    let schemas = [];
    try {
      const currentSelection = parentAgent.model?.current?.();
      const modelSelection =
        currentSelection && typeof currentSelection.provider === 'string' && currentSelection.provider
          ? currentSelection
          : { provider: 'external', model: currentSelection?.model || 'default' };
      if (toolsService) {
        if (typeof toolsService.resolve === 'function') {
          try {
            toolSet = await toolsService.resolve({
              agent: parentAgent,
              modelSelection,
            });
          } catch {}
        }
        if (typeof toolsService.schemas === 'function') {
          try {
            schemas = toolsService.schemas(parentAgent, toolSet) || [];
          } catch {
            schemas = [];
          }
        }
      }

      const cwd =
        (session && this.hostCtx.get('workingDirectory')?.get(session)) ||
        (typeof parentAgent.workingDirectory?.current === 'function' && parentAgent.workingDirectory.current()) ||
        session?.header?.cwd ||
        process.cwd();
      const permission =
        (typeof parentAgent.permission?.current === 'function' && parentAgent.permission.current()) ||
        session?.header?.permission ||
        'default';

      const catalog = buildBridgedToolCatalog(schemas, {
        ...this.config,
        planMode,
        excludeTools: [...(this.config.excludeTools || [])],
        bridgeWebTools: this.config.bridgeWebTools !== false,
        bridgeSubagentTools: this.config.bridgeSubagentTools !== false,
      });
      const allCandidateToolNames = catalog.mcpTools.map(
        (mcpTool) => catalog.mcpToDsh.get(mcpTool.name) || mcpTool.name,
      );
      const { state: sessionState, hasSessionOverrides } = this.resolveEffectiveSessionState(
        sessionId,
        parentAgent,
        session,
        allCandidateToolNames,
        presetId,
      );
      const sessionPolicy = this.resolveSessionCapabilityPolicy(parentAgent, sessionState, presetId);
      const driverSupportsSkills = this.resolveDriverSupportsSkills(parentAgent);
      const effectiveSkillPolicy = {
        ...sessionPolicy,
        skills: sessionPolicy.skills !== false && driverSupportsSkills,
      };
      const visibleSkills = await collectVisibleSkills(this.hostCtx, parentAgent, cwd, undefined);
      const skillView = buildSkillGroups(visibleSkills, effectiveSkillPolicy, sessionState);

      const mcpManager = this.resolveMcpManager(parentAgent);
      const entries = mcpManager?.entries?.() || {};
      const statuses = new Map(
        (Array.isArray(mcpManager?.list?.()) ? mcpManager.list() : []).map((entry) => [entry.name, entry]),
      );
      const disabledMcpSet = new Set(sessionState.disabledMcpServers);
      const mcpServers = Object.entries(entries)
        .filter(([, entry]) => entry && typeof entry === 'object')
        .map(([name, entry]) => {
          const status = statuses.get(name);
          const statusValue = status?.status?.state || null;
          const toolCount =
            typeof status?.status?.toolCount === 'number' ? status.status.toolCount : undefined;
          const credentialManaged = mcpEntryHasCredentialTemplate(entry);
          const config = mcpConfigFromEntry(entry);
          const serverEnabled = entry.enabled !== false;
          let disabledReason = null;
          if (sessionPolicy.mcp === false) disabledReason = 'class-off';
          else if (!driverSupportsMcp) disabledReason = 'driver-unsupported';
          else if (planMode) disabledReason = 'plan-mode';
          else if (!serverEnabled) disabledReason = 'server-disabled';
          else if (credentialManaged) disabledReason = 'credential-managed';
          else if (!config) disabledReason = 'unsupported';
          else if (disabledMcpSet.has(name)) disabledReason = 'session-disabled';
          const enabled = disabledReason === null;
          const prefix = `mcp__${name}__`;
          const tools = (schemas || [])
            .filter((schema) => schema && typeof schema.name === 'string' && schema.name.startsWith(prefix))
            .map((schema) => ({
              name: schema.name.slice(prefix.length),
              fullName: schema.name,
              description: summarizeToolDescription(schema.description),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
          return {
            name,
            transport: entry.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
            enabled,
            disabledReason,
            configured: status?.configured !== false,
            status: statusValue,
            ...(toolCount !== undefined ? { toolCount } : {}),
            tools,
            credentialManaged,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      const schemaByName = new Map();
      for (const schema of schemas || []) {
        if (schema && typeof schema.name === 'string') {
          schemaByName.set(schema.name, schema);
        }
      }
      const toolsClassOff = sessionState.tools === false;
      const disabledSet = new Set(sessionState.disabledTools);
      const tools = driverSupportsMcp
        ? (() => {
            const allTools = catalog.mcpTools.map((mcpTool) => {
              const dshName = catalog.mcpToDsh.get(mcpTool.name) || mcpTool.name;
              const schema = schemaByName.get(dshName);
              const tag = officialToolTag(dshName);
              return {
                name: dshName,
                mcpName: mcpTool.name,
                description: summarizeToolDescription(schema?.description || mcpTool.description),
                ...(tag ? { tag } : {}),
                enabled: !toolsClassOff && !disabledSet.has(dshName),
              };
            });
            // Official tools first, user-plugin tools second; preserve DSH
            // registration order inside each group.
            return [
              ...allTools.filter((tool) => Boolean(tool.tag)),
              ...allTools.filter((tool) => !tool.tag),
            ];
          })()
        : [];

      let hostContextPreview = '';
      try {
        const activeMcpTools = [];
        const activeMcpToDsh = new Map();
        const activeDshToMcp = new Map();
        if (!toolsClassOff) {
          for (const mcpTool of catalog.mcpTools) {
            const dshName = catalog.mcpToDsh.get(mcpTool.name) || mcpTool.name;
            if (disabledSet.has(dshName)) continue;
            activeMcpToDsh.set(mcpTool.name, dshName);
            activeDshToMcp.set(dshName, mcpTool.name);
            if (driverSupportsMcp) {
              activeMcpTools.push(mcpTool);
            }
          }
        }
        hostContextPreview = await buildDshHostEnvironmentBlock({
          hostCtx: this.hostCtx,
          parentAgent,
          turnContext: {
            sessionId,
            agentPresetId: presetId,
            planMode,
            cwd,
            permission,
          },
          toolSet,
          bridgedTools: activeMcpTools,
          mcpToDsh: activeMcpToDsh,
          dshToMcp: activeDshToMcp,
          mcpServerName: HOST_MCP_SERVER_NAME,
          mcpBridged: driverSupportsMcp && activeMcpTools.length > 0,
        });
      } catch {
        hostContextPreview = '';
      }

      return {
        tools,
        skills: skillView.skills,
        skillGroups: skillView.groups,
        mcpServers,
        disabledMcpServers: [...sessionState.disabledMcpServers],
        classOverrides: sessionState.classOverrides,
        effectiveState: sessionState,
        hasSessionOverrides,
        classPolicies: {
          mcp: sessionPolicy.mcp !== false && driverSupportsMcp,
          skills: sessionPolicy.skills !== false && driverSupportsSkills,
        },
        presetId,
        planMode,
        hostContextSupported,
        hostContextPreview,
        historyRecallSupported,
      };
    } finally {
      if (toolSet && typeof toolSet.dispose === 'function') {
        try { toolSet.dispose(); } catch {}
      }
    }
  }

  /**
   * Inspect the DSH bridge catalog (skills, MCP servers, and bridgeable DSH host tools)
   * for a specific Agent Preset using the public `agentPresets.acquireScope(presetId)` API.
   * Used by the External Agents Settings page to configure per-preset provider defaults.
   *
   * Note: this reflects global/preset static visibility only; cwd-scoped project skills
   * and session-dynamic tool guards remain scoped to live sessions.
   * @param {string} [requestedPresetId]
   */
  async inspectCatalog(requestedPresetId) {
    const agentPresets = this.hostCtx.get?.('agentPresets');
    const defaultPresetId =
      typeof agentPresets?.defaultId === 'string' && agentPresets.defaultId
        ? agentPresets.defaultId
        : 'standard';

    let rawPresets = [];
    if (agentPresets && typeof agentPresets.list === 'function') {
      try {
        const listed = await agentPresets.list();
        if (Array.isArray(listed)) rawPresets = listed;
      } catch {}
    }
    const presets = rawPresets
      .filter((row) => row && typeof row.id === 'string' && row.id.trim().length > 0)
      .map((row) => ({
        id: row.id,
        name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id,
        isDefault: row.id === defaultPresetId,
      }));

    const trimmedRequest = typeof requestedPresetId === 'string' ? requestedPresetId.trim() : '';
    const presetId = trimmedRequest || defaultPresetId;
    const bridgeSupported = presetId !== 'minimal';
    const globalBridgeMcp = this.config.bridgeMcpTools !== false;
    const globalBridgeSkills = this.config.bridgeSkills !== false;
    if (!bridgeSupported) {
      return {
        globalEnabled: Boolean(this.config.enabled),
        globalBridgeMcp,
        globalBridgeSkills,
        presetId,
        defaultPresetId,
        presets,
        bridgeSupported: false,
        skills: [],
        skillGroups: [],
        mcpServers: [],
        tools: [],
      };
    }

    let lease = undefined;
    if (agentPresets && typeof agentPresets.acquireScope === 'function') {
      try {
        lease = await agentPresets.acquireScope(presetId);
      } catch {
        lease = undefined;
      }
    }
    const scopeKey = lease?.key;

    try {
      const toolsService = this.hostCtx.get?.('tools');
      let schemas = [];
      if (toolsService && typeof toolsService.schemas === 'function') {
        try {
          schemas = toolsService.schemas(scopeKey) || [];
        } catch {
          try {
            schemas = toolsService.schemas() || [];
          } catch {
            schemas = [];
          }
        }
      }
      if ((!Array.isArray(schemas) || schemas.length === 0) && toolsService && typeof toolsService.list === 'function') {
        try {
          const listed = toolsService.list();
          if (Array.isArray(listed)) {
            schemas = listed
              .filter((item) => item && typeof item.name === 'string')
              .map((item) => ({
                name: item.name,
                description: typeof item.description === 'string' ? item.description : '',
                inputSchema: item.inputSchema || { type: 'object', properties: {} },
              }));
          }
        } catch {}
      }

      const skillRegistry = this.hostCtx.get?.('skills');
      let visibleSkills = [];
      if (skillRegistry && typeof skillRegistry.list === 'function') {
        try {
          const listed = await skillRegistry.list({ scope: scopeKey });
          if (Array.isArray(listed)) {
            visibleSkills = listed
              .filter((item) => item && typeof item.name === 'string' && item.invocation?.modelInvocable !== false)
              .map((item) => ({
                name: item.name,
                description: typeof item.description === 'string' ? item.description.trim() : '',
                ...(typeof item.source === 'string' && item.source ? { source: item.source } : {}),
                ...(typeof item.provider === 'string' && item.provider ? { provider: item.provider } : {}),
              }));
          }
        } catch {}
      }
      const skillView = buildSkillGroups(visibleSkills, { skills: true }, { disabledSkills: EMPTY_LIST });

      const mcpManager = this.hostCtx.get?.('mcpManager');
      const entries = mcpManager?.entries?.() || {};
      const statuses = new Map(
        (Array.isArray(mcpManager?.list?.()) ? mcpManager.list() : []).map((entry) => [entry.name, entry]),
      );
      const mcpServers = Object.entries(entries)
        .filter(([, entry]) => entry && typeof entry === 'object')
        .map(([name, entry]) => {
          const status = statuses.get(name);
          const statusValue = status?.status?.state || null;
          const toolCount =
            typeof status?.status?.toolCount === 'number' ? status.status.toolCount : undefined;
          const credentialManaged = mcpEntryHasCredentialTemplate(entry);
          const config = mcpConfigFromEntry(entry);
          const serverEnabled = entry.enabled !== false;
          let disabledReason = null;
          if (!serverEnabled) disabledReason = 'server-disabled';
          else if (credentialManaged) disabledReason = 'credential-managed';
          else if (!config) disabledReason = 'unsupported';
          const prefix = `mcp__${name}__`;
          const tools = (schemas || [])
            .filter((schema) => schema && typeof schema.name === 'string' && schema.name.startsWith(prefix))
            .map((schema) => ({
              name: schema.name.slice(prefix.length),
              fullName: schema.name,
              description: summarizeToolDescription(schema.description),
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
          return {
            name,
            transport: entry.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
            enabled: disabledReason === null,
            disabledReason,
            configured: status?.configured !== false,
            status: statusValue,
            ...(toolCount !== undefined ? { toolCount } : {}),
            tools,
            credentialManaged,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      const catalog = buildBridgedToolCatalog(schemas, {
        ...this.config,
        planMode: false,
        excludeTools: [...(this.config.excludeTools || [])],
        bridgeWebTools: this.config.bridgeWebTools !== false,
        bridgeSubagentTools: this.config.bridgeSubagentTools !== false,
      });
      const schemaByName = new Map();
      for (const schema of schemas || []) {
        if (schema && typeof schema.name === 'string') {
          schemaByName.set(schema.name, schema);
        }
      }
      const allTools = catalog.mcpTools.map((mcpTool) => {
        const dshName = catalog.mcpToDsh.get(mcpTool.name) || mcpTool.name;
        const schema = schemaByName.get(dshName);
        const tag = officialToolTag(dshName);
        return {
          name: dshName,
          mcpName: mcpTool.name,
          description: summarizeToolDescription(schema?.description || mcpTool.description),
          ...(tag ? { tag } : {}),
        };
      });
      const tools = [
        ...allTools.filter((tool) => Boolean(tool.tag)),
        ...allTools.filter((tool) => !tool.tag),
      ];

      return {
        globalEnabled: Boolean(this.config.enabled),
        globalBridgeMcp,
        globalBridgeSkills,
        presetId,
        defaultPresetId,
        presets,
        bridgeSupported: true,
        skills: skillView.skills,
        skillGroups: skillView.groups,
        mcpServers,
        tools,
      };
    } finally {
      if (lease) {
        try {
          if (typeof lease[Symbol.asyncDispose] === 'function') {
            await lease[Symbol.asyncDispose]();
          } else if (typeof lease.dispose === 'function') {
            await lease.dispose();
          }
        } catch {}
      }
    }
  }

  async handleBridgeCatalogRequest(request) {
    if (request.method !== 'GET') {
      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }
    try {
      let presetId = undefined;
      try {
        const url = new URL(request.url, 'http://localhost');
        const raw = (url.searchParams.get('presetId') || '').trim();
        if (raw) presetId = raw;
      } catch {}
      const catalog = await this.inspectCatalog(presetId);
      return Response.json(catalog, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500, headers: { 'cache-control': 'no-store' } },
      );
    }
  }

  async updateSessionBridgeState(sessionId, patch) {
    const normalizedId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!normalizedId) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('patch must be an object');
    }
    const session = this.resolveSession(normalizedId);
    if (!session) {
      const error = new Error(`Session "${normalizedId}" not found`);
      error.status = 404;
      throw error;
    }
    const parentAgent = this.hostCtx.get?.('agents')?.get?.(normalizedId);
    const presetId = this.resolveAgentPresetId(parentAgent, session);
    if (!this.config.enabled && (patch.enabled === true || patch.hostContext === true || patch.historyRecall === true)) {
      const error = new Error('Host bridging is disabled globally and cannot be enabled per session');
      error.status = 400;
      throw error;
    }
    if (presetId === 'minimal' && (patch.enabled === true || patch.hostContext === true || patch.historyRecall === true)) {
      const error = new Error('Minimal mode does not support Harness host bridging');
      error.status = 400;
      throw error;
    }
    let classOverridesPatch;
    if (patch.classOverrides !== undefined) {
      if (!patch.classOverrides || typeof patch.classOverrides !== 'object' || Array.isArray(patch.classOverrides)) {
        throw new TypeError('classOverrides must be an object of booleans');
      }
      for (const [classId, value] of Object.entries(patch.classOverrides)) {
        if (!SESSION_CAPABILITY_CLASS_IDS.includes(classId)) {
          throw new TypeError(`Unknown capability class "${classId}"`);
        }
        if (typeof value !== 'boolean') {
          throw new TypeError(`classOverrides.${classId} must be a boolean`);
        }
      }
      classOverridesPatch = normalizeSessionClassOverrides(patch.classOverrides);
    }
    const storedCurrent = this.getSessionBridgeState(normalizedId, session);
    const currentInspection =
      patch.reset === true ? null : await this.inspectSessionTools(normalizedId);
    const current =
      patch.reset === true
        ? storedCurrent
        : currentInspection?.effectiveState || storedCurrent;
    let nextToolsEnabled = current.tools !== false;
    let nextDisabledTools = current.disabledTools;
    if (typeof patch.tools === 'boolean') {
      nextToolsEnabled = patch.tools;
    }
    if (Array.isArray(patch.disabledTools)) {
      const normalizedPatchDisabled = normalizeDisabledTools(patch.disabledTools);
      const inspectedToolNames = (currentInspection?.tools || [])
        .map((tool) => tool?.name)
        .filter((name) => typeof name === 'string' && name.length > 0);
      if (typeof patch.tools !== 'boolean' && inspectedToolNames.length > 0) {
        const patchDisabledSet = new Set(normalizedPatchDisabled);
        const disablesAllInspected = inspectedToolNames.every((name) => patchDisabledSet.has(name));
        if (current.tools === false && !disablesAllInspected) {
          nextToolsEnabled = true;
        } else if (current.tools !== false && disablesAllInspected) {
          nextToolsEnabled = false;
        }
      }
      nextDisabledTools = normalizedPatchDisabled;
    }
    const next = patch.reset === true
      ? DEFAULT_SESSION_BRIDGE_STATE
      : normalizeSessionBridgeState({
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
          hostContext: typeof patch.hostContext === 'boolean' ? patch.hostContext : current.hostContext,
          historyRecall: typeof patch.historyRecall === 'boolean' ? patch.historyRecall : current.historyRecall,
          tools: nextToolsEnabled,
          disabledTools: nextDisabledTools,
          disabledSkills: Array.isArray(patch.disabledSkills) ? patch.disabledSkills : current.disabledSkills,
          disabledMcpServers: Array.isArray(patch.disabledMcpServers)
            ? patch.disabledMcpServers
            : current.disabledMcpServers,
          classOverrides:
            classOverridesPatch !== undefined ? classOverridesPatch : current.classOverrides,
          customized: true,
        });
    if (!sessionBridgeStateEquals(storedCurrent, next)) {
      if (typeof session.append === 'function') {
        appendPluginRecord(session, HOST_BRIDGE_SESSION_EVENT_TYPE, {
          ...(patch.reset === true ? { reset: true } : { customized: true }),
          enabled: next.enabled,
          hostContext: next.hostContext,
          historyRecall: next.historyRecall,
          tools: next.tools,
          disabledTools: [...next.disabledTools],
          disabledSkills: [...next.disabledSkills],
          disabledMcpServers: [...next.disabledMcpServers],
          classOverrides: { ...next.classOverrides },
        });
        const sessionsService = this.hostCtx.get?.('sessions');
        if (typeof sessionsService?.flush === 'function') {
          await sessionsService.flush(session);
        }
      } else {
        if (patch.reset === true) this.sessionOverridesFallback.delete(normalizedId);
        else this.sessionOverridesFallback.set(normalizedId, next);
      }
    }
    const inspection = await this.inspectSessionTools(normalizedId);
    const effective = inspection.effectiveState || this.getSessionBridgeState(normalizedId, session);
    return {
      sessionId: normalizedId,
      enabled: effective.enabled,
      hostContext: effective.hostContext,
      historyRecall: effective.historyRecall,
      toolsEnabled: effective.tools !== false,
      disabledTools: [...effective.disabledTools],
      disabledSkills: [...effective.disabledSkills],
      disabledMcpServers: [...effective.disabledMcpServers],
      classOverrides: { ...effective.classOverrides },
      hasSessionOverrides: Boolean(inspection.hasSessionOverrides),
      tools: inspection.tools,
      skills: inspection.skills,
      skillGroups: inspection.skillGroups,
      mcpServers: inspection.mcpServers,
      classPolicies: inspection.classPolicies,
      presetId: inspection.presetId,
      planMode: inspection.planMode,
      hostContextSupported: inspection.hostContextSupported,
      hostContextPreview: inspection.hostContextPreview,
      historyRecallSupported: inspection.historyRecallSupported,
      globalEnabled: Boolean(this.config.enabled),
    };
  }

  /**
   * Convenience wrapper to toggle the master per-session host bridge switch.
   * @param {string} sessionId
   * @param {boolean} enabled
   */
  async setSessionBridgeEnabled(sessionId, enabled) {
    if (typeof enabled !== 'boolean') {
      throw new TypeError('enabled must be a boolean');
    }
    return this.updateSessionBridgeState(sessionId, { enabled });
  }

  /**
   * Handle `GET` / `POST` `/api/dsh-external-agents/host-bridge/session`.
   * @param {Request} request
   */
  async handleSessionBridgeRequest(request) {
    if (request.method === 'GET') {
      let sessionId = '';
      try {
        const url = new URL(request.url, 'http://localhost');
        sessionId = (url.searchParams.get('sessionId') || '').trim();
      } catch {}
      if (!sessionId) {
        return Response.json(
          { globalEnabled: Boolean(this.config.enabled) },
          { headers: { 'cache-control': 'no-store' } },
        );
      }
      const session = this.resolveSession(sessionId);
      if (!session) {
        return Response.json(
          { error: `Session "${sessionId}" not found`, globalEnabled: Boolean(this.config.enabled) },
          { status: 404, headers: { 'cache-control': 'no-store' } },
        );
      }
      const inspection = await this.inspectSessionTools(sessionId);
      const state = inspection.effectiveState || this.getSessionBridgeState(sessionId, session);
      return Response.json(
        {
          sessionId,
          enabled: state.enabled,
          hostContext: state.hostContext,
          historyRecall: state.historyRecall,
          toolsEnabled: state.tools !== false,
          disabledTools: [...state.disabledTools],
          disabledSkills: [...state.disabledSkills],
          disabledMcpServers: [...state.disabledMcpServers],
          classOverrides: { ...state.classOverrides },
          hasSessionOverrides: Boolean(inspection.hasSessionOverrides),
          tools: inspection.tools,
          skills: inspection.skills,
          skillGroups: inspection.skillGroups,
          mcpServers: inspection.mcpServers,
          classPolicies: inspection.classPolicies,
          presetId: inspection.presetId,
          planMode: inspection.planMode,
          hostContextSupported: inspection.hostContextSupported,
          hostContextPreview: inspection.hostContextPreview,
          historyRecallSupported: inspection.historyRecallSupported,
          globalEnabled: Boolean(this.config.enabled),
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
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) {
      return Response.json({ error: 'sessionId is required' }, { status: 400 });
    }
    const hasEnabled = typeof body.enabled === 'boolean';
    const hasHostContext = typeof body.hostContext === 'boolean';
    const hasHistoryRecall = typeof body.historyRecall === 'boolean';
    const hasTools = typeof body.tools === 'boolean';
    const hasReset = body.reset === true;
    const hasDisabledTools = Array.isArray(body.disabledTools);
    const hasDisabledSkills = Array.isArray(body.disabledSkills);
    const hasDisabledMcpServers = Array.isArray(body.disabledMcpServers);
    const hasClassOverrides = body.classOverrides !== undefined;
    if (body.disabledTools !== undefined && !hasDisabledTools) {
      return Response.json(
        { error: 'disabledTools must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    if (body.disabledSkills !== undefined && !hasDisabledSkills) {
      return Response.json(
        { error: 'disabledSkills must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    if (body.disabledMcpServers !== undefined && !hasDisabledMcpServers) {
      return Response.json(
        { error: 'disabledMcpServers must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    if (hasClassOverrides) {
      if (!body.classOverrides || typeof body.classOverrides !== 'object' || Array.isArray(body.classOverrides)) {
        return Response.json({ error: 'classOverrides must be an object of booleans' }, { status: 400 });
      }
      for (const [classId, value] of Object.entries(body.classOverrides)) {
        if (!SESSION_CAPABILITY_CLASS_IDS.includes(classId)) {
          return Response.json({ error: `Unknown capability class "${classId}"` }, { status: 400 });
        }
        if (typeof value !== 'boolean') {
          return Response.json({ error: `classOverrides.${classId} must be a boolean` }, { status: 400 });
        }
      }
    }
    if (
      !hasEnabled &&
      !hasHostContext &&
      !hasHistoryRecall &&
      !hasTools &&
      !hasReset &&
      !hasDisabledTools &&
      !hasDisabledSkills &&
      !hasDisabledMcpServers &&
      !hasClassOverrides
    ) {
      return Response.json(
        {
          error:
            'At least one of enabled, hostContext, historyRecall, tools, disabledTools, disabledSkills, disabledMcpServers, classOverrides, or reset must be provided',
        },
        { status: 400 },
      );
    }
    if (
      hasDisabledTools &&
      (body.disabledTools.length > 512 || body.disabledTools.some((item) => typeof item !== 'string'))
    ) {
      return Response.json(
        { error: 'disabledTools must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    if (
      hasDisabledSkills &&
      (body.disabledSkills.length > 512 ||
        body.disabledSkills.some((item) => typeof item !== 'string'))
    ) {
      return Response.json(
        { error: 'disabledSkills must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    if (
      hasDisabledMcpServers &&
      (body.disabledMcpServers.length > 512 ||
        body.disabledMcpServers.some((item) => typeof item !== 'string'))
    ) {
      return Response.json(
        { error: 'disabledMcpServers must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    try {
      const result = await this.updateSessionBridgeState(sessionId, {
        ...(hasReset ? { reset: true } : {}),
        ...(hasEnabled ? { enabled: body.enabled } : {}),
        ...(hasHostContext ? { hostContext: body.hostContext } : {}),
        ...(hasHistoryRecall ? { historyRecall: body.historyRecall } : {}),
        ...(hasTools ? { tools: body.tools } : {}),
        ...(hasDisabledTools ? { disabledTools: body.disabledTools } : {}),
        ...(hasDisabledSkills ? { disabledSkills: body.disabledSkills } : {}),
        ...(hasDisabledMcpServers ? { disabledMcpServers: body.disabledMcpServers } : {}),
        ...(hasClassOverrides ? { classOverrides: body.classOverrides } : {}),
      });
      return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500;
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status, headers: { 'cache-control': 'no-store' } },
      );
    }
  }

  /**
   * Resolve the `tools` service scoped to `parentAgent` (handles both root and preset-isolated scopes).
   * @param {any} parentAgent
   */
  resolveToolsService(parentAgent) {
    return (
      parentAgent?.ctx?.get?.('tools') ??
      this.hostCtx.get?.('agentPresets')?.serviceFor?.(parentAgent, 'tools') ??
      this.hostCtx.get?.('tools')
    );
  }

  /**
   * Resolve the MCP manager in the same composition scope as `parentAgent`.
   * @param {any} parentAgent
   */
  resolveMcpManager(parentAgent) {
    try {
      const scoped = this.hostCtx.get?.('agentPresets')?.serviceFor?.(parentAgent, 'mcpManager');
      if (scoped) return scoped;
    } catch {}
    return this.hostCtx.get?.('mcpManager');
  }

  /**
   * Resolve visible admitted tools for `parentAgent`, filter against bridge policy,
   * open `dsh_host` MCP server if eligible tools exist, and inject `<dsh-host-environment>`.
   * @param {any} turnContext
   */
  async prepareTurn(turnContext) {
    if (!this.config.enabled) return undefined;
    const parentAgent = this.hostCtx.get?.('agents')?.get?.(turnContext.sessionId);
    if (!parentAgent) return undefined;
    const session = parentAgent.session;
    const storedSessionState = this.getSessionBridgeState(turnContext.sessionId, session);
    if (!storedSessionState.enabled) {
      return undefined;
    }
    const activePresetId =
      turnContext.agentPresetId || this.resolveAgentPresetId(parentAgent, parentAgent.session);
    if (activePresetId === 'minimal') {
      return undefined;
    }

    const toolsService = this.resolveToolsService(parentAgent);
    let toolSet = undefined;
    let schemas = [];

    const disposeToolSet = () => {
      if (toolSet && typeof toolSet.dispose === 'function') {
        try { toolSet.dispose(); } catch {}
      }
      toolSet = undefined;
    };

    try {
      const baseEffective = this.resolveEffectiveSessionState(
        turnContext.sessionId,
        parentAgent,
        session,
        [],
        activePresetId,
      ).state;
      const sessionPolicy = this.resolveSessionCapabilityPolicy(parentAgent, baseEffective, activePresetId);
      let preparedSkills = [];
      if (sessionPolicy.skills !== false && turnContext.capabilities?.skills !== false) {
        preparedSkills = await collectVisibleSkillDefinitions(
          this.hostCtx,
          parentAgent,
          turnContext.cwd,
          turnContext.signal,
          { disabledSkills: baseEffective.disabledSkills },
        );
        if (
          this.config.activateSkillGatedTools !== false &&
          baseEffective.tools !== false &&
          turnContext.capabilities?.mcpServers !== false &&
          Boolean(toolsService)
        ) {
          await this.activateVisibleSkills(parentAgent, toolsService, preparedSkills, turnContext.signal);
        }
      }
      if (toolsService) {
        const currentSelection = parentAgent.model?.current?.();
        const modelSelection =
          currentSelection && typeof currentSelection.provider === 'string' && currentSelection.provider
            ? currentSelection
            : {
                provider: turnContext.providerId || 'external',
                model: currentSelection?.model || 'default',
              };
        if (typeof toolsService.resolve === 'function') {
          try {
            toolSet = await toolsService.resolve({
              agent: parentAgent,
              modelSelection,
              signal: turnContext.signal,
            });
          } catch (resolveError) {
            this.hostCtx.logger?.warn(
              'externalHostBridge: toolsService.resolve failed; degrading to static visible schemas:',
              resolveError,
            );
          }
        }
        if (typeof toolsService.schemas === 'function') {
          try {
            schemas = toolsService.schemas(parentAgent, toolSet) || [];
          } catch (schemaError) {
            this.hostCtx.logger?.warn('externalHostBridge: toolsService.schemas failed:', schemaError);
            schemas = [];
          }
        }
      }

      const allCandidateCatalog = buildBridgedToolCatalog(schemas, {
        ...this.config,
        planMode: Boolean(turnContext.planMode),
        excludeTools: [...(this.config.excludeTools || [])],
        bridgeWebTools: this.config.bridgeWebTools !== false,
        bridgeSubagentTools: this.config.bridgeSubagentTools !== false,
      });
      const allCandidateToolNames = allCandidateCatalog.mcpTools.map(
        (mcpTool) => allCandidateCatalog.mcpToDsh.get(mcpTool.name) || mcpTool.name,
      );
      const sessionState = this.resolveEffectiveSessionState(
        turnContext.sessionId,
        parentAgent,
        session,
        allCandidateToolNames,
        activePresetId,
      ).state;
      const mergedExcludeTools = [
        ...(Array.isArray(this.config.excludeTools) ? this.config.excludeTools : []),
        ...sessionState.disabledTools,
      ];
      const catalog =
        sessionState.tools === false
          ? { mcpTools: [], mcpToDsh: new Map(), dshToMcp: new Map() }
          : buildBridgedToolCatalog(schemas, {
              ...this.config,
              excludeTools: mergedExcludeTools,
              planMode: Boolean(turnContext.planMode),
              bridgeWebTools: this.config.bridgeWebTools !== false,
              bridgeSubagentTools: this.config.bridgeSubagentTools !== false,
            });

      // Skills are a provider-native capability: pass the selected full
      // definitions (body + resource base) and let the driver materialize them
      // in the provider's own skill mechanism. The DSH `skill` tool stays inside
      // DSH and is never bridged.
      if (sessionPolicy.skills !== false && turnContext.capabilities?.skills !== false) {
        for (const skill of preparedSkills) {
          turnContext.addSkill(skill);
        }
      }

      // MCP servers are passed as server configurations, not as bridged tools.
      // The provider's own MCP client connects and discovers tools. DSH-side
      // credential templates cannot be resolved by the provider and are skipped
      // until a proxy path exists.
      if (
        sessionPolicy.mcp &&
        !turnContext.planMode &&
        turnContext.capabilities?.mcpServers !== false
      ) {
        const mcpManager = this.resolveMcpManager(parentAgent);
        const entries = mcpManager?.entries?.() || {};
        const disabledMcpSet = new Set(sessionState.disabledMcpServers);
        for (const [name, entry] of Object.entries(entries)) {
          if (!entry || entry.enabled === false) continue;
          if (disabledMcpSet.has(name)) continue;
          if (mcpEntryHasCredentialTemplate(entry)) continue;
          const serverConfig = mcpConfigFromEntry(entry);
          if (!serverConfig) continue;
          turnContext.addMcpServer(name, serverConfig);
        }
      }

      // Re-resolve the host-tool catalog after native capabilities are queued.
      const historyRecallExcluded = matchesAnyToolPattern(
        SESSION_HISTORY_TOOL_NAME,
        mergedExcludeTools,
      );
      const includeHistoryRecall =
        Boolean(sessionState.historyRecall) &&
        Boolean(session) &&
        !historyRecallExcluded &&
        turnContext.capabilities?.mcpServers !== false;
      const canBridgeMcp =
        turnContext.capabilities?.mcpServers !== false &&
        ((Boolean(toolsService) && catalog.mcpTools.length > 0) || includeHistoryRecall);

      let bridgeHandle = null;
      if (canBridgeMcp) {
        bridgeHandle = await this.openForCatalog({
          session,
          parentAgent,
          toolsService,
          toolSet,
          catalog,
          includeHistoryRecall,
          signal: turnContext.signal,
        });
        turnContext.addMcpServer(HOST_MCP_SERVER_NAME, bridgeHandle.config);
      }

      const hostEnvBlock = sessionState.hostContext
        ? await buildDshHostEnvironmentBlock({
            hostCtx: this.hostCtx,
            parentAgent,
            turnContext,
            toolSet,
            bridgedTools: catalog.mcpTools,
            mcpToDsh: catalog.mcpToDsh,
            dshToMcp: catalog.dshToMcp,
            mcpServerName: HOST_MCP_SERVER_NAME,
            mcpBridged: Boolean(bridgeHandle),
          })
        : '';

      if (hostEnvBlock) {
        const supportsSystemPromptAppend =
          Boolean(turnContext.capabilities?.systemPromptAppend) &&
          typeof turnContext.appendSystemPrompt === 'function';
        if (supportsSystemPromptAppend) {
          // Drivers with native `systemPromptAppend` (e.g. Claude `--append-system-prompt`,
          // Codex `developerInstructions`) are process/turn scoped and must receive the host
          // context on every turn (including `--resume`) so it is never dropped.
          turnContext.appendSystemPrompt(hostEnvBlock);
        } else {
          // Drivers that fall back to prepending into user prompt (e.g. Antigravity / third-party)
          // persist prior turns in external thread history, so deduplicate unchanged blocks on resume.
          const cacheKey = `${turnContext.sessionId}:${turnContext.driverId || ''}`;
          const hash = sha256(hostEnvBlock);
          const prevHash = this.lastContextHashBySession.get(cacheKey);
          const shouldInject = !turnContext.isResuming || prevHash !== hash;
          if (shouldInject) {
            turnContext.prependPrompt(hostEnvBlock);
            this.rememberContextHash(cacheKey, hash);
          }
        }
      }

      if (!bridgeHandle) {
        disposeToolSet();
        return undefined;
      }

      return () => {
        try { bridgeHandle.close(); } catch {}
        disposeToolSet();
      };
    } catch (error) {
      disposeToolSet();
      throw error;
    }
  }

  rememberContextHash(sessionId, hash) {
    if (this.lastContextHashBySession.has(sessionId)) {
      this.lastContextHashBySession.delete(sessionId);
    } else if (this.lastContextHashBySession.size >= MAX_TRACKED_CONTEXT_SESSIONS) {
      const oldestKey = this.lastContextHashBySession.keys().next().value;
      if (oldestKey !== undefined) this.lastContextHashBySession.delete(oldestKey);
    }
    this.lastContextHashBySession.set(sessionId, hash);
  }

  /**
   * Some DSH tool plugins (for example `dsh-tool-office`) admit their tools only
   * after a successful DSH `skill` call. The provider loads skills natively now,
   * so that host-side activation would otherwise never happen. Perform the DSH
   * `skill` call internally once per agent, without exposing the skill tool to
   * the provider.
   *
   * @param {any} parentAgent
   * @param {any} toolsService
   * @param {Array<{ name: string }>} skills
   * @param {AbortSignal} signal
   */
  async activateVisibleSkills(parentAgent, toolsService, skills, signal) {
    if (!toolsService || !Array.isArray(skills) || skills.length === 0) return;
    let activated = this.activatedSkillsByAgent.get(parentAgent);
    if (!activated) {
      activated = new Set();
      this.activatedSkillsByAgent.set(parentAgent, activated);
    }
    const pending = skills.filter((skill) => skill && typeof skill.name === 'string' && !activated.has(skill.name));
    if (pending.length === 0) return;
    const pipeline = this.getDirectPipeline(parentAgent, toolsService);
    const agentsService = parentAgent?.ctx?.get?.('agents') ?? this.hostCtx.get?.('agents');
    try {
      const calls = pending.map((skill) => ({
        id: ToolCallId(`dsh_skill_activate_${randomUUID().slice(0, 8)}`),
        name: 'skill',
        arguments: JSON.stringify({ name: skill.name }),
      }));
      const batchInput = {
        calls,
        signal,
        agent: parentAgent,
      };
      const runBatch = () =>
        pipeline
          ? executeToolBatch(batchInput, pipeline, () => 10)
          : toolsService.execute(batchInput);
      const batch =
        typeof agentsService?.withInitiator === 'function'
          ? await agentsService.withInitiator(parentAgent, runBatch)
          : await runBatch();
      const results = Array.isArray(batch?.results) ? batch.results : [];
      const resultById = new Map();
      for (const item of results) {
        if (item?.id) resultById.set(item.id, item);
      }
      for (let i = 0; i < pending.length; i += 1) {
        const outcome = resultById.get(calls[i].id) || results[i];
        if (!outcome || outcome.result?.isError) continue;
        activated.add(pending[i].name);
      }
    } catch {
      // Host-side activation is best-effort; provider-native skills still load.
    }
  }

  /**
   * Open an ephemeral authenticated local MCP bridge serving `catalog` via `toolsService.execute`.
   * @param {{ parentAgent: any; toolsService: any; toolSet: any; catalog: { mcpTools: any[]; mcpToDsh: Map<string, string> }; signal: AbortSignal }} params
   */
  async openForCatalog({ session, parentAgent, toolsService, toolSet, catalog, includeHistoryRecall = false, signal }) {
    const pipeline = toolsService ? this.getDirectPipeline(parentAgent, toolsService) : null;
    const exposedTools = includeHistoryRecall && !catalog.mcpToDsh.has(SESSION_HISTORY_TOOL_NAME)
      ? [...catalog.mcpTools, SESSION_HISTORY_TOOL_DESCRIPTOR]
      : catalog.mcpTools;
    const bridge = await openLocalMcpBridge({
      serverName: HOST_MCP_SERVER_NAME,
      listTools: () => exposedTools,
      callTool: async (mcpToolName, args) => {
        if (includeHistoryRecall && mcpToolName === SESSION_HISTORY_TOOL_NAME && !catalog.mcpToDsh.has(mcpToolName)) {
          return executeSessionHistoryTool(session || parentAgent?.session, args);
        }
        const dshToolName = catalog.mcpToDsh.get(mcpToolName);
        if (!dshToolName) {
          return {
            content: [{ type: 'text', text: `Unknown DSH host tool "${mcpToolName}"` }],
            isError: true,
          };
        }
        let argsJson;
        try {
          argsJson = JSON.stringify(args ?? {});
        } catch {
          argsJson = '{}';
        }
        const callId = ToolCallId(`dsh_host_${randomUUID().slice(0, 12)}`);
        const batchInput = {
          calls: [{ id: callId, name: dshToolName, arguments: argsJson }],
          signal,
          agent: parentAgent,
          ...(toolSet ? { toolSet } : {}),
        };
        const runBatch = () =>
          pipeline
            ? executeToolBatch(batchInput, pipeline, () => 10)
            : toolsService.execute(batchInput);
        const agentsService = parentAgent?.ctx?.get?.('agents') ?? this.hostCtx.get?.('agents');
        const batch =
          typeof agentsService?.withInitiator === 'function'
            ? await agentsService.withInitiator(parentAgent, runBatch)
            : await runBatch();
        const outcome = batch?.results?.[0];
        if (!outcome) {
          return {
            content: [{ type: 'text', text: `DSH tool "${dshToolName}" returned no result` }],
            isError: true,
          };
        }
        return formatDshToolResultForMcp(outcome.result);
      },
    });

    const wrappedClose = () => {
      this.openClosers.delete(wrappedClose);
      bridge.close();
    };
    this.openClosers.add(wrappedClose);
    return {
      ...bridge,
      close: wrappedClose,
    };
  }

  getDirectPipeline(parentAgent, toolsService) {
    const targetCtx =
      parentAgent?.ctx && isSameCordisService(parentAgent.ctx.get?.('tools'), toolsService)
        ? parentAgent.ctx
        : toolsService?.ctx && isSameCordisService(toolsService.ctx.get?.('tools'), toolsService)
          ? toolsService.ctx
          : isSameCordisService(this.hostCtx.get?.('tools'), toolsService)
            ? this.hostCtx
            : null;
    if (!targetCtx) return null;
    const cached = this.directPipelines.get(targetCtx);
    if (cached) return cached;
    try {
      const created = new ToolExecutionPipeline(targetCtx);
      this.directPipelines.set(targetCtx, created);
      return created;
    } catch {
      return null;
    }
  }
}

export default ExternalHostBridgeService;
