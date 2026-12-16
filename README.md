<div align="center">

<img src="./packages/dsh-external-agents/icon.svg" alt="DSH External Agents" width="96" height="96" />

# dsh-external-agents

**English** · [简体中文](./README.zh-CN.md)

**Use Codex, Claude Code, Antigravity — and your own CLI agents — natively inside DeepSeek Harness.**

Ask a local CLI to edit code, switch agents in the same conversation, and review tool requests in DSH.

[![npm version](https://img.shields.io/npm/v/dsh-external-agents?color=4d6bfe&label=npm)](https://www.npmjs.com/package/dsh-external-agents)
[![license](https://img.shields.io/github/license/ZY-WANG-0304/dsh-external-agents?color=22c55e)](./LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.x-111827)](https://github.com/deepseek-ai/deepseek-harness#run-from-npm)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933)](https://nodejs.org/)

[In Action](#in-action) · [Quick Start](#quick-start) · [User Guide](./docs/usage.md) · [Build a Driver](./docs/build-a-driver.md)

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

## What's New Since 0.1.2

For the features below, [try the current checkout](./docs/development.md#local-development--testing).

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
  <img src="./docs/images/session-import.png" alt="Sample sessions from three Atlas worktrees and a separate docs project" width="920" />
</p>

## Quick Start

1. Install [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness#run-from-npm) `>=0.3.0-rc.1 <0.4.0` (tested on `0.3.0-rc.2`) and sign in to a local CLI (`codex`, `claude`, or `agy`).
2. Install and enable `dsh-external-agents` in **Plugins**, then restart your DSH profile.
3. Open a workspace and choose an engine beside the model picker.

[Manual setup](./docs/usage.md#install-the-bundle) · [Permissions](./docs/usage.md#permission--mode-mapping) · [Development and testing](./docs/development.md)

## Supported Engines

| Engine | Local CLI | Models & Effort | Live Steer | Plan Mode | Images | Host Tools (`dsh_host`) |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| **Codex** | `codex` (`app-server`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | `claude` (`stream-json`) | ✅ | — | ✅ | ✅ | ✅ |
| **Antigravity** | `agy` (`acp`) | ✅ | — | ✅ | ✅ | ✅ |
| **Custom / 3rd-party** | Any CLI via plugin API (e.g. [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi)) | ✅ | Optional | Optional | Optional | Optional |

[Build a driver](./docs/build-a-driver.md) for another CLI or [add a session importer](./docs/development.md#add-a-session-importer).

## More DSH Plugins

- [Yi Agent](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) adds a third-party coding agent.
- [Turn Rollback](https://github.com/ZY-WANG-0304/dsh-turn-rollback) restores conversations and workspace files by turn.
- [Bundle Presets](https://github.com/ZY-WANG-0304/dsh-bundle-presets) saves and reapplies plugin combinations.

## License

[MIT](./LICENSE)
