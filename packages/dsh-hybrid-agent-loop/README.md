# `dsh-hybrid-agent-loop`

Drop-in replacement for `@deepseek-ai/dsh-agent-loop` that preserves DSH's native ReAct loop for standard LLM providers while driving local external CLI agents (`local-codex`, `local-claude`, `local-antigravity`) through a Session Format V4 compliant driver with native approvals, live streaming, incremental cross-engine handoff, and crash-safe tool recovery.

Part of the [`dsh-external-agents`](../dsh-external-agents) bundle.

## License

MIT
