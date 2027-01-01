# 外部 Agent 的手动压缩与自动续跑

设计已确认 · 2026-12-31 · 基线 71db50f / DSH 0.4.0-rc.1

[开发指南](../../development.md) · [驱动契约](../../build-a-driver.md)

用户在空闲会话输入 `/compact`，应压缩当前引擎已绑定的原生会话。执行长任务时，外部引擎自行决定何时压缩并继续。DSH 展示可确认的进度，保持原有任务、权限和会话归属。

[实施计划](../plans/2026-12-31-external-agent-compact.md)

## 现状与范围

当前 external-agents Profile 禁用了官方 command-compact 和 compaction-basic。DSH 拒绝未知斜杠命令。官方后端写入 DSH 历史检查点，直接向外部虚拟适配器请求摘要会遇到 UNSUPPORTED_OPTION。

下表记录独立测试会话的结果。测试使用仓库驱动，Codex 手动测试直接使用 App Server。尚未验证完整 DSH UI。

| 引擎 | 手动 | 自动 |
| --- | --- | --- |
| Codex 0.178.0 | RPC 完成，恢复后答对验证码 | 同轮两次压缩，继续读文件并完成 |
| Claude Code 2.1.351 | 33.279 秒压缩完成，49,315 → 10,444 tokens，驱动等到测试在 150 秒中止 | 同轮三次压缩，包括两次读文件之间，最终结果正确 |
| Antigravity 1.6.7 | ACP 声明 compact，执行后写入摘要，恢复成功 | 恢复后在首个工具前生成摘要，同轮完成两个工具。工具之间触发仍待验证 |

首版仅支持无参数命令。保留 DSH 历史、跨引擎 handoff、Fork 和 Rewind 现有语义。外部压缩不生成 DSH compact-checkpoint，不把摘要作为新提示词注入，不修改全局压缩阈值。

## 设计选择

推荐由 DSH 负责命令和状态，由外部 CLI 压缩其持有的线程。用户的成功标准是下一次发言仍能恢复同一线程，长任务在压缩后无需用户补发消息就能完成。单独看到 token 数下降不能证明这两点。

| 方案 | 收益 | 成本与限制 |
| --- | --- | --- |
| 各驱动调用原生压缩（推荐） | 直接影响下次恢复的上下文，复用原生续跑 | 三套完成信号不同，部分结果只能标为未确认 |
| 只压缩 DSH 历史 | 复用宿主检查点，缩短跨引擎传递的历史 | 已绑定的外部线程仍可能接近上限，且需要可调用的摘要模型 |
| 同时压缩两份历史 | 宿主与外部线程均可缩短 | 可能重复计费，两侧部分成功时无法原子回滚，摘要内容也可能分歧 |

## 组件边界与数据流

**手动路径**　命令处理器解析当前路由，原生模型直接委托宿主。外部模型进入会话维护区，读取该引擎的绑定，调用驱动并等待一次终态。维护区覆盖从校验绑定到关闭本次进程的全过程。命令结果只写入命令日志。切换界面不会改变执行目标。

**自动路径**　驱动从现有执行流中识别压缩事件，混合循环按会话、轮次和活动 ID 更新状态。一次压缩完成只结束该活动。Codex 的 turn/completed、Claude 的最终 result、AGY 的 session/prompt 响应仍决定业务轮次何时结束。若压缩活动缺少结束事件，用户中止轮次时标为取消，其他结束情况标为未确认。

**状态归属**　命令处理器持有手动操作 ID 和取消信号。驱动持有协议关联信息，负责区分历史回放和当前事件。展示层仅消费归一化状态，不持有 CLI 进程或决定重试。原生摘要正文不进入状态事件。

### 状态转换与终态判定

以下是目标行为。末尾列出回归验收场景。共享层只处理 Driver v1 的通用信号，厂商协议证据见 C3。

#### 手动命令

每个 operationId 独立结算。命令依次经过校验、调用驱动、等待结果、结束。只有驱动知道原生请求是否已经发出。进度事件只用于观察，不能代替 compact() 的返回或异常。手动命令行始终保留。

