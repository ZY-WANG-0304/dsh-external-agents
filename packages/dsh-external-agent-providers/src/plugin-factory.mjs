/**
 * Shared Cordis plugin factory for built-in CLI driver subpath plugins
 * (`dsh-external-agent-providers/codex`, `/claude`, `/antigravity`).
 */

import z from '@deepseek-ai/schemastery';

/**
 * Create a standalone Cordis driver plugin that registers one ExternalAgentDriver
 * into `ctx.externalAgents` with independent per-driver configuration and lifecycle.
 *
 * @param {{ name: string; createDriver: (options?: { binaryPath?: string }) => any; createSessionImporter?: (driver: any) => any }} options
 */
export function createCliDriverPlugin({ name, createDriver, createSessionImporter }) {
  const Config = z.object({
    binaryPath: z.string().default(''),
    discoverOnStart: z.boolean().default(true),
    exposeUnavailable: z.boolean().default(false),
  });

  function apply(ctx, config = {}) {
    const driver = createDriver({
      binaryPath: config.binaryPath || undefined,
    });
    ctx.externalAgents.registerDriver(driver, {
      discoverOnStart: config.discoverOnStart !== false,
      exposeUnavailable: Boolean(config.exposeUnavailable),
      binaryPath: config.binaryPath || '',
    });
    if (typeof createSessionImporter === 'function') {
      ctx.externalAgents.registerSessionImporter?.(createSessionImporter(driver));
    }
  }

  const plugin = {
    name,
    inject: ['externalAgents'],
    Config,
    apply,
  };

  return { plugin, Config, apply };
}
