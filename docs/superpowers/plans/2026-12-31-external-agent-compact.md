# External Agent Compact Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 在 DSH 中压缩当前绑定线程，并显示引擎自主压缩的进度，保持业务轮次连续。

**Architecture:** 宿主管命令、绑定与互斥。驱动负责协议、进程、回放过滤和终态确认。共享层通过可选方法发现能力，通过已有活动流接收进度，完全不依赖引擎名称。

**Tech Stack:** Node.js ESM、node:test、Cordis、DSH 0.4.0-rc.1、Driver v1。

---

[设计及 T1–T8](../specs/2026-12-31-external-agent-compact-design.md) · [测试环境](../../development.md)

在子仓根目录执行。使用开发指南指定的 DSH_MODULES_DIR。每项先加测试、单独运行并确认预期失败，再实现并重跑。每项完成后检查 git diff，未经用户要求不提交。

## 1　以第四方驱动固定接口（C2）

- [ ] 在 tests/activity-and-bridge.test.mjs 加入如下契约测试。先运行 npm test，预期非法方法未被拒绝。
```js
test('compact: optional method on an unrelated v1 driver', async () => {
  const { assertValidDriver } = await import('../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs')
  const base = { contractVersion: 1, id: 'fixture',
    provider: { id: 'example', displayName: 'Example' },
    startTurn() { throw Error('unexpected turn') } }
  assert.doesNotThrow(() => assertValidDriver(base))
  assert.throws(() => assertValidDriver({ ...base, compact: true }), /compact/)
  const driver = { ...base, async compact({ externalSessionId }) {
    assert.equal(externalSessionId, 'original')
    return { outcome: 'completed' }
  } }
  assert.doesNotThrow(() => assertValidDriver(driver))
})
```
- [ ] 在 packages/dsh-hybrid-agent-loop/src/driver-v1.mjs 的 capabilities 早退前加入检查。在 docs/build-a-driver.md 写明缺省行为。保留 contractVersion 1。
```js
if (driver.compact !== undefined && typeof driver.compact !== 'function') {
  throw new TypeError('driver.compact must be a function')
}
```
- [ ] npm test 应通过。注册表 getDriverByProvider 已返回原驱动，无需维护另一个能力表。方法存在表示可尝试，运行时能力不足由驱动在发送前拒绝。不会上报进度的驱动同样可用。

## 2　维护操作与命令分发（C1、T1–T3）

- [ ] 在 tests/dsh-integration.test.mjs 注册上面的 fixture，通过真实命令入口触发。断言 compact 收到 original 且仅一次，startTurn 未调用，会话未追加用户消息，绑定和同步水位不变。旧驱动报不支持。运行 npm run test:dsh，首次应缺少命令。
- [ ] 新建 packages/dsh-hybrid-agent-loop/src/compact.mjs，从同目录 index.mjs 挂载。入口组合 packages/dsh-external-agents/cordis.patch.yml 保持单一命令所有者。原生命令已占用时不覆盖，原生路由直接委托已挂载的宿主服务，避免套两层维护锁。
- [ ] 外部路径复用 external-driver.mjs 中的工作目录和权限解析、binding-store.mjs 的 readCliBinding。校验当前会话归属和启用状态，拒绝未独立 fork 的绑定。仅向驱动传递启动必需字段，禁止传递完整 agent 或 session。核心调用如下，外层命令负责生成 operationId、定位 driver 和建立 sink。
```js
return agent.runMaintenance(async signal => {
  const binding = readCliBinding(agent.session, driver.id)
  if (!binding || binding.inheritedFromFork || !binding.externalSessionId ||
      binding.dshSessionId !== agent.session.id ||
      registry.getDriverByProvider(agent.model.current().provider) !== driver)
    throw new Error('No owned session')
  const combined = AbortSignal.any([signal, invocation.signal])
  combined.throwIfAborted()
  return driver.compact({ operationId, cwd, permission, externalSessionId: binding.externalSessionId,
    signal: combined }, sink)
})
```
- [ ] 限制结果为 completed、no_change 或 unconfirmed，其他值按协议错误处理。重跑 npm run test:dsh，补齐 T2 双击、取消、两条排队消息、T3 切换和父子会话。比较命令前后绑定记录，所有场景均不能创建新线程。

