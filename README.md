<div align="center">

<img src="./packages/dsh-external-agents/icon.svg" alt="DSH External Agents" width="96" height="96" />

# dsh-external-agents

**English** · [简体中文](./README.zh-CN.md)

**Use Codex, Claude Code, Antigravity — and your own CLI agents — natively inside DeepSeek Harness.**

Ask a local CLI to edit code, switch agents in the same conversation, and review tool requests in DSH.

[![npm version](https://img.shields.io/npm/v/dsh-external-agents?color=4d6bfe&label=npm)](https://www.npmjs.com/package/dsh-external-agents)
[![license](https://img.shields.io/github/license/ZY-WANG-0304/dsh-external-agents?color=22c55e)](./LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.4.x-111827)](https://github.com/deepseek-ai/deepseek-harness#run-from-npm)
[![Node.js](https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933)](https://nodejs.org/)

[In Action](#in-action) · [Quick Start](#quick-start) · [Version Matrix & Installation](#version-matrix--installation) · [Pairing with T3 Inbox](#pairing-with-t3-inbox) · [User Guide](./docs/usage.md) · [Build a Driver](./docs/build-a-driver.md)

</div>

## In Action

### Switch Agents Mid-Conversation

Ask Claude Code to diagnose a failing test, then switch to Codex to implement the fix. DSH passes the conversation context along so you can pick up where you left off.

<p align="center">
  <img src="./docs/images/engine-switcher.png" alt="The composer engine menu offers Harness, Codex, Claude, and Antigravity" width="760" />
</p>

### Work with a Local Coding Agent

Pick an agent and model to edit code, run tests, or inspect files. Here, Codex checks a palette image and a Markdown release note in one turn.

<p align="center">
  <img src="./docs/images/multimodal-image.png" alt="Codex reads the palette ID and colors from an image and the release name from release.md" width="820" />
</p>

### Use DSH Tools and Approvals

Agents can call DSH skills and plugin tools through `dsh_host`. Here, Codex asks DSH to list installed plugins and waits for your approval.

<p align="center">
  <img src="./docs/images/host-bridge-approval.png" alt="Codex calls the DSH plugin manager and DSH presents a native approval card" width="820" />
</p>

## 0.4.0-rc.1 (release candidate)

Targets DSH 0.4.0-rc.1. The Hybrid Loop uses the unified Agent factory and request completion hook. Session import reads each workspace’s default environment.

## What's New in 0.3.0-rc.1

The first release candidate adds per-preset bridge controls, native skill and MCP delivery, and budgeted context handoff.

### Manage Agents and Identify Replies

Drag cards in **Settings → External Agents** to reorder both pickers. Reply badges show which agent and model answered each turn.

<p align="center">
  <img src="./docs/images/external-agents-settings.png" alt="Agent ordering and reply badge previews in Settings" width="720" />
</p>

### Choose Tools per Session

Open **Harness Bridge** in the composer to preview host context and choose which tools the agent can use on its next turn.

<p align="center">
  <img src="./docs/images/harness-bridge.png" alt="Codex composer and per-session Harness Bridge controls" width="760" />
</p>

### Import External Sessions

[Import CLI history](./docs/usage.md#import-sessions) and group linked Git worktrees under one project. Each session keeps its own working directory.

<p align="center">
  <img src="./docs/images/session-import.png" alt="Import external sessions: Codex, Claude Code and Antigravity providers side by side, with projects and sessions grouped by directory" width="920" />
</p>

## Quick Start

This branch targets DSH `0.4.x`. See [Version Matrix & Installation](#version-matrix--installation) for other versions.

This branch supports native session forks. When you switch engines or a native fork is unavailable, the plugin transfers context within a token budget (default cap: 16,000 tokens, adjustable in External Agents settings). With the history tool enabled, agents can retrieve earlier messages on demand.

1. Install a matching [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness#run-from-npm) version (see [Version Matrix & Installation](#version-matrix--installation)) and sign in to a local CLI (`codex`, `claude`, or `agy`).
2. Install and enable `dsh-external-agents@0.4.0-rc.1` in **Plugins**, then restart your profile.
3. Open a workspace and choose an engine beside the model picker.

[Manual setup](./docs/usage.md#install-the-bundle) · [Permissions](./docs/usage.md#permission--mode-mapping) · [Development and testing](./docs/development.md)

## Version Matrix & Installation

Choose the plugin for the DSH version in your profile. The table shows the supported ranges. Use separate profiles for different DSH lines.

| DeepSeek Harness | Package series | npm dist-tag | Branch | Install spec |
| --- | --- | --- | --- | --- |
| `0.4.x` (`>=0.4.0-rc.1 <0.5.0-0`, tested on `0.4.0-rc.1`) | `0.4.0-rc.1` | `rc` | [`release/0.4.x`](https://github.com/ZY-WANG-0304/dsh-external-agents/tree/release/0.4.x) | `dsh-external-agents@rc` or `dsh-external-agents@0.4.0-rc.1` |
| `0.3.x` (`>=0.3.0-rc.1 <0.4.0-0`, tested on `0.3.0-rc.5`) | `0.3.x` (current: `0.3.0-rc.1`) | `next` | `main` / [`release/0.3.x`](https://github.com/ZY-WANG-0304/dsh-external-agents/tree/release/0.3.x) | `dsh-external-agents@next` or `dsh-external-agents@0.3.0-rc.1` |
| `0.2.x` (`>=0.2.2-rc.3 <0.3.0-0`) | `0.2.x` (current: `0.2.2`) | `latest` | [`release/0.2.x`](https://github.com/ZY-WANG-0304/dsh-external-agents/tree/release/0.2.x) | `dsh-external-agents@latest` or `dsh-external-agents@0.2.2` |

### DSH 0.4.x release candidate

Use Node.js `^24.22.3 || >=26.13.1`. Install and enable `dsh-external-agents@rc` in **Plugins** and restart your profile. Alternatively, run one of these commands in the DSH 0.4.x profile directory.

The 0.4.0-rc.2 candidate marks host-provided peers as optional. Its packed Web test uses default npm peer resolution. The workaround below applies to plugin 0.4.0-rc.1.

For profiles where DSH supplies the runtime dependencies, `--legacy-peer-deps` keeps npm from installing a second copy of the host packages. In the DSH 0.4.0-rc.1 Web test, omitting this flag caused session creation to fail with `Agent preset binding requires a scoped context`.

```bash
npm install --ignore-scripts --legacy-peer-deps dsh-external-agents@rc
# Or pin the release candidate
npm install --ignore-scripts --legacy-peer-deps --save-exact dsh-external-agents@0.4.0-rc.1
```

After a manual install, add `"dsh-external-agents"` to `dsh.profile.bundles` in the profile’s `package.json` and restart DSH.

### DSH 0.2.x and 0.3.x in the Plugins UI

Open **Plugins** in DSH and install using the spec for your DSH line (`dsh-external-agents@next` / `0.3.0-rc.1` for DSH `0.3.x`, or `dsh-external-agents@latest` / `0.2.2` for DSH `0.2.x`), then enable it and restart your DSH profile.

### Install via CLI (in your DSH profile directory)

**DSH 0.3.x:**

```bash
# Inside your DSH 0.3.x profile directory
npm install dsh-external-agents@next
# Or pin the exact release candidate:
npm install dsh-external-agents@0.3.0-rc.1
```

**DSH 0.2.x:**

```bash
# Inside your DSH 0.2.x profile directory
npm install dsh-external-agents@latest
# Or pin the exact 0.2.x release:
npm install dsh-external-agents@0.2.2
```

Then add `"dsh-external-agents"` to `dsh.profile.bundles` in the profile's `package.json` and restart DSH (see [Manual setup](./docs/usage.md#install-the-bundle)).

## Supported Engines

| Engine | Local CLI | Models & Effort | Live Steer | Plan Mode | Images | Host Tools (`dsh_host`) |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| **Codex** | `codex` (`app-server`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | `claude` (`stream-json`) | ✅ | — | ✅ | ✅ | ✅ |
| **Antigravity** | `agy` (`acp`) | ✅ | — | ✅ | ✅ | ✅ |
| **Custom / 3rd-party** | Any CLI via plugin API (e.g. [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi)) | ✅ | Optional | Optional | Optional | Optional |

[Build a driver](./docs/build-a-driver.md) for another CLI or [add a session importer](./docs/development.md#add-a-session-importer).

## Pairing with T3 Inbox

**T3 Code experience (50%).**

<p align="center">
  <img src="./docs/images/t3-inbox-new-session.png" alt="New session page: the sidebar lists sessions by attention, one waiting on approval, with Codex + Harness tools in the composer" width="920" />
</p>

The part of T3 Code that sticks isn't the chrome — it's that attention sits above the conversation: background threads stay out of sight until they need your call. Two plugins reproduce it. **This one decides who runs** — Codex, Claude Code, Antigravity or your own CLI, on your machine, in your repos. **[T3 Inbox](https://github.com/tungloong/dsh-t3-inbox) decides who is waiting on you** (community plugin, MIT, not affiliated with T3 Code): it takes over the left sidebar and partitions sessions into Pinned, Inbox, Working, Settled and Snoozed.

An external agent is an ordinary DSH Session, so running state and pending interaction are reported by the host — that is what makes the two fit:

| Happening now | Where it shows up |
| --- | --- |
| Codex rewriting three repos in the background | Working — one quiet strip |
| Stopped for your approval or answer | Inbox, “needs approval” / “needs input” |
| Finished and unseen | Inbox, an unread “done” dot |
| Seen, not now | Settled / Snoozed |

One computer, a few repos, a dozen agents — only what needs you right now in view. Settings → Inbox puts the native Workspaces view back any time.

<p align="center">
  <img src="./docs/images/t3-inbox-running.png" alt="Running: Codex keeps calling tools in the background while the sidebar folds it into Working with an elapsed timer, leaving the main pane undisturbed" width="920" />
</p>

## More DSH Plugins

- **[T3 Inbox](https://github.com/tungloong/dsh-t3-inbox)** turns the sidebar into an attention inbox; paired with this plugin it gets close to the T3 Code single-machine feel (see the section above).
- [Yi Agent](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) adds a third-party coding agent.
- [Turn Rollback](https://github.com/ZY-WANG-0304/dsh-turn-rollback) restores conversations and workspace files by turn.
- [Bundle Presets](https://github.com/ZY-WANG-0304/dsh-bundle-presets) saves and reapplies plugin combinations.

## License

[MIT](./LICENSE)
