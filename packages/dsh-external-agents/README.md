# `dsh-external-agents`

Entry bundle for DeepSeek Harness (DSH) enabling locally installed **Codex (`codex app-server`)**, **Claude Code (`claude`)**, and **Antigravity (`agy acp`)** as first-class native DSH coding agents.

## Compatibility

This preview targets DSH `0.4.1-alpha.1`. The table and installation example below refer to stable releases.

| DSH | Plugin version | npm tag |
| --- | --- | --- |
| 0.4.x from 0.4.0-rc.1 | `0.4.0` | `latest` |
| 0.3.x from 0.3.0-rc.1 | `0.3.1` | `legacy-0.3` |
| 0.2.x from 0.2.2-rc.3 | `0.2.4` | `legacy` |

## Included Plugins

- `dsh-hybrid-agent-loop` — Core hybrid loop & `ctx.externalAgents` registry
- `dsh-external-agent-providers` — Shared composer engine switcher UI
- `dsh-external-agent-providers/codex` — Independent Codex CLI driver plugin
- `dsh-external-agent-providers/claude` — Independent Claude Code CLI driver plugin
- `dsh-external-agent-providers/antigravity` — Independent Antigravity CLI driver plugin
- `dsh-external-session-import` — Session import from local coding agents
- `dsh-external-host-bridge` — Dynamic DSH host tool MCP bridge (`dsh_host`) & `<dsh-host-environment>` contributor

For per-turn Shadow Git checkpoints and conversation/code rewind, install the standalone `dsh-turn-rollback` plugin separately — both plugins interoperate purely through standard DSH lifecycle hooks (`agent/pre-step` and session events).

## Usage

When DSH supplies the runtime dependencies, install with `npm install --ignore-scripts --save-exact dsh-external-agents@0.4.0`. For DSH 0.4.x, add `dsh-external-agents` to your DSH profile dependencies and `dsh.profile.bundles`:

```json
{
  "dependencies": {
    "dsh-external-agents": "0.4.0"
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

## License

MIT
