/**
 * Standalone Cordis driver plugin `dsh-external-agent-providers/antigravity`.
 */

import { createAntigravityDriver } from './drivers/antigravity.mjs';
import { createAntigravitySessionImporter } from './importers/antigravity.mjs';
import { createCliDriverPlugin } from './plugin-factory.mjs';

const { plugin, Config, apply } = createCliDriverPlugin({
  name: 'external-agent-antigravity',
  createDriver: createAntigravityDriver,
  createSessionImporter: createAntigravitySessionImporter,
});

export const name = plugin.name;
export const inject = plugin.inject;
export { Config, apply, createAntigravityDriver, createAntigravitySessionImporter };
export default plugin;
