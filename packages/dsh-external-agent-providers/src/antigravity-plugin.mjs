/**
 * Standalone Cordis driver plugin `dsh-external-agent-providers/antigravity`.
 */

import { createAntigravityDriver } from './drivers/antigravity.mjs';
import { createCliDriverPlugin } from './plugin-factory.mjs';

const { plugin, Config, apply } = createCliDriverPlugin({
  name: 'external-agent-antigravity',
  createDriver: createAntigravityDriver,
});

export const name = plugin.name;
export const inject = plugin.inject;
export { Config, apply, createAntigravityDriver };
export default plugin;