## 3　独立适配原生协议（C3、T4–T6）

仅修改 packages/dsh-external-agent-providers/src/drivers/ 下的驱动。每个驱动复用自己的启动、恢复、审批及进程回收逻辑。各自实现 compact(input, sink)，共享层不拼接斜杠命令，不解释 CLI 消息。每项在 tests/activity-and-bridge.test.mjs 的模拟 CLI 中回放下列序列，先确认 npm test 失败，再逐项转绿。

- [ ] codex.mjs 在恢复目标线程后先装监听再发送 RPC。ACK 后检查 promise 仍未结算，错误线程的 completed 必须忽略。以本次 thread、turn 与 item 关联，重复终态仅消费一次。
```js
await proc.rpc('thread/compact/start', { threadId: input.externalSessionId })
```
- [ ] claude.mjs 在独立恢复进程中仅发送 /compact。按序回放历史空结果、compacting、新 manual boundary、空 success。无 UserPromptSubmit 时仍要结束。只在手动操作内使用下列判据，保留普通 resume 的 promptSeen 保护。测试删除 boundary、替换为 auto、重复 UUID 和失败。
```js
const manualBoundary = msg.type === 'system' && msg.subtype === 'compact_boundary'
  && msg.compact_metadata?.trigger === 'manual'
const emptySuccess = msg.type === 'result' && msg.subtype === 'success'
  && !msg.is_error && msg.num_turns === 0 && !msg.result
```
- [ ] antigravity.mjs 在 load 完成后验证 ACP 声明 compact，再单独提交。测试能力缺失不调用 prompt，预算错误加 end_turn 失败，模型引用错误不误判，只有 end_turn 返回 unconfirmed。
```js
await proc.rpc('session/prompt', { sessionId: input.externalSessionId,
  prompt: [{ type: 'text', text: '/compact' }] })
```
- [ ] 分别模拟发送前失败、发送后断线、取消、迟到终态。断言不重试、监听和子进程已清理。每个驱动只依赖公共契约，无横向导入。

## 4　进度与业务轮次隔离（C4、T7–T8）

- [ ] 修改 tests/activity-and-bridge.test.mjs 中现有 compaction 投影用例。注入两对 running/completed 后再发送文件活动和最终文本，断言可见四次阶段更新、零个伪工具、正常文本且只结束一次。npm test 首次应缺少状态更新。
- [ ] 在 packages/dsh-hybrid-agent-loop/src/runtime.mjs 原有 compaction 早退处转发独立状态，session-projection.mjs 提供可选出口。保持旧宿主无出口时安全跳过。只传白名单字段，不暴露原始协议或摘要。
```js
if (activity.kind === 'compaction') {
  output.compaction?.({ id: activity.id, status: activity.activityStatus })
  return
}
```
- [ ] 在 packages/dsh-external-agent-providers/src/client.js 和同包 locale/ 接入会话状态和中英文文案。按会话、轮次、活动 ID 隔离。可选统计只显示驱动明确报告的非负整数。在聊天流内更新同一条记录，成功及无需压缩时立即隐藏，保留异常提示和手动命令记录。不支持可观察进度时保留普通任务状态。
- [ ] 运行 npm test、npm run test:dsh、npm run test:native-diff 和 git diff --check。预期全部通过，无原生行为差异。
- [ ] 隔离 Profile 按设计 T7、T8 真实复测。核对自动压缩后剩余工具、最终内容、绑定、上下文统计及切换会话后的状态归属。保存并查看连续截图或录屏，仅附脱敏证据。测试未触发压缩时不得记为通过。
