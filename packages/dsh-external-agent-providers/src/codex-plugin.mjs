/**
 * Standalone Cordis driver plugin `dsh-external-agent-providers/codex`.
 */

import { createCodexDriver } from './drivers/codex.mjs';
import { createCodexSessionImporter } from './importers/codex.mjs';
import { createCliDriverPlugin } from './plugin-factory.mjs';

const { plugin, Config, apply } = createCliDriverPlugin({
  name: 'external-agent-codex',
  createDriver: createCodexDriver,
  createSessionImporter: createCodexSessionImporter,
});

export const name = plugin.name;
export const inject = plugin.inject;
export { Config, apply, createCodexDriver, createCodexSessionImporter };
export default plugin;
