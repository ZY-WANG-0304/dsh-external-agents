/**
 * Cordis service plugin `dsh-external-host-bridge`:
 * Dynamically bridges active DSH Preset + user-installed plugin tools into external
 * coding agents via a per-turn, secret-authenticated local MCP server (`dsh_host`),
 * executes calls through DSH's native `ctx.tools.execute` pipeline, and injects
 * concise, incremental `<dsh-host-environment>` context.
 *
 * Registers itself as a `TurnContributor` on `ctx.externalAgents` whenever mounted,
 * keeping `dsh-hybrid-agent-loop` completely decoupled.
 */

import { createHash, randomUUID } from 'node:crypto';
import { Service } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { ToolBatchExecutionError } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { openLocalMcpBridge } from './bridge.mjs';
import { buildDshHostEnvironmentBlock, collectVisibleSkills, collectVisibleSkillDefinitions } from './host-context.mjs';
import { classifyTool, normalizeSessionClassOverrides, resolveCapabilityPolicy } from './capability-policy.mjs';
import { officialToolTag } from './official-tools.mjs';
import { collectDefaultDisabledTools, expandProviderToolRules, matchesAnyToolPattern } from './tool-filter.mjs';
import {
  DEFAULT_EXCLUDED_TOOLS,
  PLAN_MODE_SAFE_HOST_TOOLS,
  SUBAGENT_TOOL_NAMES,
  WEB_TOOL_NAMES,
  buildBridgedToolCatalog,
  formatDshToolResultForMcp,
  sanitizeMcpToolName,
  shouldBridgeTool,
} from './tool-filter.mjs';
import {
  SESSION_HISTORY_TOOL_DESCRIPTOR,
  SESSION_HISTORY_TOOL_NAME,
  executeSessionHistoryTool,
} from './session-history-tool.mjs';

export { openLocalMcpBridge } from './bridge.mjs';
export { buildDshHostEnvironmentBlock } from './host-context.mjs';
export {
  SESSION_HISTORY_TOOL_DESCRIPTOR,
  SESSION_HISTORY_TOOL_NAME,
  executeSessionHistoryTool,
} from './session-history-tool.mjs';
export {
  DEFAULT_EXCLUDED_TOOLS,
  PLAN_MODE_SAFE_HOST_TOOLS,
  SUBAGENT_TOOL_NAMES,
  WEB_TOOL_NAMES,
  buildBridgedToolCatalog,
  formatDshToolResultForMcp,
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
const DEFAULT_SESSION_BRIDGE_STATE = Object.freeze({ enabled: true });
const SWITCHES = ['enabled', 'hostContext', 'historyRecall', 'tools'];
const LISTS = ['disabledTools', 'disabledSkills', 'disabledMcpServers'];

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
  const state = { enabled: true };
  for (const key of SWITCHES) if (typeof raw[key] === 'boolean') state[key] = raw[key];
  for (const key of LISTS) if (Array.isArray(raw[key])) state[key] = normalizeDisabledTools(raw[key]);
  if (Array.isArray(raw.legacyExcluded) && !state.disabledTools) state.legacyExcluded = normalizeDisabledTools(raw.legacyExcluded);
  const classes = normalizeSessionClassOverrides(raw.classOverrides);
  if (Object.keys(classes).length) state.classOverrides = Object.freeze(classes);
  return Object.freeze(state);
}

function sessionBridgeStateEquals(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function summarizeToolDescription(description) {
  if (typeof description !== 'string') return '';
  const firstLine = description.trim().split(/\r?\n/)[0]?.trim() || '';
  if (firstLine.length <= 120) return firstLine;
  return `${firstLine.slice(0, 117)}…`;
}

function classifyBridgedTool(toolName) {
  if (toolName.startsWith('mcp__')) return 'mcp';
  if (SUBAGENT_TOOL_NAMES.includes(toolName)) return 'subagent';
  if (WEB_TOOL_NAMES.includes(toolName)) return 'web';
  if (toolName === 'skill' || toolName.startsWith('skill_')) return 'skill';
  if (toolName.startsWith('schedule_')) return 'schedule';
  if (toolName.includes('goal')) return 'goal';
  if (toolName.startsWith('cordis_')) return 'cordis';
  if (toolName.startsWith('session_')) return 'session';
  if (toolName === 'plugin_manager' || toolName.startsWith('plugin_')) return 'plugin';
  return 'other';
}

function publicPrefix(name) {
  return `mcp__${name}__`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 51);
}

