# `dsh-external-host-bridge`

Unified Cordis host-bridge plugin for DeepSeek Harness (DSH). DSH host tools are exposed over an ephemeral, secret-authenticated local MCP stdio server (`dsh_host`), while DSH skills and MCP servers are delivered through each provider's own native skill/MCP mechanisms. The plugin also injects concise, incremental `<dsh-host-environment>` context into external coding agents (`codex`, `claude`, `antigravity`, or third-party drivers).

Part of the [`dsh-external-agents`](../dsh-external-agents) bundle.

## Preset Bridging Behavior

When an external engine (`Codex`, `Claude Code`, `Antigravity`, or a third-party driver) is active, the plugin shows a quiet preset bridge status hint in both `conversation.hero.options` (new-session page) and `conversation.composer.dock` (active session footer), and applies the following behavior:

| Preset | `dsh_host` MCP Bridge | `<dsh-host-environment>` Context |
| --- | --- | --- |
| `standard` | Bridges active DSH host tools (`plugin_manager`, `schedule_*`, `goal_*`, `session_*`, user plugins) while excluding overlapping local coding tools (`read`/`write`/`edit`/`bash`/`grep`) | Injected |
| `cordis` | Same as `standard`, plus Cordis runtime inspection & plugin dev tools | Injected |
| `ptc` | Bridges DSH host tools directly via `ToolExecutionPipeline` (bypassing `run_code` restriction while keeping PTC intact when switching back to native Harness) | Injected (with `tools:ptc-only` & `tools:sdk` stripped) |
| `minimal` | Skipped (zero MCP server overhead) | Skipped |
| Custom presets | Dynamically bridges visible tools & non-default preset persona/plugin sections | Injected |

Version 1 and unversioned provider/preset tool lists keep their original
fixed tool choices and continue to disable newly discovered `team_task_*`
tools. Migration happens in memory until the next settings write. Replacing
a list explicitly uses the new semantics: `[]` disables no tools. Resetting a
preset restores the provider's policy. Session records are not rewritten.

Tools, Skills and MCP switches pause or resume delivery without changing
item preferences. A category can stay on with zero selected items. While
paused, its groups and items show saved choices but cannot be edited.
Group switches change the displayed items in bulk. Reset restores inheritance.

Provider and preset `disabledTools` lists can retain `team_task_*` and add
exact exceptions such as `!team_task_get`. An exception applies only within
that rule, including its redundant fixed names. Removing it restores the
original list. New tasks stay off. Without the wildcard, lists retain their
previous meaning. Exceptions do not override host exclusions or Plan mode.

## Provider-native capabilities

DSH's model-facing mechanisms are tools and skills. The bridge follows that split:

- **Skills** — DSH skill definitions are passed to the driver and materialized in the provider's own skill mechanism (Claude Code config home, Codex `skills/extraRoots`, Antigravity `.gemini` home). The bridge never exposes DSH's `skill` tool to the provider. For DSH tool plugins whose tools are admitted only after a DSH skill load (for example Office), the bridge performs that DSH-side `skill` activation internally once per agent; set `activateSkillGatedTools: false` to disable this compatibility step.
- **MCP** — DSH MCP server configurations are passed to the provider's own MCP client. Delivery is server-level; the bridge does not tunnel individual `mcp__*` tools through `dsh_host`.
- **Tools** — only DSH-owned host tools that have no provider-native equivalent are bridged over `dsh_host`.

This means:

- DSH does not expose the registering plugin for a tool. Host tools appear in two separate top-level sections, Official tools and User plugin tools; each section preserves DSH registration order. Official tools keep their curated tags, while user-plugin tools remain untagged. A tool-name prefix is not treated as plugin ownership.
- Subagents and web are host tools, not special capability groups. They appear in the flat Tools list when their host tools are visible.
- Native MCP servers are connected by the provider; their approval and permission model is the provider's, not DSH's. A DSH MCP entry that contains DSH credential templates is shown as unavailable and skipped until a proxy path exists.
- A skill or MCP server that the provider also has configured natively may appear twice; this is the provider's configuration and is not deduplicated by name.

### Session controls

- The **Skills** section (first) lists DSH skills grouped by DSH skill provider; the shared filesystem provider is a provider group like any other, with `project-dsh` / `project-agents` / `user-dsh` / `user-agents` / `custom` shown as per-skill source tags. The section switch controls whether skills are passed; each provider group and each skill can be switched off. Disabled skills are not materialized for the turn.
- The **MCP** section lists DSH MCP servers with a server-level switch. Each server row can expand to show the DSH-visible interfaces (tool names and descriptions); the expanded interfaces do not have individual switches. A server disabled in DSH, unsupported by the provider, blocked by Plan mode, or requiring DSH credentials is shown but not passed.
- The **Official tools** and **User plugin tools** sections are separate top-level sections, each collapsed by default with its own section switch, disclosure, per-tool switches, and shared search box. The official section contains tools from officially preinstalled DSH packages and carries curated Chinese/English family labels (for example Schedule, Goal, Session Query, Agent Team, Worktree, MCP Resources, Subagent, Web, Office). The user-plugin section contains untagged tools from user-installed plugins because DSH does not expose their owner; no name-prefix guessing is applied. Both sections preserve DSH registration order. They never contain `skill`/`mcp__*` tools.
- Session edits override only the fields supplied. Untouched fields follow the active provider and preset, including after a model switch or session reload. An explicit empty disabled list replaces its inherited list; changing a list does not change the tools master switch. Reset clears all session overrides.
- Existing full session snapshots retain their recorded values. Reset once to resume inheritance for those sessions.
- In Plan mode, native MCP servers are not passed; only the read-only `dsh_host` host tools remain. Skills are still delivered.
- The `<dsh-host-environment>` block does not list DSH skills; the provider's native skill catalog handles discovery.

## Configuration

```yaml
- id: external-host-bridge
  name: 'dsh-external-host-bridge'
  config:
    enabled: true
    bridgeWebTools: true
    bridgeMcpTools: true
    bridgeSkills: true
    activateSkillGatedTools: true
    bridgeSubagentTools: true
    includeTools: []
    excludeTools: []
```

`includeTools` / `excludeTools` remain escape hatches for debugging host tools. `bridgeMcpTools` and `bridgeSkills` are the plugin-level base for native delivery; provider and session settings can override them. Skills and MCP tools are always excluded from `dsh_host`, even when named in `includeTools`.

## License

MIT
