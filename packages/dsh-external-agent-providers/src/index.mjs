/**
 * Cordis service plugin `dsh-external-agent-providers`:
 * Registers the built-in zero-DSH CLI drivers (Codex, Claude Code, Antigravity)
 * into `ctx.externalAgents` (provided by `dsh-hybrid-agent-loop`).
 *
 * Also preserves the lightweight `ctx.codingCliProviders` facade (`listProviders`,
 * `engineForProvider`, `isExternalProvider`, `setTurnRunner`) for diagnostics and tests.
 */

import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {
  CLI_BINARIES,
  CLI_ENGINES,
  ENGINE_BY_PROVIDER_ROUTE,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_ROUTE_BY_ENGINE,
  createAntigravityDriver,
  createClaudeDriver,
  createCodexDriver,
  findExecutable,
  runExternalCliTurn,
} from './protocol.mjs';

export {
  CLI_BINARIES,
  CLI_ENGINES,
  ENGINE_BY_PROVIDER_ROUTE,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_ROUTE_BY_ENGINE,
  createAntigravityDriver,
  createClaudeDriver,
  createCodexDriver,
  findExecutable,
  runExternalCliTurn,
} from './protocol.mjs';
export {
  findBinaryExecutable,
  searchPaths,
  spawnJsonLineProcess,
  stopProcess,
} from './runtime-kit.mjs';

/**
 * Wrap a driver's `startTurn` so `setTurnRunner(customRunner)` can intercept
 * turns in tests without spawning real CLI processes.
 * @param {any} driver
 * @param {() => any} getCustomRunner
 */
function wrapDriverWithTestHook(driver, getCustomRunner) {
  return {
    ...driver,
    startTurn(input, sink) {
      const customRunner = getCustomRunner();
      if (!customRunner) {
        return driver.startTurn(input, sink);
      }
      let steerFn = null;
      const bridge = input.mcpServers?.dsh_orchestrator;
      const done = Promise.resolve(
        customRunner({
          engine: driver.id,
          cwd: input.cwd,
          text: input.prompt,
          model: input.model,
          reasoning: input.reasoningEffort,
          permission: input.permission,
          session: input.externalSessionId,
          attachmentPaths: input.attachments || [],
          bridge,
          mcpServers: input.mcpServers || {},
          env: input.env || {},
          signal: input.signal,
          bind: (sessionId) => sink.emit({ type: 'session_bound', sessionId }),
          onSteer: (fn) => {
            steerFn = fn;
          },
          output: (role, text, info) => {
            if (role === 'reasoning') {
              sink.emit({
                type: 'reasoning_delta',
                text,
                ...(info?.id ? { itemId: info.id } : {}),
              });
              return;
            }
            sink.emit({
              type: 'text_delta',
              text,
              ...(info?.id ? { itemId: info.id } : {}),
              ...(info?.phase ? { phase: info.phase } : {}),
              ...(info?.replace ? { replace: true } : {}),
            });
          },
          activity: (activity) => sink.emit({ type: 'activity', activity }),
          usage: (usage) => sink.emit({ type: 'usage', usage }),
          approve: async (req) => {
            const res = await sink.request({
              kind: 'approval',
              toolName: req.toolName,
              reason: req.reason,
              detail: req.detail,
              rawInput: req.rawInput,
            });
            return Boolean(res?.allow);
          },
        }),
      ).then(() => undefined);
      return {
        done,
        steer: async (steerText, imagePaths) => {
          if (!steerFn) return false;
          await steerFn(steerText, imagePaths);
          return true;
        },
      };
    },
  };
}

export class CodingCliProvidersService extends Service {
  static inject = ['externalAgents'];

  static Config = z.object({
    discoverOnStart: z.boolean().default(true),
    exposeUnavailable: z.boolean().default(false),
    enableCodex: z.boolean().default(true),
    enableClaude: z.boolean().default(true),
    enableAntigravity: z.boolean().default(true),
    codexBinary: z.string().default(''),
    claudeBinary: z.string().default(''),
    antigravityBinary: z.string().default(''),
  });

  constructor(ctx, config) {
    super(ctx, 'codingCliProviders');
    this.hostCtx = ctx;
    this.config = config;
    this.customRunner = null;
  }

  /** @param {'codex' | 'claude' | 'antigravity'} engine */
  isEngineEnabled(engine) {
    if (engine === 'codex') return this.config.enableCodex !== false;
    if (engine === 'claude') return this.config.enableClaude !== false;
    if (engine === 'antigravity') return this.config.enableAntigravity !== false;
    return false;
  }

  /** @param {string | undefined} provider */
  engineForProvider(provider) {
    return this.hostCtx.externalAgents.getDriverByProvider(provider)?.id;
  }

  /** @param {string | undefined} provider */
  isExternalProvider(provider) {
    return this.hostCtx.externalAgents.isExternalProvider(provider);
  }

  /** @param {typeof runExternalCliTurn | null} runner */
  setTurnRunner(runner) {
    this.customRunner = runner;
  }

  listProviders() {
    return this.hostCtx.externalAgents.listDrivers().map((summary) => ({
      engine: summary.id,
      provider: summary.providerId,
      name: summary.displayName,
      enabled: true,
      available: summary.available,
      binaryPath: summary.binaryPath,
      models: [...summary.models],
      permissions: [...summary.capabilities.permissions],
    }));
  }

  onCatalogUpdated(listener) {
    return this.hostCtx.externalAgents.onCatalogUpdated(listener);
  }

  async [Service.init]() {
    const registerOptions = {
      discoverOnStart: this.config.discoverOnStart !== false,
      exposeUnavailable: Boolean(this.config.exposeUnavailable),
    };
    const getCustomRunner = () => this.customRunner;

    if (this.isEngineEnabled('codex')) {
      this.hostCtx.externalAgents.registerDriver(
        wrapDriverWithTestHook(
          createCodexDriver({ binaryPath: this.config.codexBinary || undefined }),
          getCustomRunner,
        ),
        registerOptions,
      );
    }
    if (this.isEngineEnabled('claude')) {
      this.hostCtx.externalAgents.registerDriver(
        wrapDriverWithTestHook(
          createClaudeDriver({ binaryPath: this.config.claudeBinary || undefined }),
          getCustomRunner,
        ),
        registerOptions,
      );
    }
    if (this.isEngineEnabled('antigravity')) {
      this.hostCtx.externalAgents.registerDriver(
        wrapDriverWithTestHook(
          createAntigravityDriver({ binaryPath: this.config.antigravityBinary || undefined }),
          getCustomRunner,
        ),
        registerOptions,
      );
    }
  }
}

export default CodingCliProvidersService;
