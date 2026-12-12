<div align="center">

<img src="./packages/dsh-external-agents/icon.svg" alt="DSH External Agents" width="96" height="96" />

# dsh-external-agents

**Use Codex, Claude Code, Antigravity — and your own CLI agents — natively inside DeepSeek Harness.**

Switch coding engines mid-conversation without losing context, keep native DSH approvals and permissions, and let every external CLI use your DSH plugins, skills, schedules, and goals out of the box.

[![npm version](https://img.shields.io/npm/v/dsh-external-agents?color=4d6bfe&label=npm)](https://www.npmjs.com/package/dsh-external-agents)
[![license](https://img.shields.io/github/license/ZY-WANG-0304/dsh-external-agents?color=22c55e)](./LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.2.2--rc.3-111827)](https://github.com/deepseek-ai)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933)](https://nodejs.org/)

[Quick Start](#quick-start) · [Features](#why-dsh-external-agents) · [Screenshots](#in-action) · [Build Your Own Driver](#build-a-custom-driver) · [Packages](#packages)

</div>

<p align="center">
  <img src="./docs/images/engine-switcher.png" alt="Switch between Harness, Codex, Claude Code, Antigravity, and third-party drivers right from the composer" width="760" />
</p>

---

## Why `dsh-external-agents`?

You shouldn't have to leave **DeepSeek Harness** — or throw away your session history, approvals, skills, and plugins — just because a task calls for **Codex**, **Claude Code**, or **Antigravity**.

`dsh-external-agents` plugs your locally installed coding CLIs straight into DSH as first-class native engines, with **zero modifications to DSH core**:

- **One-click engine switching, mid-session** — Jump between native **Harness**, **Codex**, **Claude Code**, **Antigravity**, or any third-party driver in the same conversation. Full & incremental context handoff keeps every engine on the same page.
- **Your DSH capabilities travel with the agent (`dsh_host`)** — External CLIs keep their fast native file/shell tools while automatically gaining access to your DSH skills (`dsh-doc`, custom skills), schedules, goals, subagents, and installed plugins over an ephemeral local MCP bridge. Works across **Standard**, **Cordis**, **PTC** (no `run_code` friction), and **Minimal** modes.
- **Single native approval, real permission boundaries** — DSH's permission modes (`Read-only`, `Workspace write`, `Full access`) map cleanly to each CLI, with a single native DSH approval card (never double popups).
- **Plan Mode & Multimodal ready** — Toggle DSH Plan Mode to plan safely across all three engines with read-only host tools, or paste images and files straight into the composer.
- **Hot-toggleable & open to third-party CLIs** — Enable or disable individual drivers live in DSH's Plugins view, or publish your own CLI agent driver with **zero `@deepseek-ai/*` dependencies** (see [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi)).

---

## In Action

### Modular Plugin Suite with Live Hot-Toggle
Install one bundle (`dsh-external-agents`) and toggle **Codex**, **Claude Code**, **Antigravity**, or the **DSH Host Bridge** independently right inside DSH's Plugins view.

<p align="center">
  <img src="./docs/images/plugins-detail.png" alt="Toggle Codex, Claude Code, Antigravity, and Host Bridge independently in DSH Plugins" width="880" />
</p>

### Native DSH Host Bridge & Single Approval Card
External agents automatically know they are running inside DeepSeek Harness and call DSH host tools (`schedule_*`, `skill`, `goal_*`, `plugin_manager`, custom plugins) through a single native DSH approval prompt.

<p align="center">
  <img src="./docs/images/host-bridge-approval.png" alt="Codex calling DSH host tools with a single native DSH approval card" width="880" />
</p>

### Works Seamlessly in PTC Mode (and Every Preset)
Even in DSH's **PTC** preset, external agents call bridged DSH host tools directly (`schedule_list`, `get_goal`, `skill`, etc.) while keeping PTC intact when you switch back to native Harness.

<p align="center">
  <img src="./docs/images/ptc-host-bridge.png" alt="Claude Code calling DSH host tools directly in PTC mode" width="880" />
</p>

### Multimodal Image & File Input
Paste screenshots or attach files directly in the DSH composer — images and files are forwarded seamlessly across Codex, Claude Code, and Antigravity.

<p align="center">
  <img src="./docs/images/multimodal-image.png" alt="Codex reading a pasted image and attached file directly from the DSH composer" width="880" />
</p>

---

## Supported Engines

| Engine | Local CLI | Models & Effort | Live Steer | Plan Mode | Images | Host Tools (`dsh_host`) |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| **Codex** | `codex` (`app-server`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | `claude` (`stream-json`) | ✅ | — | ✅ | ✅ | ✅ |
| **Antigravity** | `agy` (`acp`) | ✅ | — | ✅ | ✅ | ✅ |
| **Custom / 3rd-party** | Any CLI via plugin API (e.g. [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi)) | ✅ | Optional | Optional | Optional | Optional |

---

## Quick Start

### Prerequisites
- **DeepSeek Harness** `>= 0.2.2-rc.3` (Node.js `>= 22`)
- At least one local CLI installed and signed in: `codex`, `claude`, or `agy`

### Install into a DSH Profile

Add `dsh-external-agents` to your DSH profile's `package.json` (or install directly from DSH's Plugins view):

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

Restart your profile — the engine switcher appears in the composer toolbar and automatically discovers your installed CLIs and available models.

---

## Running Status Icon

For external engines, the plugin mirrors the composer engine icon onto the chat's running-status icon. Native Harness keeps its whale. The status text and elapsed-time clock remain owned by DSH.

This is a DOM compatibility adapter, not a dedicated DSH status-icon API. It scopes changes to the containing conversation, preserves the original nodes, and removes its overlay when the engine changes or the component unmounts. Unrecognized status layouts retain the original icon. Recheck this behavior when upgrading DSH.

## Reply Agent Badge

Completed replies show their Agent identity badge directly below the reply (`conversation.chat.turnTail`, ordered first at `order: -1000` above other turn-tail cards) by default, so older turns stay identifiable even when the action row is hidden. In **Settings → External Agents**, you can switch placement between turn tail top (`turn-tail-top`), turn tail bottom (`turn-tail`, above the action bar), the action bar after the timestamp (`assistant-actions`), or `hidden`, and choose whether native Harness replies also display a badge (enabled by default).

Attribution comes from that reply's persisted `assistant/message.source`, so switching the composer model does not relabel older replies. If a historical message has no provider/model source, no badge is shown. When a historical external Agent can no longer be identified, a generic icon and an explicit unavailable-identity hint retain the recorded provider/model instead of guessing Harness.

## Permission & Mode Mapping

DSH's permission controls and Plan Mode stay authoritative across every built-in engine:

| DSH Setting | Codex | Claude Code | Antigravity | `dsh_host` MCP |
| --- | --- | --- | --- | --- |
| **Read-only** (`read-only` + `ask`) | `sandbox: read-only`, ask via DSH | `--permission-mode manual`, ask via DSH | `default` mode, ask via DSH | Enabled (inner DSH enforces read-only + ask) |
| **Workspace write** (`workspace-write` + `ask`) | `sandbox: workspace-write`, ask via DSH | `--permission-mode acceptEdits` | `accept-edits` mode | Enabled |
| **Full access** (`danger-full-access` + `never`) | `sandbox: danger-full-access`, `never` | `--permission-mode bypassPermissions` | Auto-allow | Enabled |
| **Auto review** *(experimental)* | Explicitly rejected (never silently escalated) | Explicitly rejected | Explicitly rejected | — |
| **Plan Mode** *(orthogonal toggle)* | `read-only` + `collaborationMode: plan` | `--permission-mode plan` + readonly allowlist | `plan` mode + deny mutations | Read-only host tools (`skill`, `cordis_inspect_*`, `session_*`, …) |

---

## Build a Custom Driver

Want to bring another coding CLI into DeepSeek Harness? Write a standalone Cordis plugin with **zero `@deepseek-ai/*` dependencies** — you get the engine switcher, model/effort picker, mid-session handoff, native approvals, Session V4 persistence, and `dsh_host` tools automatically:

```js
export const name = 'dsh-external-agent-my-cli';
export const inject = ['externalAgents'];

export function apply(ctx) {
  // Optional built-in process helpers (zero extra dependencies):
  // const { findBinaryExecutable, spawnJsonLineProcess, stopProcess } = ctx.externalAgents.runtimeKit;

  ctx.externalAgents.registerDriver({
    contractVersion: 1,
    id: 'my-cli',
    provider: { id: 'local-my-cli', displayName: 'My CLI' },
    ui: { shortLabel: 'MyCLI', iconUrl: 'data:image/png;base64,...' },
    capabilities: {
      resume: true,
      steer: false,
      mcpServers: true,
      reasoningEffort: true,
      permissions: ['readOnly', 'default', 'full'],
      inputModalities: ['text', 'image'],
    },
    initialModels: [{ id: 'default', name: 'Default Model', reasoningEfforts: ['medium', 'high'] }],
    startTurn(input, sink) {
      const done = (async () => {
        sink.emit({ type: 'session_bound', sessionId: 'thread-1' });
        sink.emit({ type: 'text_delta', text: 'Hello from My CLI!' });
      })();
      return { done };
    },
  });
}
```

See the full copy-ready guide in [`docs/build-a-driver.md`](./docs/build-a-driver.md) (ready to paste directly to your coding agent) and [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) for a complete, published real-world example.

---

## Import External Sessions

The bundle includes a toggleable **Import External Sessions** plugin. Use the import icon beside **Add workspace** to browse sessions across projects and providers. Choose **Import external sessions** from a workspace’s menu to show only sessions for that directory and import them into that workspace. Select the sessions to import and confirm in the dialog.

Providers can register a history adapter alongside their existing driver. The importer contract is independent of the driver contract and uses the calling Cordis plugin's lifetime. An optional `scan({ signal, emit })` method can publish discoveries directly: await `emit(project, sessionSummary)` for each session, or `emit(project)` for an empty workspace. Existing drivers use their project and session listing methods. The import dialog scans all enabled sources on open, caches summaries in temporary SQLite storage, and reads full conversations only on import.

```js
ctx.externalAgents.registerSessionImporter({
  contractVersion: 1,
  providerId: 'local-my-cli',
  sourceId: 'default',
  displayName: 'My CLI',
  async listProjects({ signal }) {
    // Each project has an opaque id, a title, and a local directory path for workspace import.
    return listMyProjects({ signal });
  },
  async listSessions({ projectId, cursor, signal }) {
    // Each summary has id, title, cwd, and optionally updatedAt (epoch milliseconds or ISO).
    return { sessions: await listMySessions({ projectId, cursor, signal }), cursor: null };
  },
  async readSession({ sessionId, signal }) {
    // Return the full ordered text snapshot and its source metadata.
    const { title, cwd, model, messages } = await readMySession(sessionId, signal);
    return { id: sessionId, title, cwd, model, messages };
  },
});
```

Use a stable `sourceId` for each provider installation or account. Project IDs, session IDs, and pagination cursors are opaque strings. Session IDs are unique within a source. Return an absolute host working directory and ordered `{ role: 'user' | 'assistant', text }` messages. Resolve provider-specific history formats in the adapter. The [Yi adapter](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) uses the local app-server as its source.

## Packages

| Package | Role |
| --- | --- |
| [`dsh-external-agents`](./packages/dsh-external-agents) | Entry bundle composing the toggleable plugin rows |
| [`dsh-hybrid-agent-loop`](./packages/dsh-hybrid-agent-loop) | Core hybrid loop, `ctx.externalAgents` registry, Session V4 synthesis & context handoff |
| [`dsh-external-agent-providers`](./packages/dsh-external-agent-providers) | Composer engine switcher UI + standalone `./codex`, `./claude`, `./antigravity` drivers & `./runtime-kit` |
| [`dsh-external-session-import`](./packages/dsh-external-session-import) | Shared import workflow and sidebar UI for registered providers |
| [`dsh-external-host-bridge`](./packages/dsh-external-host-bridge) | Dynamic `dsh_host` MCP bridge, `<dsh-host-environment>` context & preset status hint UI |

---

## Local Development & Testing

<details>
<summary>Link into an isolated test profile & run the test suite</summary>

```bash
# Link the workspace packages into an isolated DSH profile
node scripts/link-profile.mjs /tmp/dsh-test-profile --enable

# Pure Node unit tests
node --test tests/activity-and-bridge.test.mjs

# Full DSH runtime integration & app-boot tests
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --import ./tests/register-dsh-loader.mjs \
  --test --test-timeout=30000 \
  tests/dsh-integration.test.mjs \
  tests/bundle-boot.test.mjs
```

</details>

## More DSH Plugins

- [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) — Standalone third-party driver bringing `yi-agent` into DeepSeek Harness (zero `@deepseek-ai/*` dependencies reference implementation).
- [`dsh-turn-rollback`](https://github.com/ZY-WANG-0304/dsh-turn-rollback) — Per-turn Shadow Git checkpointing and Rewind menu for restoring conversations and workspace code.
- [`dsh-bundle-presets`](https://github.com/ZY-WANG-0304/dsh-bundle-presets) — Save, edit, apply, and undo DeepSeek Harness plugin bundle presets.

## License

[MIT](./LICENSE)
