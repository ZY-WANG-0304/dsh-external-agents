# `dsh-external-agents`

A modular suite of Cordis plugins that brings locally installed **Codex (`codex app-server`)**, **Claude Code (`claude`)**, and **Antigravity (`agy acp`)** into [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) as first-class native coding agents — without modifying DSH core source code.

## Packages

This pnpm workspace contains 4 publishable packages (and optionally pairs with the standalone [`dsh-turn-rollback`](../dsh-turn-rollback) plugin when installed separately):

1. **`dsh-external-agents`** (`packages/dsh-external-agents`) — Entry bundle package
   - Declares `dsh.bundle.patch` (`cordis.patch.yml`), disabling DSH's built-in `agent-loop` row and mounting `dsh-hybrid-agent-loop`, `dsh-external-agent-providers`, and `dsh-external-subagent-bridge`.
2. **`dsh-hybrid-agent-loop`** (`packages/dsh-hybrid-agent-loop`) — Core loop & `ctx.externalAgents` registry
   - Drop-in replacement for `@deepseek-ai/dsh-agent-loop` exposing `ctx.externalAgents`:
     - `registerDriver(driver, options)`: binds any zero-`@deepseek-ai/*` `ExternalAgentDriver` v1 to the caller plugin's Cordis `ctx.effect`, registering an independent virtual `LlmAdapter` route per driver and exposing `/api/dsh-external-agents/drivers` for dynamic web UI discovery.
     - `registerTurnContributor(contributor)`: composes per-turn MCP servers, environment variables, and prompt prefixes with guaranteed LIFO cleanup on turn end or partial failure.
     - Native LLM providers run the standard DSH ReAct loop.
     - External CLI providers dispatch DSH's standard `agent/pre-step` waterfall hook before running `executeExternalCliTurn`, emitting strictly compliant DSH Session Format V4 timelines, live `agent/assistant-stream` frames, native `ctx.approval.request` prompts, live `ctx.sandboxPolicy` permission mapping, Codex live `turn/steer`, durable `plugin:dsh-external-agents/cli-binding` watermarks, and full/incremental `<conversation-handoff>` when switching between engines mid-session.
3. **`dsh-external-agent-providers`** (`packages/dsh-external-agent-providers`) — Built-in drivers & composer engine switcher
   - Contains the zero-`@deepseek-ai/*` `runtime-kit` (`searchPaths`, `findBinaryExecutable`, `stopProcess`, `spawnJsonLineProcess`) and three standalone `ExternalAgentDriver` v1 modules (`drivers/codex.mjs`, `drivers/claude.mjs`, `drivers/antigravity.mjs`).
   - Registers all enabled built-in drivers into `ctx.externalAgents` and mounts the dynamic `conversation.input.right` engine switcher in `src/client.js`.
4. **`dsh-external-subagent-bridge`** (`packages/dsh-external-subagent-bridge`) — Decoupled subagent MCP contributor
   - Registers itself via `ctx.externalAgents.registerTurnContributor(...)`, opening an authenticated per-turn local Unix socket / Windows named pipe IPC bridge and stdio MCP server exposing DSH's native `ctx.subagents` (`delegate_task`, `task_status`, `task_result`, `task_wait`, `task_cancel`) to external drivers that support `capabilities.mcpServers`.

## Writing a Third-Party External Agent Driver

Third-party driver plugins require **zero `@deepseek-ai/*` imports** — only `inject = ['externalAgents']` and a `contractVersion: 1` driver object:

```js
export const name = 'dsh-driver-my-agent';
export const inject = ['externalAgents'];

export function apply(ctx) {
  ctx.externalAgents.registerDriver({
    contractVersion: 1,
    id: 'my-agent',
    provider: { id: 'local-my-agent', displayName: 'My Agent CLI' },
    ui: { shortLabel: 'MyAgent', iconSvg: '<svg ...>...</svg>', order: 50 },
    capabilities: {
      resume: true,
      steer: false,
      mcpServers: true,
      reasoningEffort: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text'],
    },
    initialModels: [{ id: 'default', name: 'My Agent Default', reasoningEfforts: ['medium', 'high'] }],
    discoverModels({ onUpdate }) {
      // optional async model refresh; return cleanup function
      return () => {};
    },
    startTurn(input, sink) {
      const done = (async () => {
        sink.emit({ type: 'session_bound', sessionId: 'thread-1' });
        sink.emit({ type: 'text_delta', text: 'Hello from My Agent!' });
      })();
      return { done };
    },
  });
}
```

## Installation

### From npm (once published)

Add `dsh-external-agents` to your DSH profile's `package.json`:

```json
{
  "dependencies": {
    "dsh-external-agents": "^0.1.0"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "dsh-external-agents"
      ]
    }
  }
}
```

### Local development / testing in an isolated DSH profile

Link the 4 `dsh-external-agents` packages into a test profile without touching your default desktop profile:

```bash
node scripts/link-profile.mjs /tmp/dsh-test-profile --enable
# Optionally also link the standalone dsh-turn-rollback package:
node scripts/link-profile.mjs /tmp/dsh-test-profile --enable --rollback-dir /path/to/dsh-turn-rollback
```

## Testing

```bash
# Pure Node unit tests (activity normalization + local MCP bridge)
node --test tests/activity-and-bridge.test.mjs

# Full DSH 0.2.2-rc.3 Cordis runtime integration + dsh-app-boot bundle tests
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --import ./tests/register-dsh-loader.mjs \
  --test --test-timeout=20000 \
  tests/dsh-integration.test.mjs \
  tests/bundle-boot.test.mjs
```

## License

MIT
