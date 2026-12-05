# `dsh-external-agents`

Entry bundle for DeepSeek Harness (DSH) enabling locally installed **Codex (`codex app-server`)**, **Claude Code (`claude`)**, and **Antigravity (`agy acp`)** as first-class native DSH coding agents.

## Included Plugins

- `dsh-external-agent-providers`
- `dsh-hybrid-agent-loop`
- `dsh-external-subagent-bridge`

For per-turn Shadow Git checkpoints and conversation/code rewind, install the standalone `dsh-turn-rollback` plugin separately — both plugins interoperate purely through standard DSH lifecycle hooks (`agent/pre-step` and session events).

## Usage

Add `dsh-external-agents` to your DSH profile dependencies and `dsh.profile.bundles`:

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

## License

MIT
