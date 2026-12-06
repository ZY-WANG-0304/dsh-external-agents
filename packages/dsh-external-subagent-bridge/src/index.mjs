/**
 * Cordis service plugin `dsh-external-subagent-bridge`:
 * Opens an ephemeral, secret-authenticated local socket server per external CLI turn
 * so Codex / Claude / Antigravity can invoke DSH's native `ctx.subagents` via MCP.
 *
 * Registers itself as a `TurnContributor` on `ctx.externalAgents` whenever mounted,
 * keeping the core loop completely decoupled from the subagent bridge.
 */

import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { openLocalMcpBridge } from './bridge.mjs';

export { openLocalMcpBridge } from './bridge.mjs';
export const ORCHESTRATOR_MCP_SERVER_NAME = 'dsh_orchestrator';

export class CodingOrchestratorBridgeService extends Service {
  static inject = [];

  static Config = z.object({
    enabled: z.boolean().default(true),
    defaultSubagentProvider: z.string().default('spawn'),
    maxWaitMs: z.number().min(1000).max(45000).default(45000),
  });

  constructor(ctx, config) {
    super(ctx, 'codingOrchestratorBridge');
    this.hostCtx = ctx;
    this.config = config;
    /** @type {Map<string, { sessionId: string; title: string; status: string; resultPromise: Promise<any>; result?: any; error?: string }>} */
    this.trackedRuns = new Map();
    /** @type {Set<() => void>} */
    this.openClosers = new Set();
  }

  async [Service.init]() {
    this.ctx.effect(() => () => {
      for (const close of this.openClosers) {
        try { close(); } catch {}
      }
      this.openClosers.clear();
    }, 'codingOrchestratorBridge.cleanup');

    this.ctx.inject(['externalAgents'], (extCtx) => {
      extCtx.externalAgents.registerTurnContributor({
        id: 'dsh-external-subagent-bridge',
        prepare: async (turnContext) => {
          if (!this.config.enabled) return undefined;
          if (turnContext.permission === 'readOnly') return undefined;
          if (turnContext.capabilities?.mcpServers === false) return undefined;
          const parentAgent = this.hostCtx.get?.('agents')?.get?.(turnContext.sessionId);
          if (!parentAgent) return undefined;
          const handle = await this.openForAgent(parentAgent, {
            cwd: turnContext.cwd,
            signal: turnContext.signal,
          });
          if (!handle) return undefined;
          turnContext.addMcpServer(ORCHESTRATOR_MCP_SERVER_NAME, handle.config);
          return () => {
            handle.close();
          };
        },
      });
    });
  }

  /**
   * Open an ephemeral MCP bridge bound to `parentAgent` for one external CLI turn.
   * Returns `null` if disabled or if `ctx.subagents` is unavailable.
   * @param {any} parentAgent
   * @param {{ cwd?: string; signal?: AbortSignal }} [options]
   */
  async openForAgent(parentAgent, options = {}) {
    if (!this.config.enabled) return null;
    const subagents = this.hostCtx.get?.('subagents');
    if (!subagents) return null;

    const bridge = await openLocalMcpBridge((name, args) =>
      this.dispatchTool(parentAgent, subagents, name, args, options),
    );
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

  async dispatchTool(parentAgent, subagents, name, args, options) {
    switch (name) {
      case 'delegate_task': {
        const title = String(args.title || 'Subtask');
        const prompt = String(args.task || '').trim();
        if (!prompt) throw new Error('delegate_task requires a non-empty task prompt');
        const providerName = this.config.defaultSubagentProvider || 'spawn';
        const agentOptions =
          args.provider && args.model
            ? {
                provider: String(args.provider),
                model: String(args.model),
                ...(args.reasoning ? { reasoningEffort: String(args.reasoning) } : {}),
              }
            : undefined;
        const controller = new AbortController();
        const signal = options.signal
          ? AbortSignal.any([options.signal, controller.signal])
          : controller.signal;

        const activation = await subagents.startActivation({
          provider: providerName,
          parent: parentAgent,
          prompt: [{ type: 'text', text: prompt }],
          label: title,
          delivery: 'caller',
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(agentOptions ? { agentOptions } : {}),
          signal,
        });
        const sessionId = activation.childId;
        const entry = {
          sessionId,
          name: activation.name,
          title,
          status: 'running',
          controller,
          dispose: activation.dispose,
          resultPromise: activation.result
            .then((result) => {
              entry.status = result?.outcome === 'completed' ? 'completed' : (result?.outcome || 'completed');
              entry.result = result;
              return result;
            })
            .catch((error) => {
              entry.status = 'failed';
              entry.error = error instanceof Error ? error.message : String(error);
              return { error: entry.error };
            }),
        };
        this.trackedRuns.set(sessionId, entry);

        if (args.mode === 'wait') {
          const timeoutMs = Math.min(Number(args.timeoutMs) || this.config.maxWaitMs, this.config.maxWaitMs);
          let timer;
          await Promise.race([
            entry.resultPromise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, timeoutMs);
              timer.unref?.();
            }),
          ]);
          clearTimeout(timer);
        }
        return {
          sessionId,
          name: entry.name,
          title,
          status: entry.status,
          ...(entry.result !== undefined ? { output: entry.result.output ?? entry.result } : {}),
          ...(entry.error !== undefined ? { error: entry.error } : {}),
        };
      }

      case 'task_status': {
        const sessionId = String(args.sessionId || '');
        const entry = this.trackedRuns.get(sessionId);
        if (!entry) throw new Error(`Unknown delegated task "${sessionId}"`);
        return {
          sessionId: entry.sessionId,
          title: entry.title,
          status: entry.status,
          ...(entry.error ? { error: entry.error } : {}),
        };
      }

      case 'task_result': {
        const sessionId = String(args.sessionId || '');
        const entry = this.trackedRuns.get(sessionId);
        if (!entry) throw new Error(`Unknown delegated task "${sessionId}"`);
        return {
          sessionId: entry.sessionId,
          title: entry.title,
          status: entry.status,
          output: entry.result?.output ?? null,
          ...(entry.error ? { error: entry.error } : {}),
        };
      }

      case 'task_cancel': {
        const sessionId = String(args.sessionId || '');
        subagents.interrupt(sessionId, { kind: 'ancestor', agent: parentAgent });
        const entry = this.trackedRuns.get(sessionId);
        if (entry && entry.status === 'running') entry.status = 'cancelled';
        return { sessionId, cancelled: true };
      }

      case 'task_wait': {
        const sessionIds = Array.isArray(args.sessionIds) ? args.sessionIds.map(String) : [];
        const entries = sessionIds.map((id) => this.trackedRuns.get(id)).filter(Boolean);
        if (entries.length === 0) throw new Error('No matching delegated tasks found for task_wait');
        const timeoutMs = Math.min(Number(args.timeoutMs) || this.config.maxWaitMs, this.config.maxWaitMs);
        const waiter =
          args.mode === 'all'
            ? Promise.all(entries.map((entry) => entry.resultPromise))
            : Promise.race(entries.map((entry) => entry.resultPromise));
        let timer;
        await Promise.race([
          waiter,
          new Promise((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        return {
          tasks: entries.map((entry) => ({
            sessionId: entry.sessionId,
            title: entry.title,
            status: entry.status,
            ...(entry.error ? { error: entry.error } : {}),
          })),
        };
      }

      default:
        throw new Error(`Unsupported orchestrator tool "${name}"`);
    }
  }
}

export default CodingOrchestratorBridgeService;
