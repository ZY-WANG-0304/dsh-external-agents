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
import { Service, symbols as cordisSymbols } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session';
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline';
import z from '@deepseek-ai/schemastery';
import { openLocalMcpBridge } from './bridge.mjs';
import { buildDshHostEnvironmentBlock } from './host-context.mjs';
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

export { openLocalMcpBridge } from './bridge.mjs';
export { buildDshHostEnvironmentBlock } from './host-context.mjs';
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
const MAX_TRACKED_CONTEXT_SESSIONS = 256;
const EMPTY_LIST = Object.freeze([]);
const DEFAULT_SESSION_BRIDGE_STATE = Object.freeze({
  enabled: true,
  hostContext: true,
  disabledTools: EMPTY_LIST,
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
  const disabledTools = normalizeDisabledTools(raw.disabledTools);
  if (enabled && hostContext && disabledTools.length === 0) {
    return DEFAULT_SESSION_BRIDGE_STATE;
  }
  return Object.freeze({ enabled, hostContext, disabledTools });
}

function sessionBridgeStateEquals(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.enabled !== b.enabled || a.hostContext !== b.hostContext) return false;
  if (a.disabledTools.length !== b.disabledTools.length) return false;
  for (let i = 0; i < a.disabledTools.length; i += 1) {
    if (a.disabledTools[i] !== b.disabledTools[i]) return false;
  }
  return true;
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
  stateVersion: 2,
  stateSchema: sessionBridgeStateSchema,
  init: () => DEFAULT_SESSION_BRIDGE_STATE,
  apply: (state, event) => {
    const record = pluginRecordOf(event);
    if (!record || record.type !== HOST_BRIDGE_SESSION_EVENT_TYPE) return state;
    const data = record.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return state;
    const next = normalizeSessionBridgeState({
      enabled: typeof data.enabled === 'boolean' ? data.enabled : state?.enabled,
      hostContext: typeof data.hostContext === 'boolean' ? data.hostContext : state?.hostContext,
      disabledTools: Array.isArray(data.disabledTools) ? data.disabledTools : state?.disabledTools,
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
    bridgeWebTools: z.boolean().default(false),
    bridgeMcpTools: z.boolean().default(true),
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
   * Inspect the active external driver's native MCP servers and skills for a session.
   * @param {any} parentAgent
   * @param {string} cwd
   */
  async resolveDriverNativeContext(parentAgent, cwd) {
    const providerId = parentAgent?.model?.current?.()?.provider;
    if (!providerId) return null;
    const externalAgents = this.hostCtx.get?.('externalAgents');
    const driver = externalAgents?.getDriverByProvider?.(providerId);
    if (!driver || typeof driver.inspectNativeContext !== 'function') return null;
    try {
      const inspected = await driver.inspectNativeContext({ cwd });
      if (!inspected || typeof inspected !== 'object') return null;
      return {
        mcpServers: Array.isArray(inspected.mcpServers) ? inspected.mcpServers : [],
        skillNames: Array.isArray(inspected.skillNames) ? inspected.skillNames : [],
      };
    } catch {
      return null;
    }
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
    if (!parentAgent || presetId === 'minimal') {
      return { tools: [], presetId, planMode, hostContextSupported, hostContextPreview: '' };
    }
    const driverSupportsMcp = this.resolveDriverSupportsMcp(parentAgent);
    const toolsService = this.resolveToolsService(parentAgent);
    if (!toolsService) {
      return { tools: [], presetId, planMode, hostContextSupported, hostContextPreview: '' };
    }
    const cwd =
      (session && this.hostCtx.get('workingDirectory')?.get(session)) ||
      (typeof parentAgent.workingDirectory?.current === 'function' && parentAgent.workingDirectory.current()) ||
      session?.header?.cwd ||
      process.cwd();
    const nativeContext = await this.resolveDriverNativeContext(parentAgent, cwd);

    let toolSet = undefined;
    let schemas = [];
    try {
      const currentSelection = parentAgent.model?.current?.();
      const modelSelection =
        currentSelection && typeof currentSelection.provider === 'string' && currentSelection.provider
          ? currentSelection
          : { provider: 'external', model: currentSelection?.model || 'default' };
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

      const catalog = buildBridgedToolCatalog(schemas, {
        ...this.config,
        nativeMcpServers: nativeContext?.mcpServers,
        planMode,
      });
      const schemaByName = new Map();
      for (const schema of schemas || []) {
        if (schema && typeof schema.name === 'string') {
          schemaByName.set(schema.name, schema);
        }
      }

      const sessionState = this.getSessionBridgeState(sessionId, parentAgent.session);
      const disabledSet = new Set(sessionState.disabledTools);
      const tools = driverSupportsMcp
        ? catalog.mcpTools.map((mcpTool) => {
            const dshName = catalog.mcpToDsh.get(mcpTool.name) || mcpTool.name;
            const schema = schemaByName.get(dshName);
            return {
              name: dshName,
              mcpName: mcpTool.name,
              category: classifyBridgedTool(dshName),
              description: summarizeToolDescription(schema?.description || mcpTool.description),
              enabled: !disabledSet.has(dshName),
            };
          })
        : [];

      let hostContextPreview = '';
      try {
        const activeMcpTools = [];
        const activeMcpToDsh = new Map();
        const activeDshToMcp = new Map();
        for (const mcpTool of catalog.mcpTools) {
          const dshName = catalog.mcpToDsh.get(mcpTool.name) || mcpTool.name;
          if (disabledSet.has(dshName)) continue;
          activeMcpToDsh.set(mcpTool.name, dshName);
          activeDshToMcp.set(dshName, mcpTool.name);
          if (driverSupportsMcp) {
            activeMcpTools.push(mcpTool);
          }
        }
        const permission =
          (typeof parentAgent.permission?.current === 'function' && parentAgent.permission.current()) ||
          session?.header?.permission ||
          'default';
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
          nativeContext,
        });
      } catch {
        hostContextPreview = '';
      }

      return {
        tools,
        presetId,
        planMode,
        hostContextSupported,
        hostContextPreview,
      };
    } finally {
      if (toolSet && typeof toolSet.dispose === 'function') {
        try { toolSet.dispose(); } catch {}
      }
    }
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
    const current = this.getSessionBridgeState(normalizedId, session);
    const next = normalizeSessionBridgeState({
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      hostContext: typeof patch.hostContext === 'boolean' ? patch.hostContext : current.hostContext,
      disabledTools: Array.isArray(patch.disabledTools) ? patch.disabledTools : current.disabledTools,
    });
    if (!sessionBridgeStateEquals(current, next)) {
      if (typeof session.append === 'function') {
        appendPluginRecord(session, HOST_BRIDGE_SESSION_EVENT_TYPE, {
          enabled: next.enabled,
          hostContext: next.hostContext,
          disabledTools: [...next.disabledTools],
        });
        const sessionsService = this.hostCtx.get?.('sessions');
        if (typeof sessionsService?.flush === 'function') {
          await sessionsService.flush(session);
        }
      } else {
        this.sessionOverridesFallback.set(normalizedId, next);
      }
    }
    const resolved = this.getSessionBridgeState(normalizedId, session);
    const inspection = await this.inspectSessionTools(normalizedId);
    return {
      sessionId: normalizedId,
      enabled: resolved.enabled,
      hostContext: resolved.hostContext,
      disabledTools: [...resolved.disabledTools],
      tools: inspection.tools,
      presetId: inspection.presetId,
      planMode: inspection.planMode,
      hostContextSupported: inspection.hostContextSupported,
      hostContextPreview: inspection.hostContextPreview,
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
      const state = this.getSessionBridgeState(sessionId, session);
      const inspection = await this.inspectSessionTools(sessionId);
      return Response.json(
        {
          sessionId,
          enabled: state.enabled,
          hostContext: state.hostContext,
          disabledTools: [...state.disabledTools],
          tools: inspection.tools,
          presetId: inspection.presetId,
          planMode: inspection.planMode,
          hostContextSupported: inspection.hostContextSupported,
          hostContextPreview: inspection.hostContextPreview,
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
    const hasDisabledTools = Array.isArray(body.disabledTools);
    if (body.disabledTools !== undefined && !hasDisabledTools) {
      return Response.json(
        { error: 'disabledTools must be an array of strings (max 512 items)' },
        { status: 400 },
      );
    }
    if (!hasEnabled && !hasHostContext && !hasDisabledTools) {
      return Response.json(
        { error: 'At least one of enabled, hostContext, or disabledTools must be provided' },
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
    try {
      const result = await this.updateSessionBridgeState(sessionId, {
        ...(hasEnabled ? { enabled: body.enabled } : {}),
        ...(hasHostContext ? { hostContext: body.hostContext } : {}),
        ...(hasDisabledTools ? { disabledTools: body.disabledTools } : {}),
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
   * Resolve visible admitted tools for `parentAgent`, filter against bridge policy,
   * open `dsh_host` MCP server if eligible tools exist, and inject `<dsh-host-environment>`.
   * @param {any} turnContext
   */
  async prepareTurn(turnContext) {
    if (!this.config.enabled) return undefined;
    const parentAgent = this.hostCtx.get?.('agents')?.get?.(turnContext.sessionId);
    if (!parentAgent) return undefined;
    const sessionState = this.getSessionBridgeState(turnContext.sessionId, parentAgent.session);
    if (!sessionState.enabled) {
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

      const mergedExcludeTools = [
        ...(Array.isArray(this.config.excludeTools) ? this.config.excludeTools : []),
        ...sessionState.disabledTools,
      ];
      const nativeContext = turnContext.nativeContext ?? null;
      const catalog = buildBridgedToolCatalog(schemas, {
        ...this.config,
        excludeTools: mergedExcludeTools,
        nativeMcpServers: nativeContext?.mcpServers,
        planMode: Boolean(turnContext.planMode),
      });
      const canBridgeMcp =
        Boolean(toolsService) &&
        catalog.mcpTools.length > 0 &&
        turnContext.capabilities?.mcpServers !== false;

      let bridgeHandle = null;
      if (canBridgeMcp) {
        bridgeHandle = await this.openForCatalog({
          parentAgent,
          toolsService,
          toolSet,
          catalog,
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
            nativeContext,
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
   * Open an ephemeral authenticated local MCP bridge serving `catalog` via `toolsService.execute`.
   * @param {{ parentAgent: any; toolsService: any; toolSet: any; catalog: { mcpTools: any[]; mcpToDsh: Map<string, string> }; signal: AbortSignal }} params
   */
  async openForCatalog({ parentAgent, toolsService, toolSet, catalog, signal }) {
    const pipeline = this.getDirectPipeline(parentAgent, toolsService);
    const bridge = await openLocalMcpBridge({
      serverName: HOST_MCP_SERVER_NAME,
      listTools: () => catalog.mcpTools,
      callTool: async (mcpToolName, args) => {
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