| 阶段或证据 | 动作 |
| --- | --- |
| 当前路由为已注册原生适配器 | 委托宿主。旧外部绑定不阻止合法的同名原生路由 |
| 路由失效、驱动缺少 compact、resume 为 false、没有本会话独立绑定 | 在发送前拒绝，不回退、不新建线程 |
| 只有 ACK、进度、历史回放或其他线程事件 | 继续等待，历史事件不推进本次状态 |
| 原生成功证据完整 | 返回 completed。仅展示已知统计 |
| 原生明确没有可压历史 | 返回 no_change。缺少统计或空响应不能作为依据 |
| 已发送，失联、超时或结束时缺少充分证据 | 返回 unconfirmed。提示先检查会话，禁止自动重发 |
| 明确失败，包括发送前初始化失败 | 抛出原始错误，保留原因 |
| 用户取消或原生明确取消 | 抛出取消异常。调用驱动后无法排除已生效时提示风险。宿主抢先结束命令时只追加一次独立警告 |

取消与失败沿用异常路径。CompactResult 仍只有三种 outcome。五分钟超时通过信号请求停止，驱动应及时清理并结算。未清理前保持维护锁，避免并发写同一线程。第三方驱动忽略信号时可能持续占锁。

#### 证据顺序

1. 先核对请求、会话与原生事件来源，过滤回放和无关事件。不能将历史非空成功当作本次手动命令结束。
2. 按接收顺序处理证据。同一批数据内，先处理已入队的有效响应和错误，再处理后续损坏行。已经确认的失败优先于后续取消、断线或超时。只有无法确定结果时才使用 unconfirmed。
3. 首次有效终态结算后忽略迟到事件。压缩活动结束不等于业务轮次结束。

#### 业务轮次内的压缩活动

按会话、轮次和活动 ID 关联。允许直接收到终态，也允许从 running 转入终态。重复 running 不新建节点。终态不可逆，同一轮下一次压缩使用新 ID。无活动证据时不生成进度。下表按从上到下的顺序匹配，下一状态和可见性由宿主决定。

| Driver v1 输入或宿主事件 | 当前状态 | 下一状态 | 聊天节点 |
| --- | --- | --- | --- |
| 任意迟到事件 | 已结束 | 保持 | 保持 |
| failed、declined，或 completed 且 isError 为 true | 未开始或运行中 | failed | 可见 |
| interrupted | 未开始或运行中 | cancelled | 可见 |
| completed 且没有错误 | 未开始或运行中 | completed | 隐藏 |
| running | 未开始或运行中 | running | 可见 |
| reported 或无法识别的活动 | 任意 | 保持 | 不创建 |
| 用户取消轮次 | 运行中 | cancelled | 可见 |
| 其他轮次结束或断线，没有终态 | 运行中 | unconfirmed | 可见 |

来源 trigger 和状态独立。缺省为 unknown，允许升级为 auto 或 manual。已知来源不因后续缺失或非法值降级。保留首个明确来源。统计只合并有效的非负安全整数。no_change 是手动结果，展示层也兼容已有的 no_change 记录，不新增 Driver v1 活动枚举。

#### 聊天节点与回放

- 活动从首次展示到结束保持同一 key 和锚点。completed 和 no_change 返回原节点并设置 visibility 为 hidden。其余状态为 visible。已发布节点禁止通过返回 null 撤回。
- 只有不带轮次的手动命令取消警告使用独立命令 ID。带轮次的 manual 活动沿用原活动 ID，取消时原位更新。
- 实时刷新、重新打开会话和分页仅加载终态时，最终可见性一致。已关闭轮次仅剩 running 时显示未确认。展示事件不进入模型历史。

#### 回归验收场景

| 场景 | 验收断言 |
| --- | --- |
| DSH 组装器先发布 running，再单独刷新 completed 或 no_change | 同 key 从 visible 变 hidden，无撤回异常或整窗重建。冷回放和仅终态分页同样隐藏 |
| 带轮次 manual 活动中断，另有无轮次的命令取消 | 各自仅一条记录，无残留 running，不跨轮合并 |
| 第四方驱动报告 declined、interrupted、completed 加 isError，随后重复成功 | 分别保持失败、取消、失败。终态省略 trigger 时保留原来源 |
| Claude 回放非空成功后出现真实手动边界和零轮空成功，或出现真实错误 | 分别完成或报告原始错误，不提前结束 |
| 三驱动收到明确错误，紧跟带换行的损坏 JSON | 保留原始错误。仅收到截断回包时仍为未确认 |
| Antigravity 先发明确错误再返回 cancelled | 保留错误原因。仅收到取消时仍报告取消 |

## 修改清单与行为契约

### C1　统一命令入口

