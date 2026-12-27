<div align="center">

<img src="./packages/dsh-external-agents/icon.svg" alt="DSH External Agents" width="96" height="96" />

# dsh-external-agents

[English](./README.md) · **简体中文**

**在 DeepSeek Harness 中直接使用 Codex、Claude Code、Antigravity 和你自己的命令行智能体。**

让本地智能体修改代码，在同一段对话中切换智能体，并在 DSH 中审批工具调用。

[![npm version](https://img.shields.io/npm/v/dsh-external-agents?color=4d6bfe&label=npm)](https://www.npmjs.com/package/dsh-external-agents)
[![license](https://img.shields.io/github/license/ZY-WANG-0304/dsh-external-agents?color=22c55e)](./LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.2.x-111827)](https://github.com/deepseek-ai/deepseek-harness#run-from-npm)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933)](https://nodejs.org/)

[功能演示](#功能演示) · [快速开始](#快速开始) · [版本对应与安装](#版本对应与安装) · [搭配 T3 Inbox](#搭配-t3-inbox) · [使用指南](./docs/usage.md) · [开发驱动](./docs/build-a-driver.md)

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

## 0.2.2 修复

暂停工具、技能或 MCP 不会清空已选项。搜索时，分组开关仅操作匹配项。旧配置保留原有选择，新团队工具仍默认关闭。

## 0.2.1 新功能

### 调整智能体顺序，识别回复来源

在**设置 → 外部智能体**中拖动卡片即可同步调整两个选择器顺序，并可自定义回复来源标记位置与跨引擎上下文交接预算。

<p align="center">
  <img src="./docs/images/external-agents-settings.png" alt="设置中的智能体排序、回复标记预览与上下文交接设置" width="720" />
</p>

### 按 Agent Preset 配置默认桥接能力

在**设置 → 外部智能体**中展开任意 Provider，即可按 DSH Agent 模式（`Standard`、`Research`、`Minimal`）细粒度配置 **Host context**、**Skills**、**MCP** 与 **Tools** 的默认开关（遵循三层默认工具策略并支持一键恢复预设）。

<p align="center">
  <img src="./docs/images/bridge-defaults-preset.png" alt="设置页中按 Agent Preset 维度配置的默认桥接选项，包含模式切换器及 Host context、Skills、MCP、Tools 细粒度开关" width="720" />
</p>

### 按会话实时微调 Harness Bridge

在输入框中打开 **Harness Bridge**，可全局搜索上下文、技能、MCP 服务与工具，独立开关**宿主信息注入**与**会话历史召回**，并针对当前会话临时覆盖或一键恢复为 Provider 默认配置。

<p align="center">
  <img src="./docs/images/harness-bridge.png" alt="Codex 输入框与当前会话的 Harness Bridge 设置" width="760" />
</p>

### 导入外部会话

[导入命令行会话历史](./docs/usage.md#import-sessions)时，可以将关联的 Git 工作树归到同一项目下。每个会话仍使用原来的工作目录。

<p align="center">
  <img src="./docs/images/session-import.png" alt="导入外部会话：Codex、Claude Code、Antigravity 三家 provider 同时可选，项目与会话按目录列出，同目录的工作树归到同一项目" width="920" />
</p>

## 快速开始

当前分支面向 DSH `0.2.x`。其他版本请参阅[版本对应与安装](#版本对应与安装)。

1. 安装 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness#run-from-npm) `0.2.2-rc.3` 或同一 0.2.x 系列的更新版本，并登录本地命令行工具（`codex`、`claude` 或 `agy`）。
2. 在**插件**中安装并启用 `dsh-external-agents@0.2.2`，然后重启当前 DSH Profile。
3. 打开工作区，在模型选择器旁选择引擎。

[手动安装](./docs/usage.md#install-the-bundle) · [权限与模式](./docs/usage.md#permission--mode-mapping) · [开发与测试](./docs/development.md)

## 版本对应与安装

请按当前 Profile 的 DSH 版本选择插件。下表列出各系列的适用范围。建议为不同系列使用独立的 Profile。

| DeepSeek Harness 版本 | 插件系列 | npm dist-tag | 对应分支 | 安装标识 |
| --- | --- | --- | --- | --- |
| `0.4.x`（`>=0.4.0-rc.1 <0.5.0-0`，已验证 `0.4.0-rc.1`） | `0.4.0-rc.1` | `rc` | [`release/0.4.x`](https://github.com/ZY-WANG-0304/dsh-external-agents/tree/release/0.4.x) | `dsh-external-agents@rc` 或 `dsh-external-agents@0.4.0-rc.1` |
| `0.3.x`（`>=0.3.0-rc.1 <0.4.0-0`，已验证 `0.3.0-rc.5`） | `0.3.x`（当前：`0.3.0-rc.1`） | `next` | `main` / [`release/0.3.x`](https://github.com/ZY-WANG-0304/dsh-external-agents/tree/release/0.3.x) | `dsh-external-agents@next` 或 `dsh-external-agents@0.3.0-rc.1` |
| `0.2.x`（`>=0.2.2-rc.3 <0.3.0-0`） | `0.2.x`（当前：`0.2.2`） | `latest` | [`release/0.2.x`](https://github.com/ZY-WANG-0304/dsh-external-agents/tree/release/0.2.x) | `dsh-external-agents@latest` 或 `dsh-external-agents@0.2.2` |

### DSH 0.4.x 候选版

使用 Node.js `^24.22.3 || >=26.13.1`。在 DSH **插件**页安装并启用 `dsh-external-agents@rc`，重启当前 Profile。也可以在 DSH 0.4.x 的 Profile 目录中任选一条命令安装。

在由 DSH 提供运行时依赖的 Profile 中，以下命令使用 `--legacy-peer-deps` 避免 npm 另装一套宿主依赖。在 DSH 0.4.0-rc.1 的 Web 测试中，省略该选项后创建会话会报 `Agent preset binding requires a scoped context`。

```bash
npm install --ignore-scripts --legacy-peer-deps dsh-external-agents@rc
# 或固定候选版本
npm install --ignore-scripts --legacy-peer-deps --save-exact dsh-external-agents@0.4.0-rc.1
```

手动安装后，在 Profile 的 `package.json` 中将 `"dsh-external-agents"` 加入 `dsh.profile.bundles` 并重启 DSH。

### DSH 0.2.x 和 0.3.x 插件页安装

打开 DSH **插件**页面，按你使用的 DSH 系列选择对应版本安装（DSH `0.3.x` 选 `dsh-external-agents@next` / `0.3.0-rc.1`，DSH `0.2.x` 选 `dsh-external-agents@latest` / `0.2.2`），启用后重启当前 DSH Profile。

### 通过命令行安装（在 DSH Profile 目录中执行）

**DSH 0.3.x：**

```bash
# 在你的 DSH 0.3.x Profile 目录中执行
npm install dsh-external-agents@next
# 或固定具体预发布版本：
npm install dsh-external-agents@0.3.0-rc.1
```

**DSH 0.2.x：**

```bash
# 在你的 DSH 0.2.x Profile 目录中执行
npm install dsh-external-agents@latest
# 或固定具体 0.2.x 版本：
npm install dsh-external-agents@0.2.2
```

安装完成后，确保 Profile 的 `package.json` 中 `dsh.profile.bundles` 包含 `"dsh-external-agents"` 并重启 DSH（详见[手动安装](./docs/usage.md#install-the-bundle)）。

## 支持的引擎

| 引擎 | 本地命令行工具 | 模型与推理强度 | 运行中追加指令 | 计划模式 | 图片 | 宿主工具（`dsh_host`） |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| **Codex** | `codex` (`app-server`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | `claude` (`stream-json`) | ✅ | — | ✅ | ✅ | ✅ |
| **Antigravity** | `agy` (`acp`) | ✅ | — | ✅ | ✅ | ✅ |
| **自定义或第三方** | 通过插件 API 接入任意 CLI，例如 [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) | ✅ | 可选 | 可选 | 可选 | 可选 |

你可以为其他命令行工具[开发驱动](./docs/build-a-driver.md)，也可以[添加会话导入器](./docs/development.md#add-a-session-importer)。

## 搭配 T3 Inbox

**T3 Code 体验（50%）。**

<p align="center">
  <img src="./docs/images/t3-inbox-new-session.png" alt="新会话页：左侧栏按注意力列出会话，其中一条停在待批准；输入区显示 Codex + Harness 工具" width="920" />
</p>

T3 Code 最抓人的不是界面，而是它把注意力放在会话之上：后台在跑的线程不占你的视线，只有需要你拍板时才浮上来。这个模型在 DSH 上可以由两个插件拼出来——**本插件决定「谁来跑」**，Codex、Claude Code、Antigravity 或你自己的 CLI，都跑在你的机器、你的仓库里；**[T3 Inbox](https://github.com/tungloong/dsh-t3-inbox) 决定「谁在等你」**（社区插件，MIT，与 T3 Code 官方无关），它接管左侧栏，按注意力分成置顶、收件箱、运行中、已收尾、已暂缓。

外部智能体跑的就是 DSH 的普通会话，运行态和待交互由宿主统一上报，所以两者能严丝合缝地拼上：

| 正在发生 | 它出现在哪 |
| --- | --- |
| Codex 在后台改三个仓库 | 运行中，折成一条 |
| 停下来等你批准或回答 | 收件箱，「待批准 / 待输入」 |
| 跑完你还没看 | 收件箱，「完成」未读 |
| 看过了，暂时不管 | 收尾 / 暂缓 |

一台电脑、几个仓库、十几个智能体，视野里只剩**此刻需要你的事**。随时可在设置里切回原生「工作区视图」。

<p align="center">
  <img src="./docs/images/t3-inbox-running.png" alt="运行中：Codex 在后台连续调用工具，侧栏把它折进运行中分区并显示耗时，主区滚动与阅读不被打断" width="920" />
</p>

## 更多 DSH 插件

- **[T3 Inbox](https://github.com/tungloong/dsh-t3-inbox)** 把侧栏换成注意力收件箱，和本插件搭配接近 T3 Code 的单机体验（见上一节）。
- [Yi Agent](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) 将 Yi Agent 接入 DSH。
- [Turn Rollback](https://github.com/ZY-WANG-0304/dsh-turn-rollback) 按对话轮次回滚会话和工作区文件。
- [Bundle Presets](https://github.com/ZY-WANG-0304/dsh-bundle-presets) 保存插件组合，方便下次一键应用。

## 许可证

[MIT](./LICENSE)
