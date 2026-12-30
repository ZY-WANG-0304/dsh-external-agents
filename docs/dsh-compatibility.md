# DSH 升级兼容性检查

先按[三方比对流程](development.md#review-an-agent-loop-upgrade)审查变更。即使合并没有冲突，也要分别检查官方包的改动和合并后保留的定制改动。不要为了让检查通过而替换上游原始基线。

当前分支以 DSH `0.4.1-alpha.1` 为基线。DSH 0.4.0 用户请使用主线发布包。

- `inbox` 保留实时输入的恢复位置。新增的 `admitting` 投影按消息 ID 记录待确认输入和最近 16 条确认或取消结果。
- 外部步骤在同一批次内先写入 `user/message`，再按需写入 `request/context`，避免首轮和切换模型时误取消已接收的输入。
- 重放 0.4.0 旧日志时，若 `request/context` 后紧接的消息批次包含同 ID 的 `user/message`，则按用户消息序号确认，保留原 RPC ID。遇到队列变更或步骤结束即停止匹配。仅重建投影，不修改日志或重新执行消息。
- 工厂生命周期与上游 Cordis 对齐，使用 `isLive` 和 `assertLive()`。插件及导入临时服务通过 `ctx.use()` 挂载。

```sh
DSH_MODULES_DIR=/absolute/path/to/target/node_modules \
YI_DRIVER_DIR=/absolute/path/to/unpacked/dsh-external-agent-yi \
npm run verify:upgrade
```

请使用来源可信、独立检出的 Yi 仓库或已解压的发布包（已用 0.2.0 验证）。检查脚本不会下载插件。缺少 Yi 时，检查无法完整执行，脚本会以非零状态码退出。

脚本先将目标版本的 Loop 和许可证与已审查的基线比对，解析核心对等依赖，再依次运行以下测试。每个测试套件都使用独立的临时 DSH 主目录。

1. **原生差分测试**，对比官方 Loop 和 Hybrid Loop 在原生执行路径上的行为。
2. 模型提供方测试。
3. JSONL 集成测试，使用真实的 Yi 插件和由脚本模拟的 app-server。
4. SQLite 上的 RC Inbox 测试。单独运行此套件可执行 `npm run test:sqlite`。
5. 打包后的启动测试。

只要有套件缺失，或有用例失败、跳过或标记为待办，检查就不能通过。原生差分测试会将场景名称与 `tests/native-baseline.txt` 逐一核对。新增或重命名场景时，应同时审查清单和测试代码。脚本还会确认清单中的场景已全部执行，防止只运行筛选后的部分用例。

## 0.4 系列候选版发布验证（2026-12-28）

五个 npm 包均已发布为 `0.4.0-rc.1`，使用 `rc` 标签。发布时 `next` 仍指向 `0.3.0-rc.1`，`latest` 仍指向 `0.2.2`。发布前在 DSH 0.4.0-rc.1、Node 24.22.3、Yi 0.2.0 环境中重跑了全部 463 项检查，全部通过。

在空目录中执行 `npm install --ignore-scripts --legacy-peer-deps dsh-external-agents@rc`，对照本地发布归档检查锁文件，五个包的版本和 SHA-512 均一致。将 npm 实际安装的包复制到独立临时 Profile，使用 DSH 自带依赖解析，不链接工作树源码，不加载工作区测试钩子。

以下两项发布后测试均通过，单独统计。测试未使用真实模型账号。

- 基础应用加载插件，未发生 Agent Loop 注册冲突。
- Web 应用通过宿主桥接使用 PTC 工具，并完成外部会话历史导入。

### 手动安装对照

使用 npm 11.16.0 和 Node 24.22.3 在空目录直接执行 `npm install dsh-external-agents@rc` 时，npm 安装了 34 个包，包括额外的 Cordis、DSH Agent 和 Scope。基础启动检查通过，但 Web 测试在创建会话时两次返回 `Agent preset binding requires a scoped context`。按上文命令只安装五个插件包，Web 测试两次通过。由 DSH 提供运行时依赖的 Profile 请使用 README 中的手动安装命令。该对照未覆盖插件页安装。

## DSH 0.4.0-rc.1 迁移（2026-12-27）

三方合并保留了外部引擎的路由改动。新建会话、恢复会话和从已有数据启动会话，均使用官方工厂的 `start` 方法。原生差分测试新增了对 `agent/request-finish` 重试条件、`beforeResend` 回调，以及引导消息（steer）入队后显式调用 `wake()` 的验证。

工作区路径取自默认环境的主目录。按工作区导入时，即使两个工作区共用同一主目录，也按用户选定的工作区 ID 导入。Web 集成用例还会检查另一个工作区是否保持原状。

升级检查在 Node 24.22.3 和 Yi 0.2.0 下通过，共执行 65 项差分测试、96 项模型提供方与桥接测试、175 项 JSONL 与集成测试、125 项 SQLite 测试和 2 项打包测试。加强后的共享目录用例已单独验证通过。本轮未使用模型提供方账号进行真实 CLI 会话测试。

## 0.3 系列候选版发布验证（2026-12-27）

`dsh-external-agents@0.3.0-rc.1`（`next`，`428df02`）面向 DSH 0.3.x。DSH 与 Agent Loop 均为 `0.3.0-rc.5`，Node 为 `26.13.1`，独立 Yi 驱动为 `0.2.0`。462 项检查全部通过，包括 64 项原生差分、96 项运行时与模型提供方及桥接、175 项 DSH/JSONL/Yi、125 项 SQLite 和 2 项打包测试。RC.2 的 Loop 基线和许可证与 RC.5 逐字节一致，三方合并预览复现了维护中的 Loop，两份 Runtime Kit 副本也一致。

发布后，在空目录中执行 `npm install --ignore-scripts --legacy-peer-deps dsh-external-agents@0.3.0-rc.1`，对照发布归档核验五个包的版本与 SHA-512 完整性。使用生成的锁文件在全新测试配置中运行 `npm ci`，不链接本地源码。基础应用启动和 Web PTC、宿主桥接与会话导入两项冒烟测试均在未使用工作区加载器的情况下通过，单独统计。

[外部执行记录](external-compatibility.md)区分了历史 CLI 实测与脚本测试。这些结果无法证明真实模型行为、Yi 缓存计量准确性或 DSH 0.4.x 兼容性。稳定版 0.2.x 使用独立配置，发布时不要求跨系列迁移配置。

## 第 5 阶段验收（2026-12-25）

在基于 `60d7aca` 的工作树上执行 `npm run verify:upgrade`，检查通过。验证环境为 DSH 和 Agent Loop 0.3.0-rc.4、Node 26.3.0 及独立 Yi 插件 0.2.0。官方 Loop 和许可证与已审查的基线逐字节一致，三方合并候选文件与项目维护的 Loop 一致，两份 Runtime Kit 副本也完全一致。

| 测试套件 | 通过数 |
| --- | ---: |
| 原生差分测试 | 64 |
| 运行时、模型提供方与桥接 | 68 |
| DSH 集成、JSONL 与独立 Yi 插件 | 163 |
| SQLite | 121 |
| 打包后的独立文本驱动与应用启动 | 2 |
| **合计** | **418** |

没有失败、跳过、取消或待处理的用例。5F.2 的 75 项专项检查不重复计入总数。[实际集成验证记录](external-compatibility.md#phase-5f--integration-acceptance-2026-12-25)单独归档。

宿主测试套件和内置驱动均未发现阻塞性缺陷。独立 Yi 插件的缓存字段映射问题仍需在该插件中解决。执行测试通过不能证明缓存用量统计准确。

## 上游依赖清单

请在 `@deepseek-ai` 命名空间下的目标版本包中逐项核对下表所列符号。即使文本合并没有冲突，这些依赖仍需人工审查。未标明包名前缀的路径均相对于 `dsh-hybrid-agent-loop/src`。

| 上游接口与行为 | 本地审查位置 | 回归测试 |
| --- | --- | --- |
| `dsh-agent` 的 Agents.setFactory、配置档案中的 startedBundles | `loop.mjs` 启动逻辑、插件包的 `cordis.patch.yml` | bundle-boot、打包测试 |
| `dsh-agent-loop` 的阶段、唤醒、取消、轮次和步骤顺序 | `loop.mjs` 内联的原生执行路径、`compatibility.mjs` 的失败状态锁定逻辑 | native-diff、rc1 |
| Inbox 消息领取、队列变更（splice）、恢复和同步插入事件 | `loop.mjs` 的状态投影、`compatibility.mjs` 的实时投递 | native-diff、rc1（JSONL 和 SQLite） |
| `dsh-agent` 的 AgentModel.current、modelSelectionProjectionDefinition 中的 pending 和 lastUsed | `compatibility.mjs` 的 selectTurnRoute、Host Bridge 的 `host-context.mjs` | native-diff、轮次路由 |
| `agent/pre-step` 的瀑布式调用、`agent/turn-stopping` 的串行调用、Cordis 事件分发 | `loop.mjs`、`compatibility.mjs` 的 live.admit 和 takeLiveAdmission | 轮次路由、实时投递准入、rc1 |
| AssistantStreamAttempt 构造函数、尝试计数器、revision、requestHeaderLogged 和 requestSurfaceGeneration | `compatibility.mjs` 的 executionHost 和 executeSelectedTurn，类由 `loop.mjs` 提供 | rc1、native-diff |
| `dsh-session-store` 的可见内容节点、deriveEventMessage、request/header 和插件记录 | `history.mjs`、`binding-store.mjs`、`session-projection.mjs` | rc1、bundle-boot |
| `dsh-session` 的 ToolCallRecovery、V4 的 assistant/attempt 和 `dsh-token-meter` 的替换规则 | `session-projection.mjs` 的步骤与事件投影 | rc1 用量统计与工具调用中断测试 |
| `dsh-tools` 的 ToolStep 和批处理流程、`dsh-system-prompt` 的提示词组装 | Host Bridge 的 `index.mjs`、`host-context.mjs` | dsh-integration、bundle-boot |
| `dsh-user-approval`、计划与权限服务 | `external-driver.mjs` 的策略与审批适配器 | dsh-integration、rc1 |
| `dsh-llm` 的 registerAdapter 注册归属与释放 | `registry.mjs` | native-diff、Yi 卸载与重新加载 |
| SessionData、createFromData、会话分叉与回放 | `loop.mjs`、Session Import 的 `index.mjs` | bundle-boot、rc1 |
| 输入框扩展槽位与 `modelSelection.lastUsed` 投影 | Provider 的 `client.js` | activity-and-bridge、真实浏览器冒烟测试 |

## 模块职责与状态归属

`loop.mjs` 通过 `compatibility.mjs` 进入兼容层。`external-driver.mjs` 负责适配宿主的策略、输入、历史、审批和贡献者服务。`session-projection.mjs` 负责编排单次调用内的步骤（Step）编号、处理流式内容块和 V4 事件、恢复已发布的工具调用，并向官方 Loop 报告当前步骤。

`runtime.mjs`、`binding.mjs` 和 `live-steer.mjs` 无需安装 DSH 即可运行。它们接收具体操作，无需传入 Agent 或 Session 对象。单次调用的状态保存活动 ID 和最终用量采样。每次尝试都会创建新的候选绑定和投递作用域。安全回退时丢弃候选绑定，保留已通过准入检查的这批用户输入。

`binding.mjs` 决定是否继承历史。宿主只在最后一个步骤写入后才记录已确认的检查点。独立调用测试在未安装 DSH 的环境中验证这项分工。测试加载器负责解析工作区内各包的导出，打包启动测试不使用该加载器。

- **轮次路由**。兼容层在每一轮（Turn）首次执行 pre-step 时创建该轮唯一的路由。原生模型之间仍可动态切换。系统不会把引擎另存为第二份模型选择。若待生效的选择与当前选择不匹配，官方投影会保留该待生效选择。
- **消息与恢复**。Inbox 管理消息和恢复。实时投递模块只判断消息是否符合投递条件，并管理尚未收到的确认（ACK）。发生失败时，先确定哪些输入可以触发唤醒并停止接收 ACK，再调用可能重入的清理逻辑。不能仅因队列里还有旧输入就唤醒执行。
- **实时投递准入**。宿主将实时投递的 pre-step 决策缓存在当前路由上，驱动和 Session 均不保存该决策。待生效的引擎切换不会使当前选择失效。准入后需要重新检查 Inbox 队首、驱动归属和策略。独立入口 `executeExternalCliTurn` 没有外层 Loop 路由，其准入状态仅在本次调用内有效。
- **取消与回退**。宿主负责取消。每次外部执行尝试负责自身的结束处理、资源管理和待处理任务的收尾，无权启动新的宿主轮次。只有明确确认分叉失败且可以安全回退时，才允许改用全新会话。仅有绑定不能证明历史已确认到某个位置。
- **推理与用量**。驱动 v1 负责推理、工具决策和模型提供方用量数据的标准化。每次调用只结算一次用量，不按投影生成的步骤分别结算。TokenMeter 由 DSH 管理。

自动化检查结束后，另行记录实际 CLI 版本、在浏览器中于当前轮次执行期间切换引擎的结果，以及下一轮行为、审批、重启、分叉和恢复结果。脚本模拟的驱动无法为这些检查提供实测证据。

## 历史记录与检查点约定

Host Bridge 和 Session Import 都将版本匹配的 Hybrid 包声明为对等依赖。`./history` 入口不导入宿主模块。它按顺序读取可见内容，排除运行时上下文和推理内容，先按宿主轮次分组，再按事件序号范围筛选。

历史查询工具包含起止两个边界，交接时则从检查点之后开始读取。只有交接流程会概括工具参数并合并相邻的工具结果。省略内容的引用与查询工具使用相同的索引，均从 1 开始。

`./binding-store` 维护现有插件记录格式。导入或正常完成时，将绑定记录之前的最后一个事件标记为检查点。临时写入时保留本次尝试先前的确认位置。旧版记录查找轮次结束事件时，搜索范围不能超过该记录自身的序号。

检查点无效时，回放可见历史，避免跳过输入。仅支持从会话末尾分叉时，必须有匹配的父会话记录，且此后没有新的操作。导入是否提交仍以导入来源记录为准，不能仅凭绑定记录判定。

## 从 RC.2 升级到 RC.4 的演练（2026-12-21）

上游 Loop 和许可证均无变化。三方合并候选文件通过语法检查，与项目维护的 Loop 一致。已对照各预设范围内的工具发现机制，检查 RC.2 的聊天工具和计算机操作默认设置。宿主预设未改动。旧版 CUA 构建清理指南不适用于 npm 运行时包。

- **运行中切换引擎**。在独立的 Chrome 环境中运行 RC.4 Web PTC，暂缓返回 Codex 的首次响应，选择 Claude，发送引导消息，再发起新一轮对话。最初的探针统计的是 HTTP 请求（Codex、Codex、Claude），该计数不能代表 CLI 轮次。UAT-01 要求在放行首次响应前收到 Inbox 的实时 ACK，全程只有一个 Codex 轮次 ID，下一次模型请求包含引导消息，且 Claude 仅在下一个 DSH 轮次接手。运行图标读取 `lastUsed`，选择器显示待生效的选择。
- **新建、恢复与分叉**。Codex 0.178.0 和 Claude Code 2.1.351 均使用真实进程，由本地 HTTP 服务返回预设的确定性响应。两者都通过了新建会话、跨进程恢复和分叉后标识独立性测试。此次验证未覆盖分叉截断或云端推理。
- **拒绝命令与重启**。在 Chrome 中拒绝一条 Codex 命令后，`approval/decided` 记录了 `rejected`，下一次模型请求包含该拒绝结果。使用同一份临时配置重启 RC.4 宿主后，Codex 恢复了原线程，并推进了已确认的检查点。
- **其他驱动**。Antigravity 1.6.1 完成 ACP 初始化。Yi 0.1.20-dev+3d4885ff 完成初始化并列出模型。两者都未进行需要账号认证的推理。独立 Yi 0.2.0 插件测试套件使用脚本模拟的 app-server。

## 第 4 阶段验收（2026-12-22）

在 `60d7aca` 之后回放 UAT-01，确认共有两个 DSH 轮次、两个步骤。此前按三个步骤计算有误。Codex 跟踪记录中只有一个轮次 ID，引导消息对应的用户条目位于任务开始与完成之间。Claude 接手了下一个 DSH 轮次。

后续升级时，请同时保留 Inbox 实时队列变更（splice）记录和 CLI 轮次 ID。仅凭选择器、最终徽标和 HTTP 请求次数，无法证明消息已实时投递。

在 JSONL 和 SQLite 两种后端上都要运行 `tests/rc1.test.mjs`。`live admission:` 系列用例涵盖独立执行、正常投递、等待生效的切换、准入拒绝、策略变化、驱动拒绝、编辑、准入期间执行结束、新一组请求以及钩子报错。核对原生行为基线时，应逐项比对 `tests/native-baseline.txt` 中的场景名称，不能用各后端的测试总数代替。
