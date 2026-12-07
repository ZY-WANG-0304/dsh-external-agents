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
const MAX_TRACKED_CONTEXT_SESSIONS = 256;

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
  }

  async [Service.init]() {
    this.ctx.effect(() => () => {
      for (const close of this.openClosers) {
        try { close(); } catch {}
      }
      this.openClosers.clear();
      this.lastContextHashBySession.clear();
      this.directPipelines = new WeakMap();
    }, 'externalHostBridge.cleanup');

    this.ctx.inject(['externalAgents'], (extCtx) => {
      extCtx.externalAgents.registerTurnContributor({
        id: 'dsh-external-host-bridge',
        prepare: async (turnContext) => this.prepareTurn(turnContext),
      });
    });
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

      const catalog = buildBridgedToolCatalog(schemas, {
        ...this.config,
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

      const hostEnvBlock = await buildDshHostEnvironmentBlock({
        hostCtx: this.hostCtx,
        parentAgent,
        turnContext,
        toolSet,
        bridgedTools: catalog.mcpTools,
        mcpToDsh: catalog.mcpToDsh,
        dshToMcp: catalog.dshToMcp,
        mcpServerName: HOST_MCP_SERVER_NAME,
        mcpBridged: Boolean(bridgeHandle),
      });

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
