# `dsh-external-host-bridge`

Unified Cordis host-bridge plugin for DeepSeek Harness (DSH) that dynamically exposes the active session's Preset & user-installed DSH tools over an ephemeral, secret-authenticated local MCP stdio server (`dsh_host`) and injects concise, incremental `<dsh-host-environment>` context into external coding agents (`codex`, `claude`, `antigravity`, or third-party drivers).

Part of the [`dsh-external-agents`](../dsh-external-agents) bundle.

## Preset Bridging Behavior

When an external engine (`Codex`, `Claude Code`, `Antigravity`, or a third-party driver) is active, the plugin shows a quiet preset bridge status hint in both `conversation.hero.options` (new-session page) and `conversation.composer.dock` (active session footer), and applies the following behavior:

| Preset | `dsh_host` MCP Bridge | `<dsh-host-environment>` Context |
| --- | --- | --- |
| `standard` | Bridges active DSH host tools (`plugin_manager`, `skill`, `schedule_*`, `goal_*`, `subagent*`, user plugins) while excluding overlapping local coding tools (`read`/`write`/`edit`/`bash`/`grep`) | Injected |
| `cordis` | Same as `standard`, plus Cordis runtime inspection & plugin dev tools | Injected |
| `ptc` | The engine selects a named tool via MCP. Harness runs the selected binding through `run_code` with native policy checks. | Injected (with `tools:ptc-only` & `tools:sdk` stripped) |
| `minimal` | Skipped (zero MCP server overhead) | Skipped |
| Custom presets | Dynamically bridges visible tools & non-default preset persona/plugin sections | Injected |

## Configuration

Tools, Skills and MCP switches pause or resume delivery without changing
item preferences. A category can stay on with zero selected items. While
paused, its groups and items show saved choices but cannot be edited.
Group switches change the displayed items in bulk. Reset restores inheritance.

Provider and preset `disabledTools` lists can retain `team_task_*` and add
exact exceptions such as `!team_task_get`. An exception applies only within
that rule, including its redundant fixed names. Removing it restores the
original list. New tasks stay off. Without the wildcard, lists retain their
previous meaning. Exceptions do not override host exclusions or Plan mode.

```yaml
- id: external-host-bridge
  name: 'dsh-external-host-bridge'
  config:
    enabled: true
    bridgeWebTools: true
    bridgeMcpTools: true
    bridgeSkills: true
    bridgeSubagentTools: true
    includeTools: []
    excludeTools: []
```

`bridgeWebTools: true` makes web tools eligible for opt-in, not enabled by
default. Web search/fetch, worktree creation, team tasks, Ralph and workflow
start disabled. Local coding tools remain excluded even with `includeTools`.

See [bridge policy](../../docs/development.md#bridge-policy-m2) for preset and
session overrides. The [native delivery policy](../../docs/development.md#native-delivery-m3)
routes skills and managed servers separately from ordinary `dsh_host` tools.

## License

MIT
