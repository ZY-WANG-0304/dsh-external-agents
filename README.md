# `dsh-external-agents`

A modular suite of Cordis plugins that brings locally installed **Codex (`codex app-server`)**, **Claude Code (`claude`)**, and **Antigravity (`agy acp`)** into [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) as first-class native coding agents — without modifying DSH core source code.

## Packages

This pnpm workspace contains 4 publishable packages (and optionally pairs with the standalone [`dsh-turn-rollback`](../dsh-turn-rollback) plugin when installed separately):

1. **`dsh-external-agents`** (`packages/dsh-external-agents`) — Entry bundle package
   - Declares `dsh.bundle.patch` (`cordis.patch.yml`), disabling DSH's built-in `agent-loop` row and composing 6 independent plugin rows: `hybrid-agent-loop`, `external-agent-ui` (`dsh-external-agent-providers`), `external-agent-codex` (`dsh-external-agent-providers/codex`), `external-agent-claude` (`dsh-external-agent-providers/claude`), `external-agent-antigravity` (`dsh-external-agent-providers/antigravity`), and `external-host-bridge`. Users can toggle each CLI driver on/off individually in DSH's plugin detail view.
2. **`dsh-hybrid-agent-loop`** (`packages/dsh-hybrid-agent-loop`) — Core loop & `ctx.externalAgents` registry
   - Drop-in replacement for `@deepseek-ai/dsh-agent-loop` exposing `ctx.externalAgents` (`contractVersion = 1`, `supportedContractVersions = [1]`):
     - `registerDriver(driver, options)`: binds any zero-`@deepseek-ai/*` `ExternalAgentDriver` v1 to the caller plugin's Cordis `ctx.effect`, registering an independent virtual `LlmAdapter` route per driver, emitting `external-agent/driver-changed` (`registered` / `models-updated` / `unregistered`), and exposing `/api/dsh-external-agents/drivers` for dynamic web UI discovery.
    - `runtimeKit`: exposes zero-DSH CLI utilities (`searchPaths`, `findBinaryExecutable`, `stopProcess`, `spawnJsonLineProcess`) directly on `ctx.externalAgents.runtimeKit` so standalone third-party drivers can avoid hard package imports even when symlinked locally.
     - `registerTurnContributor(contributor)`: composes per-turn MCP servers, environment variables, system prompt appends, and prompt prefixes using a pure, frozen `turnContext` (`sessionId`, `cwd`, `permission`, `isResuming`, `agentPresetId`, `planMode`, `driverId`, `providerId`, `capabilities`, `signal`, `addMcpServer`, `addEnv`, `prependPrompt`, `appendSystemPrompt`) with guaranteed LIFO cleanup on turn end or partial failure.
     - Native LLM providers run the standard DSH ReAct loop.
     - External CLI providers dispatch DSH's standard `agent/pre-step` waterfall hook before running `executeExternalCliTurn`, read DSH's active Plan Mode & Agent Preset state, emit strictly compliant DSH Session Format V4 timelines, live `agent/assistant-stream` frames, native `ctx.approval.request` prompts, live `ctx.sandboxPolicy` permission mapping, Codex live `turn/steer`, durable `plugin:dsh-external-agents/cli-binding` watermarks (including `planMode`), and full/incremental `<conversation-handoff>` when switching between engines mid-session.
3. **`dsh-external-agent-providers`** (`packages/dsh-external-agent-providers`) — Shared engine switcher UI, standalone subpath driver plugins & `runtime-kit`
   - Root export (`.`): pure shared UI plugin mounting the dynamic `conversation.input.right` engine switcher (`./client`) with zero hardcoded external driver fallbacks.
   - Subpath driver plugins (`./codex`, `./claude`, `./antigravity`): independently toggleable Cordis plugins (`inject = ['externalAgents']`) with per-driver config (`binaryPath`, `discoverOnStart`, `exposeUnavailable`), native Plan Mode passthrough, `systemPromptAppend` support (with automatic prompt-prefix fallback for unsupported drivers), `dsh_host` outer MCP approval suppression (preventing double approval popups), and dedicated subpath locales.
   - Public CLI helper export (`./runtime-kit`): zero-`@deepseek-ai/*` utilities (`searchPaths`, `findBinaryExecutable`, `stopProcess`, `spawnJsonLineProcess`) for third-party driver authors.
