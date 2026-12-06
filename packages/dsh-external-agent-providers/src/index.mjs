/**
 * Root Cordis plugin `dsh-external-agent-providers`:
 * Pure shared UI host plugin that loads the browser engine switcher (`./client`)
 * for all external coding agent drivers registered in `ctx.externalAgents`.
 *
 * Individual CLI drivers are shipped as independent subpath plugins:
 *   - `dsh-external-agent-providers/codex`
 *   - `dsh-external-agent-providers/claude`
 *   - `dsh-external-agent-providers/antigravity`
 */

export const name = 'external-agent-ui';

export function apply() {
  // Pure UI host plugin: DSH loads `./client` automatically via package.json `dsh.client`.
}

export default {
  name,
  apply,
};