- [ ] 在入口 bundle 的组合配置和 hybrid loop 中增加可选命令处理器。每个组合只能有一个 compact 命令所有者。当前官方命令禁用的组合由插件注册。已有官方命令时保留原注册，提示需要显式切换至统一入口，禁止静默覆盖或重复注册。发布前验证两种安装顺序。
- [ ] 从命令所属 agent 读取当前模型路由。原生路由委托已挂载的官方 compaction 服务，缺失时提示未启用。保持官方空历史、取消和失败语义。外部路由只调用选中驱动，失败不得回退到 DSH 摘要。
- [ ] 外部路径使用 [runMaintenance](../../../packages/dsh-hybrid-agent-loop/src/loop.mjs) 串行化。执行中或重复提交时拒绝，维护期间新消息排队，结束后按序处理。合并命令和 agent 的取消信号，所有退出路径释放资源。
- [ ] 在维护区内复核 provider、engine、工作目录、权限及绑定归属。无绑定、继承但尚未独立 fork、原生会话失效或驱动不支持时明确提示。禁止创建新线程、操作父线程或自动重试压缩。
- [ ] 只压缩该线程已接收的上下文。保持 externalSessionId 和 syncedUpToSeq 不变，下次正常发言仍按原水位传递增量。命令不新增业务轮次，不拼入 handoff、附件、计划提示或用户消息。

### C2　可选驱动接口

- [ ] 更新 [Driver v1 校验](../../../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs)、注册表及驱动指南。以下为拟议签名，旧驱动缺省视为不支持。有 compact 方法即可尝试手动压缩，自动进度由实际收到的活动决定。宿主不维护驱动名称列表，不解析厂商字段。

```ts
type CompactStats = { beforeTokens?: number, afterTokens?: number, durationMs?: number }
type CompactResult = CompactStats & { outcome: 'completed' | 'no_change' | 'unconfirmed' }
// input 复用原生进程启动配置、权限和取消信号，必须带 externalSessionId
type Compact = (input: CompactInput, sink: DriverSink) => Promise<CompactResult>
```

- [ ] 调用方生成 operationId。复用现有 activity.kind = compaction，携带 id、阶段、触发来源及可选统计。来源不明时标为 unknown。按本次进程、会话和操作关联，忽略历史回放、重复终态和其他线程事件。
- [ ] 只有原生成功证据才能报告 completed。明确无可压历史返回 no_change。已发送后断线、超时或缺少确认返回 unconfirmed，提示可能已生效。明确失败和取消沿用驱动错误路径。取消等待不能承诺撤销已完成的原生压缩。

验收时注册一个没有内置引擎依赖的第四方驱动。它只实现可选 compact 方法，不声明额外能力标志，也不发送进度。命令必须正常完成且不能调用 startTurn。删除 compact 后注册仍成功，手动命令提示不支持。

### C3　三个驱动

- [ ] [Codex](../../../packages/dsh-external-agent-providers/src/drivers/codex.mjs) 恢复目标 thread 后调用 thread/compact/start。先监听再发送，ACK 只代表受理。匹配 contextCompaction 的 thread 和 item，等待 item/completed，检查错误。自动压缩复用现有事件，继续等待原 turn/completed。
- [ ] [Claude](../../../packages/dsh-external-agent-providers/src/drivers/claude.mjs) 通过 stream-json 恢复后单独发送 /compact。识别 system/status 的 compacting 和 system/compact_boundary 的 compact_metadata，读取 trigger、pre_tokens、post_tokens、duration_ms。
- [ ] Claude 手动命令可能没有 UserPromptSubmit。仅在专用手动操作已发出、确认同会话新鲜的 manual boundary 后，允许后续空 success 且 num_turns=0 的结果完成操作。以当前进程发送命令后的 compacting 状态作为起点，记录恢复阶段已见事件 UUID，遇到没有可靠起点的空结果时保留历史过滤，若请求结束仍无法排除回放则返回 unconfirmed。不得全局设置 promptSeen 或放宽普通 resume 的过滤。错误优先，自动 boundary 不能结算普通请求。
- [ ] [Antigravity](../../../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs) 用 session/load 恢复，确认当前 ACP 命令目录声明 compact，再用 session/prompt 单独发送 /compact。检查响应和错误通知。单独的 end_turn 无法证明已生成摘要，没有确证时显示“命令已结束，压缩结果未确认”。禁止生产代码读取私有 SQLite 或调用磁盘整理命令。
- [ ] AGY 已复现执行器返回 no messages fit within the context token budget 后仍发送 end_turn。优先使用结构化错误。只有文本时限定已验证的执行器错误格式及消息位置，覆盖分片和普通引用反例，避免把模型引用的错误文本判成执行失败。

### C4　自动续跑与可见反馈

