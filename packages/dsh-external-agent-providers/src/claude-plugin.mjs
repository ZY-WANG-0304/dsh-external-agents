/**
 * Standalone Cordis driver plugin `dsh-external-agent-providers/claude`.
 */

import { createClaudeDriver } from './drivers/claude.mjs';
import { createClaudeSessionImporter } from './importers/claude.mjs';
import { createCliDriverPlugin } from './plugin-factory.mjs';

const { plugin, Config, apply } = createCliDriverPlugin({
  name: 'external-agent-claude',
  createDriver: createClaudeDriver,
  createSessionImporter: createClaudeSessionImporter,
});

export const name = plugin.name;
export const inject = plugin.inject;
export { Config, apply, createClaudeDriver, createClaudeSessionImporter };
export default plugin;
