# `dsh-hybrid-agent-loop`

Drop-in replacement for `@deepseek-ai/dsh-agent-loop` that preserves DSH's native ReAct loop for standard LLM providers while driving local external CLI agents (`local-codex`, `local-claude`, `local-antigravity`) through a Session Format V4 compliant driver with native approvals, live streaming, incremental cross-engine handoff, and crash-safe tool recovery.

Part of the [`dsh-external-agents`](../dsh-external-agents) bundle.

## Independent Driver v1

Inject `externalAgents` and call `ctx.externalAgents.registerDriver(driver)` in the Cordis plugin's `apply`. Disposal removes the registration. See the [v1 contract](https://github.com/ZY-WANG-0304/dsh-external-agents/blob/main/docs/build-a-driver.md) for inputs and events.

The `dsh-hybrid-agent-loop/driver-v1` subpath exports `assertValidDriver(driver)` for static registration checks and `checkDriverTurn(driver, input, sink)` for one successful scripted invocation. Neither imports DSH. The latter actually calls `startTurn`; use a test fixture.

## License

MIT