- [ ] [runtime.mjs](../../../packages/dsh-hybrid-agent-loop/src/runtime.mjs) 将已识别的压缩活动交给状态展示层。每次自动压缩在聊天消息流中占一条记录，成功或无需压缩时立即收起，回放时也不展示成功记录。失败、取消和未确认状态保留。输入框上方不重复展示。外部摘要不可用时不显示预览按钮，不伪造工具调用或写入模型可见文本。中英文文案覆盖正在压缩、已完成、无需压缩、未确认、失败、已取消。
- [ ] 自动压缩由 CLI 驱动，禁止追加“继续”、重发用户输入、重启 turn 或并行调用宿主摘要。一次请求可压缩多次。无可靠事件时维持正常执行状态，不根据等待时长或 token 下降猜测压缩。
- [ ] 仅展示原生报告的统计值。区分累计计费用量和当前上下文占用，缺失数据不补零。结束、取消或断线时收起运行状态。切换会话时只显示所属会话的记录，返回时可查看最新状态。手动 /compact 保留宿主命令行，同一结果不重复拼接中英文。

## 验收与回归

每项均为待实现后的验收条件。先在 [驱动测试](../../../tests/activity-and-bridge.test.mjs) 回放脱敏协议，再在 [宿主集成测试](../../../tests/dsh-integration.test.mjs) 验证命令和队列，最后运行真实 CLI 与 DSH Web UI。

| 编号 | 操作 | 通过条件 |
| --- | --- | --- |
| T1 / C1 | 切换原生、三种外部、无能力驱动，测试两种命令组合 | 注册无冲突，正确分发或明确提示，非法参数不启动进程 |
| T2 / C1 | 忙时执行、双击、维护中发送两条消息、取消、断线 | 最多一次压缩，两条消息各执行一次且顺序不变，无残留进程或忙状态 |
| T3 / C1 | A → B → A 后先压缩再发言，另测未独立 fork 的子会话 | B 的增量仍只交接一次，父线程未变，绑定及水位未被命令推进 |
| T4 / C2–C3 | Codex 回放 ACK、异线程、重复事件、错误、仅有 started | 不提前成功，不串线程，终态只结算一次 |
| T5 / C3 | Claude 回放历史空结果、新 manual boundary、空成功，另测自动 boundary、历史 boundary 和错误 | 手动正常结束且无需等超时，普通 resume 不提前结束，错误可见 |
| T6 / C3 | AGY 命令缺失、正常返回、预算错误后 end_turn、模型引用同样文本 | 不把命令当普通聊天，不虚报成功，不误判引用 |
| T7 / C4 | 三端各跑一次真实自动压缩，记录原生事件与驱动终态 | 同一请求在压缩后仍执行工具，结果正确，无用户补发。另记录 AGY 能否在工具之间触发 |
| T8 / 全链路 | Web UI 手动压缩后恢复，自动压缩中切换会话再返回 | 进度和终态归属正确，无虚构数字，原线程保留验证码。提交实际查看过的连续截图或录屏 |

### 关键回归序列

1. Claude 恢复时先回放空 success，随后手动命令经历 compacting、manual boundary、空 success。即使没有 UserPromptSubmit，也必须消费最后一次结果并关闭进程。删除 manual boundary 或替换为 auto 后，不得宣告手动成功。
2. Codex 在读第一个文件后发出压缩开始和结束，再读取第二个文件。在最终 turn/completed 前不能释放业务轮次或唤起排队消息。
3. AGY 分别回放无正文的 end_turn 和带预算错误的 end_turn。前者只能确认命令结束，后者应报告失败。测试环境对摘要的独立核实不作为生产端成功信号。

### 实测复现条件

使用独立目录和新会话。准备两个不同内容的文件和随机验证码，要求分别顺序读取并返回三项。手动测试压缩后只问验证码，不在追问中重复答案。自动测试在填充上下文后只发一次任务，保留压缩与工具事件顺序、原生会话标识的脱敏值及最终输出。单凭答对验证码不足以证明发生了压缩。

| 引擎 | 本次使用的测试进程参数 |
| --- | --- |
| Codex | `-c model_auto_compact_token_limit=18000` |
| Claude | `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=1` 和 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=60000`，恢复已有约 53K 输入的测试会话 |
| AGY | 先以 `AGY_CLI_AUTO_COMPACT_OVERRIDE=52000` 积累约 27K 上下文，再以 `26000` 恢复并发起任务 |

这些数值只用于复现，依模型窗口和系统提示调整。禁止把测试阈值写入用户配置。AGY 可在隔离测试中只读核实摘要及后续工具记录。报告中不保存原始会话内容、密钥或推理流。