4. **`dsh-external-host-bridge`** (`packages/dsh-external-host-bridge`) — Unified dynamic DSH host tool bridge & `<dsh-host-environment>` contributor
   - Registers itself via `ctx.externalAgents.registerTurnContributor(...)`, resolving the active parent agent through DSH's public `ctx.agents.get(turnContext.sessionId)` API and dynamically exposing active Preset + user-installed plugin tools (`plugin_manager`, `plugin_market`, `skill`, `schedule_*`, `goal_*`, `subagent*`, `dsh-mcp-manager` MCP tools, third-party tools, etc.) over an ephemeral authenticated local MCP server (`dsh_host`) while filtering out overlapping local coding tools (`read`, `write`, `edit`, `bash`, `grep`, etc.).
   - Routes `dsh_host` tool calls directly through DSH's native `ctx.tools.execute` pipeline (preserving schema validation, native approvals, `userQuestions`, and timeouts) and skips spawning the MCP server when zero tools match (e.g. `minimal` preset).
   - Injects a concise, incremental `<dsh-host-environment>` block (host identity, tool division of labor, runtime facts, non-default Preset persona, non-basic plugin guidance, and visible DSH skills such as `dsh-doc`) via `appendSystemPrompt` (deduplicated across resumed turns when unchanged, and omitted in `minimal` preset).

## Permission & Plan Mode Mapping

DSH's three permission tiers and orthogonal Plan Mode map onto all three built-in drivers consistently:

| DSH Mode | Codex (`codex app-server`) | Claude Code (`claude`) | Antigravity (`agy acp`) | `dsh_host` MCP |
| --- | --- | --- | --- | --- |
| `read-only` + `ask` (`readOnly`) | `sandbox: read-only`, `approvalPolicy: on-request` (approvals forwarded to DSH) | `--permission-mode manual` (approvals forwarded to DSH) | `session/set_mode('default')` (approvals forwarded to DSH) | Enabled (inner DSH pipeline enforces read-only + ask) |
| `workspace-write` + `ask` (`default`) | `sandbox: workspace-write`, `approvalPolicy: on-request` | `--permission-mode acceptEdits` | `session/set_mode('accept-edits')` | Enabled |
| `danger-full-access` + `never` (`full`) | `sandbox: danger-full-access`, `approvalPolicy: never` | `--permission-mode bypassPermissions` | Auto-allow in `session/request_permission` | Enabled |
| `auto` (experimental `danger-full-access` + `ask`) | Explicitly rejected (never escalated to `full`) | Explicitly rejected (never escalated to `full`) | Explicitly rejected (never escalated to `full`) | N/A |
| Plan Mode (`planMode: true`, orthogonal) | `sandbox: read-only`, `collaborationMode: plan`, auto-deny mutations | `--permission-mode plan`, `--strict-mcp-config`, readonly allowlist | `session/set_mode('plan')`, auto-deny mutations | Read-only allowlist (`skill`, `cordis_inspect_*`, `session_*`, etc.) |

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
    // Provide either `iconUrl` (`data:image/png;base64,...`) or `iconSvg` (use explicit colors, not `currentColor`).
    ui: { shortLabel: 'MyAgent', iconUrl: 'data:image/png;base64,...', order: 50 },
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
        // `session_bound` accepts `sessionId` (preferred) or `externalSessionId`
        sink.emit({ type: 'session_bound', sessionId: 'thread-1' });
        sink.emit({ type: 'text_delta', text: 'Hello from My Agent!' });
      })();
      return { done };
    },
  });
}
```

Tip: use `ctx.externalAgents.runtimeKit` (`findBinaryExecutable`, `spawnJsonLineProcess`, `stopProcess`, `searchPaths`) inside `apply(ctx)` if you want a completely dependency-free driver package.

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
