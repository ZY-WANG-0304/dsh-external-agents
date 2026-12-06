/**
 * Compatibility barrel & convenience helpers over the zero-DSH `runtime-kit`
 * and built-in `ExternalAgentDriver` v1 modules (`codex`, `claude`, `antigravity`).
 */

import { createAntigravityDriver } from './drivers/antigravity.mjs';
import { createClaudeDriver } from './drivers/claude.mjs';
import { createCodexDriver } from './drivers/codex.mjs';
import { findBinaryExecutable } from './runtime-kit.mjs';

export { searchPaths, stopProcess, findBinaryExecutable, spawnJsonLineProcess } from './runtime-kit.mjs';
export { createCodexDriver, readCodexModelsCache } from './drivers/codex.mjs';
export { createClaudeDriver } from './drivers/claude.mjs';
export { createAntigravityDriver } from './drivers/antigravity.mjs';

/** Canonical built-in CLI engine identifiers. */
export const CLI_ENGINES = Object.freeze(['codex', 'claude', 'antigravity']);

/** Binary names per built-in CLI engine. */
export const CLI_BINARIES = Object.freeze({
  codex: 'codex',
  claude: 'claude',
  antigravity: 'agy',
});

/** DSH virtual LLM provider route -> engine mapping for built-in drivers. */
export const PROVIDER_ROUTE_BY_ENGINE = Object.freeze({
  codex: 'local-codex',
  claude: 'local-claude',
  antigravity: 'local-antigravity',
});

export const ENGINE_BY_PROVIDER_ROUTE = Object.freeze({
  'local-codex': 'codex',
  'local-claude': 'claude',
  'local-antigravity': 'antigravity',
});

export const PROVIDER_DISPLAY_NAMES = Object.freeze({
  'local-codex': 'Codex CLI',
  'local-claude': 'Claude Code',
  'local-antigravity': 'Antigravity',
});

/**
 * Locate an executable binary for a built-in CLI engine.
 * @param {'codex' | 'claude' | 'antigravity'} engine
 * @param {Record<string, string | undefined>} [overrides]
 */
export function findExecutable(engine, overrides = {}) {
  const binaryName = CLI_BINARIES[engine];
  if (!binaryName) return undefined;
  return findBinaryExecutable(binaryName, overrides[engine]);
}

/**
 * Execute one turn using the matching built-in `ExternalAgentDriver` v1.
 * Maintained for direct programmatic callers and backward compatibility.
 * @param {any} run
 */
export async function runExternalCliTurn(run) {
  const factories = {
    codex: createCodexDriver,
    claude: createClaudeDriver,
    antigravity: createAntigravityDriver,
  };
  const factory = factories[run.engine];
  if (!factory) {
    throw new Error(`Unsupported external CLI engine "${run.engine}"`);
  }
  const driver = factory({ binaryPath: run.binaryOverrides?.[run.engine] });
  const mcpServers = run.mcpServers
    ? run.mcpServers
    : run.bridge
      ? { dsh_orchestrator: run.bridge }
      : {};
  const sink = {
    emit(event) {
      if (!event || typeof event !== 'object') return;
      switch (event.type) {
        case 'session_bound':
          run.bind?.(event.sessionId);
          return;
        case 'reasoning_delta':
          run.output?.('reasoning', event.text, event.itemId ? { id: event.itemId } : undefined);
          return;
        case 'text_delta':
          run.output?.('assistant', event.text, {
            ...(event.itemId ? { id: event.itemId } : {}),
            ...(event.phase ? { phase: event.phase } : {}),
            ...(event.replace ? { replace: true } : {}),
          });
          return;
        case 'activity':
          run.activity?.(event.activity ?? event);
          return;
        case 'usage':
          run.usage?.(event.usage ?? event);
          return;
        case 'notice':
          run.output?.('reasoning', event.text);
          return;
        default:
          return;
      }
    },
    async request(req) {
      const allow = Boolean(await run.approve?.(req));
      return {
        kind: 'approval',
        allow,
        ...(allow && req.rawInput !== undefined ? { updatedInput: req.rawInput } : {}),
      };
    },
  };

  const handle = driver.startTurn(
    {
      cwd: run.cwd,
      model: run.model,
      reasoningEffort: run.reasoning,
      permission: run.permission || 'default',
      prompt: run.text,
      attachments: run.attachmentPaths || [],
      externalSessionId: run.session,
      mcpServers,
      env: run.env || {},
      signal: run.signal,
    },
    sink,
  );
  if (typeof handle?.steer === 'function') {
    run.onSteer?.(async (steerText, imagePaths) => {
      await handle.steer(steerText, imagePaths);
    });
  }
  await handle.done;
}
