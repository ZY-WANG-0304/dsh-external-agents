# `dsh-external-agents`

A modular suite of Cordis plugins that brings locally installed **Codex (`codex app-server`)**, **Claude Code (`claude`)**, and **Antigravity (`agy acp`)** into [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) as first-class native coding agents — without modifying DSH core source code.

## Packages

This pnpm workspace contains 4 publishable packages (and pairs with the standalone [`dsh-turn-rollback`](../dsh-turn-rollback) package):

1. **`dsh-external-agents`** (`packages/dsh-external-agents`) — Entry bundle package
   - Declares `dsh.bundle.patch` (`cordis.patch.yml`), disabling DSH's built-in `agent-loop` row and mounting `dsh-external-agent-providers`, `dsh-external-subagent-bridge`, `dsh-hybrid-agent-loop`, and `dsh-turn-rollback`.
2. **`dsh-external-agent-providers`** (`packages/dsh-external-agent-providers`)
   - Discovers locally installed `codex`, `claude`, and `agy` binaries, probes live models and reasoning efforts, and registers virtual LLM routes (`local-codex`, `local-claude`, `local-antigravity`) into `ctx.llm`.
3. **`dsh-hybrid-agent-loop`** (`packages/dsh-hybrid-agent-loop`)
   - Drop-in replacement for `@deepseek-ai/dsh-agent-loop`:
     - Native LLM providers run the standard DSH ReAct loop.
     - External CLI providers run `executeExternalCliTurn`, emitting strictly compliant DSH Session Format V4 timelines, live `agent/assistant-stream` frames, native `ctx.approval.request` prompts, live `ctx.sandboxPolicy` permission mapping, Codex live `turn/steer`, durable `plugin:dsh-external-agents/cli-binding` watermarks, and full/incremental `<conversation-handoff>` when switching between engines mid-session.
     - Optional compatibility with `ctx.get('turnRollback')?.waitForSession?.(session.id)`.
4. **`dsh-external-subagent-bridge`** (`packages/dsh-external-subagent-bridge`)
   - Opens an authenticated per-turn local Unix socket / Windows named pipe IPC bridge and stdio MCP server exposing DSH's native `ctx.subagents` (`delegate_task`, `task_status`, `task_result`, `task_wait`, `task_cancel`) to external CLIs.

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

When developing locally alongside the sibling `../dsh-turn-rollback` repository, link all 5 packages into a test profile without touching your default desktop profile:

```bash
node scripts/link-profile.mjs /tmp/dsh-test-profile --enable
# Or specify a custom path for dsh-turn-rollback:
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
