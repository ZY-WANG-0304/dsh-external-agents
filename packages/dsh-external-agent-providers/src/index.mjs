/**
 * Cordis service plugin `dsh-external-agent-providers`:
 * - Discovers installed Codex, Claude Code, and Antigravity CLIs and their live models/efforts.
 * - Registers virtual LlmAdapters (`local-codex`, `local-claude`, `local-antigravity`)
 *   into `ctx.llm` so DSH's native model picker & reasoning selector surface them seamlessly.
 * - Exposes `ctx.codingCliProviders` for `dsh-hybrid-agent-loop`.
 */

import { Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import {
  CLI_BINARIES,
  CLI_ENGINES,
  ENGINE_BY_PROVIDER_ROUTE,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_ROUTE_BY_ENGINE,
  createInitialCatalogs,
  findExecutable,
  runExternalCliTurn,
  startCatalogDiscovery,
} from './protocol.mjs';

export {
  CLI_BINARIES,
  CLI_ENGINES,
  ENGINE_BY_PROVIDER_ROUTE,
  PROVIDER_DISPLAY_NAMES,
  PROVIDER_ROUTE_BY_ENGINE,
  findExecutable,
  runExternalCliTurn,
} from './protocol.mjs';

const DEFAULT_CONTEXT_WINDOWS = Object.freeze({
  codex: 200000,
  claude: 200000,
  antigravity: 200000,
});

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
 * Virtual LlmAdapter registered under `local-codex`, `local-claude`, `local-antigravity`.
 *
 * Metadata methods (`providerInfo`, `listModels`, `resolveModel`) serve DSH's native
 * model picker, reasoning effort selector, and session controller. Direct `stream()` calls
 * fail cleanly with a clear diagnostic because turns on these routes are driven by
 * `dsh-hybrid-agent-loop`'s `ExternalCliDriver`.
 */
export class ExternalCliVirtualAdapter extends LlmAdapter {
  /** @param {CodingCliProvidersService} service */
  constructor(service) {
    super();
    this.service = service;
  }

  /** @param {string} provider */
  providerInfo(provider) {
    return {
      id: provider,
      name: PROVIDER_DISPLAY_NAMES[provider] || provider,
    };
  }

  /** @param {string} provider */
  async listModels(provider) {
    const engine = ENGINE_BY_PROVIDER_ROUTE[provider];
    if (!engine) return [];
    return this.service.listModelsForEngine(engine);
  }

  /**
   * @param {string} provider
   * @param {string} model
   */
  async resolveModel(provider, model) {
    const engine = ENGINE_BY_PROVIDER_ROUTE[provider];
    if (!engine) {
      return { provider, id: model, name: model };
    }
    return this.service.resolveModelForEngine(engine, model);
  }

  /** @param {any} options */
  async *stream(options) {
    throw new LlmError(
      `Provider "${options.provider}" is an external CLI agent route and must be executed by dsh-hybrid-agent-loop.`,
      'UNSUPPORTED_OPERATION',
    );
  }
}

export class CodingCliProvidersService extends Service {
  static inject = ['llm'];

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
    this.config = config;
    this.catalogs = createInitialCatalogs();
    this.adapter = new ExternalCliVirtualAdapter(this);
    /** @type {Set<(engine: string) => void>} */
    this.catalogListeners = new Set();
    this.customRunner = null;
  }

  /** @returns {Record<string, string | undefined>} */
  get binaryOverrides() {
    return {
      codex: this.config.codexBinary || undefined,
      claude: this.config.claudeBinary || undefined,
      antigravity: this.config.antigravityBinary || undefined,
    };
  }

  /**
   * Check whether a given engine is enabled in config.
   * @param {'codex' | 'claude' | 'antigravity'} engine
   */
  isEngineEnabled(engine) {
    if (engine === 'codex') return this.config.enableCodex !== false;
    if (engine === 'claude') return this.config.enableClaude !== false;
    if (engine === 'antigravity') return this.config.enableAntigravity !== false;
    return false;
  }

  /**
   * Resolve engine identifier from a DSH provider route string, or undefined if not external CLI.
   * @param {string | undefined} provider
   * @returns {'codex' | 'claude' | 'antigravity' | undefined}
   */
  engineForProvider(provider) {
    if (!provider) return undefined;
    return ENGINE_BY_PROVIDER_ROUTE[provider];
  }

  /**
   * Return whether a DSH provider route is handled by this plugin suite.
   * @param {string | undefined} provider
   */
  isExternalProvider(provider) {
    return Boolean(this.engineForProvider(provider));
  }

  /**
   * Allow tests or wrappers to inject a custom turn runner without spawning real CLIs.
   * @param {typeof runExternalCliTurn | null} runner
   */
  setTurnRunner(runner) {
    this.customRunner = runner;
  }

  /**
   * Return availability & catalog snapshot for all CLI engines.
   */
  listProviders() {
    return CLI_ENGINES.map((engine) => {
      const binaryPath = findExecutable(engine, this.binaryOverrides);
      const catalog = this.catalogs[engine];
      return {
        engine,
        provider: PROVIDER_ROUTE_BY_ENGINE[engine],
        name: PROVIDER_DISPLAY_NAMES[PROVIDER_ROUTE_BY_ENGINE[engine]],
        enabled: this.isEngineEnabled(engine),
        available: Boolean(binaryPath),
        binaryPath: binaryPath ?? null,
        models: [...catalog.models],
        reasoning: [...catalog.reasoning],
        permissions: [...catalog.permissions],
      };
    });
  }

  /**
   * Return DSH `LlmModelInfo[]` for one external CLI engine.
   * @param {'codex' | 'claude' | 'antigravity'} engine
   */
  listModelsForEngine(engine) {
    const provider = PROVIDER_ROUTE_BY_ENGINE[engine];
    const binaryPath = findExecutable(engine, this.binaryOverrides);
    if (!this.isEngineEnabled(engine)) return [];
    if (!binaryPath && !this.config.exposeUnavailable) return [];

    const catalog = this.catalogs[engine];
    const modelIds =
      catalog.models.length > 0
        ? catalog.models
        : ['default'];

    return modelIds.map((modelId) => ({
      provider,
      id: modelId,
      name:
        modelId === 'default'
          ? `${PROVIDER_DISPLAY_NAMES[provider]} Default`
          : catalog.modelLabels[modelId] || modelId,
      description: binaryPath
        ? `Local CLI (${CLI_BINARIES[engine]})`
        : `Local CLI (${CLI_BINARIES[engine]} — not installed)`,
      inputModalities: engine === 'codex' ? ['text', 'image'] : ['text'],
    }));
  }

  /**
   * Return DSH `LlmResolvedModelInfo` including reasoning efforts for one exact route.
   * @param {'codex' | 'claude' | 'antigravity'} engine
   * @param {string} modelId
   */
  resolveModelForEngine(engine, modelId) {
    const provider = PROVIDER_ROUTE_BY_ENGINE[engine];
    const catalog = this.catalogs[engine];
    const efforts =
      catalog.modelReasoning[modelId]?.length > 0
        ? catalog.modelReasoning[modelId]
        : catalog.reasoning;

    return {
      provider,
      id: modelId,
      name:
        modelId === 'default'
          ? `${PROVIDER_DISPLAY_NAMES[provider]} Default`
          : catalog.modelLabels[modelId] || modelId,
      inputModalities: engine === 'codex' ? ['text', 'image'] : ['text'],
      context: { contextWindow: DEFAULT_CONTEXT_WINDOWS[engine] ?? 200000 },
      ...(efforts.length > 0
        ? {
            reasoning: {
              efforts: efforts.map((effort) => ({
                id: ReasoningEffortId(effort),
                name: formatEffortLabel(effort),
              })),
            },
          }
        : {}),
    };
  }

  /**
   * Execute one external CLI turn using either the injected test runner or the real CLI runner.
   * @param {Parameters<typeof runExternalCliTurn>[0]} options
   */
  runTurn(options) {
    const runner = this.customRunner ?? runExternalCliTurn;
    return runner({
      ...options,
      binaryOverrides: options.binaryOverrides ?? this.binaryOverrides,
    });
  }

  /** @returns {string[]} */
  activeRoutes() {
    const routes = [];
    for (const engine of CLI_ENGINES) {
      if (!this.isEngineEnabled(engine)) continue;
      if (this.config.exposeUnavailable || findExecutable(engine, this.binaryOverrides)) {
        routes.push(PROVIDER_ROUTE_BY_ENGINE[engine]);
      }
    }
    return routes;
  }

  /**
   * Subscribe to catalog updates (used for diagnostics/tests).
   * @param {(engine: string) => void} listener
   */
  onCatalogUpdated(listener) {
    this.catalogListeners.add(listener);
    return () => this.catalogListeners.delete(listener);
  }

  async [Service.init]() {
    const routes = this.activeRoutes();
    if (routes.length > 0) {
      const registration = this.ctx.llm.registerAdapter(routes, this.adapter);
      this.ctx.effect(() => () => registration(), 'codingCliProviders.registerAdapter');
    }

    if (this.config.discoverOnStart) {
      const stopDiscovery = startCatalogDiscovery(
        this.catalogs,
        (engine) => {
          const route = PROVIDER_ROUTE_BY_ENGINE[engine];
          if (route && routes.includes(route)) {
            this.ctx.emit('llm/models-updated', route);
          }
          for (const listener of this.catalogListeners) {
            try { listener(engine); } catch {}
          }
        },
        this.binaryOverrides,
      );
      this.ctx.effect(() => () => stopDiscovery(), 'codingCliProviders.discovery');
    }
  }
}

export default CodingCliProvidersService;
