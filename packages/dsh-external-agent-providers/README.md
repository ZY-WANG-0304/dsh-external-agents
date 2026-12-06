# `dsh-external-agent-providers`

Shared composer engine switcher UI, standalone CLI driver plugins, and zero-DSH CLI runtime utilities for DeepSeek Harness (DSH).

## Public Exports

- `dsh-external-agent-providers` (`.`): Pure shared UI plugin mounting the dynamic composer engine switcher (`./client`).
- `dsh-external-agent-providers/codex`: Standalone Codex (`codex app-server`) Cordis driver plugin.
- `dsh-external-agent-providers/claude`: Standalone Claude Code (`claude` stream-json) Cordis driver plugin.
- `dsh-external-agent-providers/antigravity`: Standalone Antigravity (`agy acp`) Cordis driver plugin.
- `dsh-external-agent-providers/runtime-kit`: Pure Node process/JSONL helpers (`searchPaths`, `findBinaryExecutable`, `stopProcess`, `spawnJsonLineProcess`) with zero `@deepseek-ai/*` dependencies.

Part of the [`dsh-external-agents`](../dsh-external-agents) bundle.

## License

MIT
