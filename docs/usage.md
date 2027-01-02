# Using External Agents in DeepSeek Harness

[Overview](../README.md) · [Import sessions](#import-sessions) · [Permissions](#permission--mode-mapping) · [Development](development.md)

## Install the bundle

### Prerequisites
- **DeepSeek Harness** `>= 0.2.2-rc.3` (Node.js `>= 22`)
- For session import on `main`, use Node.js `^22.13.0 || >=23.5.0` and install Git for automatic worktree detection.
- At least one local CLI installed and signed in: `codex`, `claude`, or `agy`

### Install into a DSH Profile

Add `dsh-external-agents` to your DSH profile's `package.json` (or install directly from DSH's Plugins view):

```json
{
  "dependencies": {
    "dsh-external-agents": "0.2.4"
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

If installing from **Plugins**, select **Enable now**. The current session keeps its native loop. Restart the DSH profile once to activate External Agents. The engine switcher appears in the composer toolbar and automatically discovers your installed CLIs and available models.

Use the `legacy` tag for DSH 0.2.x or pin the version above.

## Work in one conversation

Open a workspace, choose an engine from the icon beside the model picker, then select a model. The agent runs through its local CLI. Review the working directory and access mode before asking it to edit files or run commands.

For example, ask Claude Code to diagnose a failing test in Plan Mode. When the plan is ready, turn off Plan Mode, choose **Workspace write**, switch to Codex in the same composer, and ask it to implement the fix and rerun the test. You can then switch back to Harness to review the diff.

DSH passes conversation context to the next engine. Each CLI can keep its own native thread. Returning to an engine can resume its thread when the driver and current settings support it.

## Configure agents

Open **Settings → External Agents** to enable a driver, set its executable path, or refresh its models. Each provider card also sets default delivery for native MCP and skills. Drag a card to change its position in the engine selector and model list. If the CLI is missing, install it or use **Configure** to set the absolute path.

### Reply badges

The running indicator shows the active engine. Completed replies keep their original agent and model when you switch engines. Use **Reply Agent Badge** to move the badge below the reply, above the actions, or into the action bar. You can also hide it or exclude native Harness replies.

By default, the running icon follows the engine selected in the composer. Turn off **Replace the running indicator with the engine icon** in **Settings → External Agents** to keep the original DSH icon. This takes effect immediately and leaves reply badges unchanged. The plugin overlays the icon only when it recognizes the DSH status layout. DSH still controls the status text and elapsed time.

The reply badge uses the saved `assistant/message.source`. Replies without a recorded source have no badge. If the original provider is unavailable, a generic icon preserves the recorded identity. The default placement is `turn-tail-top`. Other options are `turn-tail`, `assistant-actions-start`, `assistant-actions`, and `hidden`.

## Choose host tools

Open **Harness Bridge** in the composer. Use **View content** to inspect the workspace and preset guidance. The menu follows DSH's own split:

- **Skills** — DSH skills, grouped by DSH skill provider. Sources (`project-*`, `user-*`, `custom`, `bundled`) are per-skill tags, not a second grouping level. The section switch controls whether skills are passed, and each provider group and skill can be switched off. The provider loads them through its own native skill mechanism; the DSH `skill` tool is not exposed. For host tools that are admitted only after a DSH skill load (such as Office), the bridge performs the DSH-side activation internally once per agent.
- **MCP** — DSH MCP servers, switched at server level. Each server row can expand to list the DSH-visible interfaces; the interfaces themselves have no switches. The server configuration is handed to the provider's own MCP client. Individual MCP tools are not proxied, so per-tool MCP switches and DSH-side MCP approvals do not apply. Servers that need DSH-managed credentials are shown as unavailable.
- **Official tools** and **User plugin tools** — separate top-level sections, each collapsed by default with its own section switch and per-tool switches; use the shared search box to filter. Tools from officially preinstalled DSH packages carry curated Chinese/English family labels; tools from user-installed plugins are intentionally untagged because DSH does not expose their owner. Both sections preserve DSH registration order. Subagents and web tools are ordinary host tools here, not groups. Skills and MCP tools are never listed again.

Host context can be disabled separately, or the whole bridge can be closed. The next turn uses your choices; provider defaults fill in MCP and skills you have not switched. In Plan mode, native MCP is not passed and only read-only host tools remain. DSH's approval policy applies to `dsh_host` host tool calls; native MCP calls use the provider's own approval model.

Drivers without per-turn MCP support can receive host context only (and native skills where supported). Minimal mode omits bridged tools.

### PTC mode

In the PTC preset, an external agent can call enabled tools such as `schedule_list` and `get_goal` directly through `dsh_host`.

![Claude Code calling DSH tools in PTC mode](images/ptc-host-bridge.png)

## Permission & Mode Mapping

The table assumes the bridge is enabled and the preset exposes host tools.

| DSH Setting | Codex | Claude Code | Antigravity | `dsh_host` MCP |
| --- | --- | --- | --- | --- |
| **Read-only** (`read-only` + `ask`) | `sandbox: read-only`, ask via DSH | `--permission-mode manual`, ask via DSH | `default` mode, ask via DSH | Enabled (inner DSH enforces read-only + ask) |
| **Workspace write** (`workspace-write` + `ask`) | `sandbox: workspace-write`, ask via DSH | `--permission-mode acceptEdits` | `accept-edits` mode | Enabled |
| **Full access** (`danger-full-access` + `never`) | `sandbox: danger-full-access`, `never` | `--permission-mode bypassPermissions` | Auto-allow | Enabled |
| **Auto review** *(experimental)* | Explicitly rejected (never silently escalated) | Explicitly rejected | Explicitly rejected | — |
| **Plan Mode** *(orthogonal toggle)* | `read-only` + `collaborationMode: plan` | `--permission-mode plan` + readonly allowlist | `plan` mode + deny mutations | Read-only host tools (`cordis_inspect_*`, `session_*`, …); native MCP not passed |

## Import sessions

Use **Import external sessions** beside **Add workspace** to browse providers. A workspace’s **⋯** menu limits the destination to that workspace, including linked worktrees that map to it. You can also open **Import sessions** from a provider card in Settings.

1. Select providers. The list fills as each provider discovers conversations.
2. Expand a project to review its directories. Use **⋯** on a directory to change its destination or restore it as a separate project.
3. Select projects, directories, or individual sessions. Hover over a session for its full path. **Imported** hides or shows previously imported sessions without changing your selection.
4. Confirm the import. DSH reuses workspaces by directory. **Open workspace** takes you to the project and **Open** takes you to one conversation.

### How directories are grouped

The importer checks local Git worktree registrations and existing DSH workspace paths. It keeps independent clones separate even when they share a remote. A worktree with its own workspace stays separate. Ambiguous matches keep their original grouping.

In the [sample preview](../README.md#import-external-sessions), Atlas contains the main checkout, `fix-login`, and `release`. All three appear in one list ordered by update time. Resuming **Fix the login redirect** still runs in `fix-login`. Grouping leaves files, branches, and native thread IDs intact.

### Missing directories

If a provider still has the conversation after a worktree is deleted, turn on **Unavailable** in Projects. Choose an existing workspace from the directory menu to import history only. Restore the original directory or explicitly choose another working directory before continuing.

A provider that stores its only copy inside the deleted directory may have no history to return. For example, Yi Agent stores threads under `.yi-agent/threads/` in the workspace.

## Compact the active conversation

In an idle session, run `/compact` without arguments. The hybrid loop provides
this command when no existing command owns the name. If the official
`dsh-command-compact` is active, it takes precedence. Disable that command to
use hybrid routing. Keep a native compaction backend enabled if you also want
to compact DSH-native conversations.

Send a normal message to the selected external engine first so it has its own
thread. Compaction targets only that thread. It leaves DSH history and other
engines' threads intact. Messages submitted during maintenance wait for it to
finish. If the result is unconfirmed (including an Antigravity response without
a checkpoint acknowledgement), check the thread before retrying. Cancelling
after dispatch may not undo changes already made by the CLI.

During a task the CLI controls automatic compaction. When the CLI reports
progress, the chat shows a separate entry for each compaction. The entry
disappears on success or when no work is needed. Errors remain visible. Token
counts appear only when reported. Manual requests keep the standard command
row. The command handler receives no UI locale. A successful
manual request shows the reported token change when available. Text-only
results use English. External summaries have no preview. No follow-up
message is required to continue.