function managedServers(entries, state, policy, excluded) {
  const servers = new Map();
  for (const [name, entry] of Object.entries(entries ?? {})) {
    if (!entry || !name || name === HOST_MCP_SERVER_NAME || name === '__proto__') continue;
    const values = [entry.command, entry.cwd, entry.url, ...(entry.args ?? []), ...Object.values(entry.env ?? {}), ...Object.values(entry.headers ?? {})];
    const credentialManaged = Boolean(entry.oauth) || values.some(value => typeof value === 'string' && value.includes('${'));
    const supported = entry.transport === 'stdio' ? Boolean(entry.command) : entry.transport === 'streamable-http' && Boolean(entry.url);
    const prefix = publicPrefix(name);
    const blocked = excluded.some(pattern => pattern.startsWith(prefix) || matchesAnyToolPattern(prefix, [pattern]));
    const disabledReason = entry.enabled === false ? 'server-disabled' : credentialManaged ? 'credential-managed'
      : !supported ? 'unsupported' : blocked ? 'policy-excluded' : null;
    const enabled = policy.mcp && !disabledReason && !state.disabledMcpServers.includes(name);
    servers.set(name, { name, transport: entry.transport, enabled, credentialManaged, disabledReason, tools: [] });
  }
  return servers;
}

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
  stateVersion: 9,
  stateSchema: sessionBridgeStateSchema,
  init: () => DEFAULT_SESSION_BRIDGE_STATE,
  apply: (state, event) => {
    const record = pluginRecordOf(event);
    if (!record || record.type !== HOST_BRIDGE_SESSION_EVENT_TYPE) return state;
    const data = record.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return state;
    if (data.reset === true || data.customized === false) return DEFAULT_SESSION_BRIDGE_STATE;
    const legacy = Array.isArray(data.disabledTools) && !('classOverrides' in data || 'customized' in data || 'tools' in data);
    const next = normalizeSessionBridgeState(legacy
      ? { ...state, ...data, disabledTools: undefined, legacyExcluded: data.disabledTools }
      : { ...state, ...data });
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

// RC1 exposes only run_code on a PTC root. Its scope-filtered registrations
// supply schema hints only. The program runtime authorizes and resolves every
// call against the actual step's SDK. Never expose the program entry over MCP.
function captureTools(tools, agent, logger) {
  if (!tools) return;
  try {
    return ToolStep.capture(tools, agent);
  } catch (error) {
    logger?.warn('Tool registry unavailable. MCP bridge disabled for this turn.', error);
  }
}

function bridgeSchemas(tools, step, logger) {
  if (!step) return [];
  const entries = step.declarations;
  if (!entries.some(entry => entry.name === 'run_code')) return entries;
  try {
    const bindings = tools.registrations?.getAll?.(step.agent);
    if (Array.isArray(bindings)) return bindings.filter(binding => binding.name !== 'run_code');
  } catch (error) {
    logger?.warn('PTC host tool schema lookup failed. MCP bridge disabled for this turn.', error);
    return [];
  }
  logger?.warn('PTC host tool schemas unavailable. MCP bridge disabled for this turn.');
  return [];
}

export class ExternalHostBridgeService extends Service {
  static inject = [];

  static Config = z.object({
    enabled: z.boolean().default(true),
    bridgeWebTools: z.boolean().default(true),
    bridgeSkills: z.boolean().default(true),
    activateSkillGatedTools: z.boolean().default(true),
    bridgeMcpTools: z.boolean().default(true),
    bridgeSubagentTools: z.boolean().default(true),
    globalInstructions: z.boolean().default(false),
    includeTools: z.array(z.string()).default([]),
    excludeTools: z.array(z.string()).default([]),
  });

  constructor(ctx, config) {
    super(ctx, 'externalHostBridge');
    this.hostCtx = ctx;
    this.config = config;
    /** @type {Set<() => void>} */
    this.openClosers = new Set();
    this.activatedSkills = new WeakMap();
    /** @type {Map<string, string>} `${sessionId}:${driverId}` -> sha256 of last injected prompt-fallback `<dsh-host-environment>` */
    this.lastContextHashBySession = new Map();
    /** @type {any} */
    this.sessionProjection = null;
    /** @type {Map<string, { enabled: boolean; hostContext: boolean; disabledTools: readonly string[] }>} Fallback in-memory session override when session/projection APIs are unavailable */
    this.sessionOverridesFallback = new Map();
  }

  async [Service.init]() {
    this.ctx.effect(() => () => {
      for (const close of this.openClosers) {
        try { close(); } catch {}
      }
      this.openClosers.clear();
      this.lastContextHashBySession.clear();
      this.sessionProjection = null;
      this.sessionOverridesFallback.clear();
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
        path: HOST_BRIDGE_CATALOG_API_PATH,
        methods: ['GET'],
        fetch: async request => this.handleBridgeCatalogRequest(request),
      });
      connCtx.connection.fetch.register({
        path: HOST_BRIDGE_SESSION_API_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => this.handleSessionBridgeRequest(request),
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
    const events = session?.snapshotEvents ?? session?.events;
    if (typeof events === 'function') {
      let current = DEFAULT_SESSION_BRIDGE_STATE;
      let found = false;
      for (const event of events.call(session)) {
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

  resolveDelivery({ sessionId, session, providerId, presetId, planMode, supportsMcp = true, nativeSkills = false, parentAgent }) {
    const registry = this.hostCtx.get('externalAgents');
    const activePreset = presetId || this.hostCtx.get('agentPresets')?.defaultId || 'standard';
    const defaults = registry?.getBridgeDefaults?.(providerId, activePreset);
    const stored = sessionId ? this.getSessionBridgeState(sessionId, session) : DEFAULT_SESSION_BRIDGE_STATE;
    const policy = resolveCapabilityPolicy({ config: this.config,
      providerDefaults: registry?.getExplicitBridgeClassOverrides?.(providerId, activePreset),
      sessionOverrides: stored.classOverrides });
    const { legacyExcluded = [], ...overrides } = stored;
    const state = { hostContext: true, historyRecall: true, tools: true, disabledSkills: [], disabledMcpServers: [],
      classOverrides: {}, ...defaults, ...overrides };
    const active = this.config.enabled && state.enabled && activePreset !== 'minimal';
    const allowed = active && supportsMcp;
    const excluded = [...(this.config.excludeTools ?? []), ...(state.disabledTools ?? []), ...legacyExcluded];
    const classPolicies = {
      mcp: allowed && !planMode && policy.mcp,
      skills: active && (supportsMcp || nativeSkills) && policy.skills && !matchesAnyToolPattern('skill', excluded),
    };
    const scoped = parentAgent && this.hostCtx.get('agentPresets')?.serviceFor?.(parentAgent, 'mcpManager');
    const entries = (scoped ?? this.hostCtx.get('mcpManager'))?.entries?.() ?? {};
    const servers = managedServers(entries, state, classPolicies, excluded);
    return { activePreset, allowed, state, stored, defaults, legacyExcluded, classPolicies, servers, entries, nativeSkills, supportsMcp, planMode };
  }

  resolveCatalog(schemas, options) {
    const { activePreset, allowed, state, stored, defaults, legacyExcluded, classPolicies, servers, nativeSkills, supportsMcp, planMode } =
      options.delivery ?? this.resolveDelivery(options);
    const { inspect = true, hasStep = true, staticCatalog = false } = options;
    const config = { ...this.config, planMode, bridgeMcpTools: true };
    const candidates = schemas.filter(({ name }) => name !== SESSION_HISTORY_TOOL_NAME &&
      classifyTool(name) !== 'workspace' && shouldBridgeTool(name, config));
    const names = candidates.map(entry => entry.name);
    const baseline = defaults?.disabledTools ?? collectDefaultDisabledTools(names);
    state.disabledTools = stored.disabledTools ?? normalizeDisabledTools([
      ...legacyExcluded, ...expandProviderToolRules(baseline, names),
    ]);
    const managed = [HOST_MCP_SERVER_NAME, ...servers.keys()].sort((left, right) => right.length - left.length);
    const owner = name => managed.find(server => name.startsWith(publicPrefix(server)));
    const enabled = name => {
      if (!allowed || matchesAnyToolPattern(name, state.disabledTools)) return false;
      switch (classifyTool(name)) {
        case 'mcp': return classPolicies.mcp && !owner(name) && !state.disabledMcpServers.some(server => name.startsWith(publicPrefix(server)));
        case 'skills': return !nativeSkills && classPolicies.skills && (name === 'skill' || !state.disabledSkills.includes(name.slice(6)));
        default: return state.tools;
      }
    };
    const catalog = buildBridgedToolCatalog(candidates.filter(entry => enabled(entry.name)), config);
    const historyRecallSupported = Boolean(hasStep && supportsMcp && activePreset !== 'minimal' && shouldBridgeTool(SESSION_HISTORY_TOOL_NAME, config));
    if (matchesAnyToolPattern(SESSION_HISTORY_TOOL_NAME, state.disabledTools)) state.historyRecall = false;
    if (allowed && historyRecallSupported && state.historyRecall && !catalog.mcpToDsh.has(SESSION_HISTORY_TOOL_NAME)) {
      catalog.mcpTools.push(SESSION_HISTORY_TOOL_DESCRIPTOR);
    }
    if (!inspect) return { catalog, effectiveState: state };
    const tools = [];
    const preview = buildBridgedToolCatalog(candidates, config);
    for (const { name, description } of candidates) {
      const category = classifyTool(name);
      const row = { name, description: summarizeToolDescription(description), enabled: enabled(name) };
      if (category === 'mcp') {
        const server = owner(name) ?? name.slice(5).split('__')[0];
        if (server === HOST_MCP_SERVER_NAME) continue;
        if (!servers.has(server)) servers.set(server, { name: server, enabled: classPolicies.mcp && !state.disabledMcpServers.includes(server), tools: [] });
        const group = servers.get(server);
        group.tools.push({ ...row, enabled: group.enabled && (group.transport ? true : row.enabled), fullName: name, name: name.slice(server.length + 7) });
      } else if (category === 'host' && supportsMcp) {
        const tag = officialToolTag(name);
        tools.push({ ...row, category: classifyBridgedTool(name), mcpName: catalog.dshToMcp.get(name) ?? preview.dshToMcp.get(name), ...(tag ? { tag } : {}) });
      }
    }
    tools.sort((left, right) => Number(Boolean(right.tag)) - Number(Boolean(left.tag)));
    for (const server of servers.values()) {
      if (staticCatalog) server.enabled = !server.disabledReason;
      else if (!server.enabled && !server.disabledReason) {
        server.disabledReason = !supportsMcp ? 'driver-unsupported' : planMode ? 'plan-mode'
          : !classPolicies.mcp ? 'class-off' : 'session-disabled';
      }
    }
    return { catalog, effectiveState: state, classPolicies, tools, mcpServers: [...servers.values()], historyRecallSupported,
      hasSessionOverrides: !sessionBridgeStateEquals(stored, DEFAULT_SESSION_BRIDGE_STATE) };
  }

  async inspectCatalog(requestedPresetId) {
    const presets = this.hostCtx.get('agentPresets');
    const defaultPresetId = presets?.defaultId || 'standard';
    const presetId = requestedPresetId?.trim() || defaultPresetId;
    const result = { presetId, defaultPresetId, bridgeSupported: presetId !== 'minimal', globalEnabled: this.config.enabled,
      globalBridgeMcp: this.config.bridgeMcpTools !== false, globalBridgeSkills: this.config.bridgeSkills !== false,
      presets: (await presets?.list?.() ?? []).map(({ id, name }) => ({ id, name: name || id, isDefault: id === defaultPresetId })),
      tools: [], skills: [], skillGroups: [], mcpServers: [] };
    if (!result.bridgeSupported) return result;
    const lease = await presets?.acquireScope?.(presetId);
    try {
      if (!lease?.key && (presets?.acquireScope || presetId !== defaultPresetId)) throw new Error('Preset scope unavailable');
      const service = this.hostCtx.get('tools');
      const declarations = service?.getAll(lease?.key) ?? [];
      const schemas = bridgeSchemas(service, { declarations, agent: lease?.key }, this.hostCtx.logger);
      const { tools, mcpServers, classPolicies, effectiveState } = this.resolveCatalog(schemas, { presetId, staticCatalog: true });
      const skills = await this.hostCtx.get('skills')?.list?.({ scope: lease?.key }) ?? [];
      const view = buildSkillGroups(skills.filter(skill => skill.invocation?.modelInvocable !== false), classPolicies, effectiveState);
      return { ...result, tools, mcpServers, skills: view.skills, skillGroups: view.groups };
    } finally {
      if (lease?.[Symbol.asyncDispose]) await lease[Symbol.asyncDispose]();
      else await lease?.dispose?.();
    }
  }

  async handleBridgeCatalogRequest(request) {
    if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405 });
    try {
      const presetId = new URL(request.url).searchParams.get('presetId');
      return Response.json(await this.inspectCatalog(presetId), { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      return Response.json({ error: error.message }, { status: 500 });
    }
  }

  async inspectSessionTools(sessionId) {
    const parentAgent = this.hostCtx.get('agents')?.get(sessionId);
    const session = parentAgent?.session ?? this.resolveSession(sessionId);
    const presetId = this.resolveAgentPresetId(parentAgent, session);
    const planMode = this.resolvePlanModeActive(parentAgent, session);
    const hostContextSupported = presetId !== 'minimal';
    const service = parentAgent && hostContextSupported && this.resolveToolsService(parentAgent);
    const toolStep = captureTools(service, parentAgent, this.hostCtx.logger);
    const schemas = bridgeSchemas(service, toolStep, this.hostCtx.logger);
    const providerId = parentAgent?.model?.current?.()?.provider;
    const nativeSkills = this.hostCtx.get('externalAgents')?.getDriverByProvider?.(providerId)?.capabilities?.skills === true;
    const { catalog, ...inspection } = this.resolveCatalog(schemas, { sessionId, session, presetId, planMode, parentAgent,
      providerId, nativeSkills, supportsMcp: this.resolveDriverSupportsMcp(parentAgent), hasStep: Boolean(toolStep) });
    const cwd = (session && this.hostCtx.get('workingDirectory')?.get(session)) || parentAgent?.workingDirectory?.current?.() || session?.header?.cwd || process.cwd();
    const permission = parentAgent?.permission?.current?.() || session?.header?.permission || 'default';
    const skills = toolStep ? await collectVisibleSkills(this.hostCtx, parentAgent, cwd) : [];
    const view = buildSkillGroups(skills, inspection.classPolicies, inspection.effectiveState);
    let hostContextPreview = '';
    if (toolStep && this.config.enabled && inspection.effectiveState.enabled && inspection.effectiveState.hostContext) {
      try {
        hostContextPreview = await buildDshHostEnvironmentBlock({ hostCtx: this.hostCtx, parentAgent, toolStep,
          turnContext: { sessionId, agentPresetId: presetId, planMode, cwd, permission },
          bridgedTools: catalog.mcpTools, mcpToDsh: catalog.mcpToDsh, dshToMcp: catalog.dshToMcp,
          disabledSkills: inspection.effectiveState.disabledSkills,
          globalInstructions: Boolean(this.config.globalInstructions),
          mcpServerName: HOST_MCP_SERVER_NAME, mcpBridged: catalog.mcpTools.length > 0 });
      } catch {}
    }
    return { ...inspection, presetId, planMode, hostContextSupported, hostContextPreview, skills: view.skills, skillGroups: view.groups };
  }

  async sessionView(sessionId) {
    const { effectiveState, ...inspection } = await this.inspectSessionTools(sessionId);
    const { tools, ...state } = effectiveState;
    return { sessionId, ...state, toolsEnabled: tools, ...inspection, globalEnabled: Boolean(this.config.enabled) };
  }

  /**
   * Persist a per-session host bridge setting (`enabled`, `hostContext`, `disabledTools`)
   * into the Session log. Appending a non-surface log event preserves blank-session status.
   * @param {string} sessionId
   * @param {{ enabled?: boolean; hostContext?: boolean; disabledTools?: string[] }} patch
   */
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
    if (!this.config.enabled && (patch.enabled === true || patch.hostContext === true)) {
      const error = new Error('Host bridging is disabled globally and cannot be enabled per session');
      error.status = 400;
      throw error;
    }
    if (presetId === 'minimal' && (patch.enabled === true || patch.hostContext === true)) {
      const error = new Error('Minimal mode does not support Harness host bridging');
      error.status = 400;
      throw error;
    }
    const invalid = message => { throw Object.assign(new TypeError(message), { status: 400 }); };
    if (![...SWITCHES, ...LISTS, 'classOverrides'].some(key => key in patch) && patch.reset !== true) invalid('Missing bridge patch');
    for (const key of SWITCHES) if (key in patch && typeof patch[key] !== 'boolean') invalid(key + ' must be a boolean');
    for (const key of LISTS) {
      if (!(key in patch)) continue;
      const list = patch[key];
      if (!Array.isArray(list) || list.length > 512 || list.some(value => typeof value !== 'string')) invalid(key + ' must be an array of strings (max 512 items)');
    }
    if ('classOverrides' in patch) {
      const classes = patch.classOverrides;
      if (!classes || typeof classes !== 'object' || Array.isArray(classes) ||
          Object.keys(classes).length !== Object.keys(normalizeSessionClassOverrides(classes)).length) invalid('Invalid classOverrides');
    }
    const current = this.getSessionBridgeState(normalizedId, session);
    const next = patch.reset === true ? DEFAULT_SESSION_BRIDGE_STATE : normalizeSessionBridgeState({ ...current, ...patch });
    if (!sessionBridgeStateEquals(current, next)) {
      if (typeof session.append === 'function') {
        appendPluginRecord(session, HOST_BRIDGE_SESSION_EVENT_TYPE, patch.reset === true ? { reset: true } : { ...next, classOverrides: next.classOverrides ?? {} });
        await this.hostCtx.get('sessions')?.flush?.(session);
      } else {
        this.sessionOverridesFallback.set(normalizedId, next);
      }
    }
    return this.sessionView(normalizedId);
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
      return Response.json(await this.sessionView(sessionId), { headers: { 'cache-control': 'no-store' } });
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
    try {
      const result = await this.updateSessionBridgeState(sessionId, body);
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

  async executeHostBatch(toolsService, input, { onToolBatch, track }) {
    const agents = input.agent?.ctx?.get?.('agents') ?? this.hostCtx.get?.('agents');
    const run = () => toolsService.execute(input);
    let batch;
    try {
      const operation = Promise.resolve(agents?.withInitiator ? agents.withInitiator(input.agent, run) : run());
      batch = await (track ? track(operation) : operation);
    } catch (error) {
      if (error instanceof ToolBatchExecutionError) onToolBatch?.(error.partial);
      throw error;
    }
    onToolBatch?.(batch);
    return batch;
  }

  async activateVisibleSkills(agent, toolsService, skills, turnContext) {
    const activated = this.activatedSkills.get(agent) ?? new Set();
    const pending = skills.filter(skill => !activated.has(skill.name));
    if (!pending.length) return;
    const toolStep = captureTools(toolsService, agent, this.hostCtx.logger);
    if (!toolStep?.declarations.some(entry => entry.name === 'skill')) return;
    const calls = pending.map(({ name }) => ({
      id: ToolCallId(`dsh_skill_activate_${randomUUID()}`), name: 'skill', arguments: JSON.stringify({ name }),
    }));
    const { signal } = turnContext;
    signal?.throwIfAborted();
    turnContext.beforeTool?.({ preparation: true });
    const batch = await this.executeHostBatch(toolsService, { calls, agent, signal, toolStep }, turnContext);
    for (const [index, call] of calls.entries()) {
      const result = batch.results.find(outcome => outcome.callId === call.id)?.result;
      if (result?.isError === false) activated.add(pending[index].name);
    }
    this.activatedSkills.set(agent, activated);
  }

  async prepareTurn(turnContext) {
    if (!this.config.enabled) return undefined;
    const parentAgent = this.hostCtx.get?.('agents')?.get?.(turnContext.sessionId);
    if (!parentAgent) return undefined;
    if (!this.isSessionBridgeEnabled(turnContext.sessionId, parentAgent.session)) return undefined;
    const activePresetId =
      turnContext.agentPresetId || this.resolveAgentPresetId(parentAgent, parentAgent.session);
    if (activePresetId === 'minimal') {
      return undefined;
    }

    const toolsService = this.resolveToolsService(parentAgent);
    const delivery = this.resolveDelivery({
      sessionId: turnContext.sessionId, session: parentAgent.session, parentAgent, presetId: activePresetId,
      providerId: turnContext.providerId || turnContext.modelSelection?.provider || parentAgent.model?.current?.()?.provider,
      planMode: Boolean(turnContext.planMode), supportsMcp: turnContext.capabilities?.mcpServers !== false,
      nativeSkills: turnContext.capabilities?.skills === true && typeof turnContext.addSkill === 'function',
    });
    for (const [name, server] of delivery.servers) {
      if (server.enabled) turnContext.addMcpServer(name, delivery.entries[name]);
    }
    if (delivery.nativeSkills && delivery.classPolicies.skills) {
      const skills = await collectVisibleSkillDefinitions(this.hostCtx, parentAgent, turnContext.cwd, turnContext.signal, delivery.state.disabledSkills);
      for (const skill of skills) turnContext.addSkill(skill);
      if (skills.length && this.config.activateSkillGatedTools !== false && delivery.state.tools && delivery.supportsMcp && !delivery.planMode) {
        await this.activateVisibleSkills(parentAgent, toolsService, skills, turnContext);
      }
    }
    turnContext.signal?.throwIfAborted();
    // Pin the Agent's selected root. Program-only tools are never direct MCP tools.
    const toolStep = captureTools(toolsService, parentAgent, this.hostCtx.logger);
    const schemas = bridgeSchemas(toolsService, toolStep, this.hostCtx.logger);
    let bridgeHandle;
    try {
      const { catalog, effectiveState: sessionState } = this.resolveCatalog(schemas, {
        delivery, inspect: false, hasStep: Boolean(toolStep),
      });
      const includeHistoryTool = catalog.mcpTools.includes(SESSION_HISTORY_TOOL_DESCRIPTOR);
      const canBridgeMcp =
        Boolean(toolsService) &&
        catalog.mcpTools.length > 0 &&
        turnContext.capabilities?.mcpServers !== false;

      if (canBridgeMcp) {
        bridgeHandle = await this.openForCatalog({
          parentAgent,
          toolsService,
          toolStep,
          catalog,
          disabledSkills: sessionState.disabledSkills,
          signal: turnContext.signal,
          onToolBatch: turnContext.onToolBatch,
          beforeTool: turnContext.beforeTool,
          track: turnContext.track,
        });
        turnContext.addMcpServer(HOST_MCP_SERVER_NAME, bridgeHandle.config, { historyToolAvailable: includeHistoryTool });
      }

      const hostEnvBlock = sessionState.hostContext
        ? await buildDshHostEnvironmentBlock({
            hostCtx: this.hostCtx,
            parentAgent,
            turnContext,
            toolStep,
            disabledSkills: sessionState.disabledSkills,
            globalInstructions: Boolean(this.config.globalInstructions),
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
            turnContext.onConfirmed?.(() => this.rememberContextHash(cacheKey, hash));
          }
        }
      }

      if (!bridgeHandle) {
        return undefined;
      }

      return () => {
        try { bridgeHandle.close(); } catch {}
      };
    } catch (error) {
      bridgeHandle?.close();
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
   * Open an ephemeral authenticated local MCP bridge serving `catalog` via `toolsService.execute`.
   * @param {{ parentAgent: any; toolsService: any; toolStep: any; catalog: { mcpTools: any[]; mcpToDsh: Map<string, string> }; signal: AbortSignal }} params
   */
  async openForCatalog({ parentAgent, toolsService, toolStep, catalog, disabledSkills, signal, beforeTool, onToolBatch, track }) {
    const bridge = await openLocalMcpBridge({
      serverName: HOST_MCP_SERVER_NAME,
      listTools: () => catalog.mcpTools,
      callTool: async (mcpToolName, args) => {
        signal.throwIfAborted();
        beforeTool?.();
        if (mcpToolName === SESSION_HISTORY_TOOL_NAME && catalog.mcpTools.includes(SESSION_HISTORY_TOOL_DESCRIPTOR)) {
          return executeSessionHistoryTool(parentAgent?.session, args);
        }
        const dshToolName = catalog.mcpToDsh.get(mcpToolName);
        if (dshToolName === 'skill' && disabledSkills?.includes(args?.name)) {
          return { content: [{ type: 'text', text: 'Skill disabled by bridge policy' }], isError: true };
        }
        if (!dshToolName) {
          return {
            content: [{ type: 'text', text: `Unknown DSH host tool "${mcpToolName}"` }],
            isError: true,
          };
        }
        const ptc = toolStep.declarations.some(entry => entry.name === 'run_code');
        const payload = JSON.stringify(args ?? {});
        // Serialize both inputs as string literals. MCP never supplies program text.
        const argsJson = ptc ? JSON.stringify({
          description: 'DSH host tool ' + dshToolName,
          code: 'inspect(await tools[' + JSON.stringify(dshToolName) + '](JSON.parse(' +
            JSON.stringify(payload) + ')))',
        }) : payload;
        const callId = ToolCallId(`dsh_host_${randomUUID().slice(0, 12)}`);
        const batchInput = {
          calls: [{ id: callId, name: ptc ? 'run_code' : dshToolName, arguments: argsJson }],
          signal,
          agent: parentAgent,
          ...(toolStep ? { toolStep } : {}),
        };
        const batch = await this.executeHostBatch(toolsService, batchInput, { onToolBatch, track });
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
      if (!this.openClosers.delete(wrappedClose)) return;
      signal.removeEventListener('abort', wrappedClose);
      bridge.close();
    };
    this.openClosers.add(wrappedClose);
    if (signal.aborted) wrappedClose();
    else signal.addEventListener('abort', wrappedClose, { once: true });
    return {
      ...bridge,
      close: wrappedClose,
    };
  }
}

export default ExternalHostBridgeService;
