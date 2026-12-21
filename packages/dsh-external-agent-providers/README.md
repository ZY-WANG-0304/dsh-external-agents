# `dsh-external-agent-providers`

Shared composer engine switcher UI, standalone CLI driver plugins, and zero-DSH CLI runtime utilities for DeepSeek Harness (DSH).

## Public Exports

- `dsh-external-agent-providers` (`.`): Pure shared UI plugin mounting the dynamic composer engine switcher (`./client`).
- `dsh-external-agent-providers/codex`: Standalone Codex (`codex app-server`) Cordis driver plugin.
- `dsh-external-agent-providers/claude`: Standalone Claude Code (`claude` stream-json) Cordis driver plugin.
- `dsh-external-agent-providers/antigravity`: Standalone Antigravity (`agy acp`) Cordis driver plugin.
- `dsh-external-agent-providers/runtime-kit`: Pure Node process/JSONL helpers (`searchPaths`, `findBinaryExecutable`, `stopProcess`, `spawnJsonLineProcess`) with zero `@deepseek-ai/*` dependencies.

## Native capability delivery

The built-in drivers accept the per-turn `skills` and `mcpServers` inputs from the host bridge:

- **Claude Code** overlays the selected DSH skills into a temporary `CLAUDE_CONFIG_DIR` user skills root and mirrors the existing config/credentials.
- **Codex** materializes a temporary skill root and registers it with `skills/extraRoots/set`.
- **Antigravity** materializes a temporary `.gemini` home passed with `--gemini-dir`, overlaying `config/skills` while preserving existing config/auth.
- MCP server configs are mapped to each provider's native stdio/HTTP MCP configuration.

Part of the [`dsh-external-agents`](../dsh-external-agents) bundle.

## License

MIT
