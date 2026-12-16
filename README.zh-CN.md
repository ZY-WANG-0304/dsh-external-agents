<div align="center">

<img src="./packages/dsh-external-agents/icon.svg" alt="DSH External Agents" width="96" height="96" />

# dsh-external-agents

[English](./README.md) · **简体中文**

**在 DeepSeek Harness 中直接使用 Codex、Claude Code、Antigravity 和你自己的命令行智能体。**

让本地智能体修改代码，在同一段对话中切换智能体，并在 DSH 中审批工具调用。

[![npm version](https://img.shields.io/npm/v/dsh-external-agents?color=4d6bfe&label=npm)](https://www.npmjs.com/package/dsh-external-agents)
[![license](https://img.shields.io/github/license/ZY-WANG-0304/dsh-external-agents?color=22c55e)](./LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.x-111827)](https://github.com/deepseek-ai/deepseek-harness#run-from-npm)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933)](https://nodejs.org/)

[功能演示](#功能演示) · [快速开始](#快速开始) · [使用指南](./docs/usage.md) · [开发驱动](./docs/build-a-driver.md)

</div>

## 功能演示

### 在对话中切换智能体

先让 Claude Code 排查测试失败的原因，再切换到 Codex 修复代码。DSH 会把对话上下文传给 Codex，无需重新描述问题。

<p align="center">
  <img src="./docs/images/engine-switcher.png" alt="输入框的引擎菜单中可选择 Harness、Codex、Claude 和 Antigravity" width="760" />
</p>

### 使用本地编程智能体

选择智能体和模型，即可修改代码、运行测试或查看文件。下图中，Codex 在一轮对话里同时读取了配色图和 Markdown 发布说明。

<p align="center">
  <img src="./docs/images/multimodal-image.png" alt="Codex 从图片中读取配色编号和颜色，从 release.md 中读取发布名称" width="820" />
</p>

### 调用 DSH 工具并审批请求

智能体可以通过 `dsh_host` 调用 DSH 技能和插件工具。下图中，Codex 请求列出已安装的插件，正在等待你批准。

<p align="center">
  <img src="./docs/images/host-bridge-approval.png" alt="Codex 调用 DSH 插件管理器时显示的审批卡片" width="820" />
</p>

## 0.1.2 之后的新功能

要体验以下功能，请[从当前源码运行](./docs/development.md#local-development--testing)。

### 调整智能体顺序，识别回复来源

在**设置 → 外部智能体**中拖动卡片，即可同步调整两个选择器中的显示顺序。回复标记会显示每轮使用的智能体和模型。

<p align="center">
  <img src="./docs/images/external-agents-settings.png" alt="设置中的智能体排序和回复标记预览" width="720" />
</p>

### 按会话选择工具

在输入框中打开 **Harness Bridge**，预览 DSH 提供的上下文，并选择下一轮允许智能体使用的工具。

<p align="center">
  <img src="./docs/images/harness-bridge.png" alt="Codex 输入框与当前会话的 Harness Bridge 设置" width="760" />
</p>

### 导入外部会话

[导入命令行会话历史](./docs/usage.md#import-sessions)时，可以将关联的 Git 工作树归到同一项目下。每个会话仍使用原来的工作目录。

<p align="center">
  <img src="./docs/images/session-import.png" alt="三个 Atlas 工作树和独立 docs 项目中的示例会话" width="920" />
</p>

## 快速开始

1. 安装 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness#run-from-npm) `>=0.3.0-rc.1 <0.4.0`（已验证 `0.3.0-rc.2`），并登录本地命令行工具（`codex`、`claude` 或 `agy`）。
2. 在**插件**中安装并启用 `dsh-external-agents`，然后重启当前 DSH Profile。
3. 打开工作区，在模型选择器旁选择引擎。

[手动安装](./docs/usage.md#install-the-bundle) · [权限与模式](./docs/usage.md#permission--mode-mapping) · [开发与测试](./docs/development.md)

## 支持的引擎

| 引擎 | 本地命令行工具 | 模型与推理强度 | 运行中追加指令 | 计划模式 | 图片 | 宿主工具（`dsh_host`） |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| **Codex** | `codex` (`app-server`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | `claude` (`stream-json`) | ✅ | — | ✅ | ✅ | ✅ |
| **Antigravity** | `agy` (`acp`) | ✅ | — | ✅ | ✅ | ✅ |
| **自定义或第三方** | 通过插件 API 接入任意 CLI，例如 [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) | ✅ | 可选 | 可选 | 可选 | 可选 |

你可以为其他命令行工具[开发驱动](./docs/build-a-driver.md)，也可以[添加会话导入器](./docs/development.md#add-a-session-importer)。

## 更多 DSH 插件

- [Yi Agent](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) 将 Yi Agent 接入 DSH。
- [Turn Rollback](https://github.com/ZY-WANG-0304/dsh-turn-rollback) 按对话轮次回滚会话和工作区文件。
- [Bundle Presets](https://github.com/ZY-WANG-0304/dsh-bundle-presets) 保存插件组合，方便下次一键应用。

## 许可证

[MIT](./LICENSE)
