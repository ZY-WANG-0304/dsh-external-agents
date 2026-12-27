# External execution compatibility — DSH 0.3.x

The published `0.3.0-rc.1` bundle passed the [RC.5 gate and npm smoke checks](dsh-compatibility.md#published-candidate--2026-12-27).
The real CLI matrix below records RC.4 runs, not a repeat on RC.5. Optional
features depend on driver declarations and the protocol negotiated by each CLI.

Historical audit baseline: `34f7240`. The host owns input admission, durable events, scheduling
and host tool policy. Drivers own inference and CLI tools. Do not simulate a
model call or run an observed CLI action again. A host turn may contain several
driver invocations when a plugin supplies more work.

Evidence: **probe** = isolated Cordis/JSONL runtime with a scripted driver;
**test** = existing regression coverage; **source** = static mapping only;
**open** = not verified. None establishes real CLI or browser parity. Probes
F–G also cover replay and storage; G repeats the prefix sweep on SQLite.

For the upgrade gate and current acceptance record, see the [DSH compatibility notes](dsh-compatibility.md).

## Phase 5F — integration acceptance (2026-12-25)

The RC.4 working tree passed the following checks. Evaluate delivery, routing and
settlement, not model answers or voluntary tool use. An unsupported optional
capability is not a failed mapping. A failed mapping remains a failure even
when its owner is outside this repository.

| Real CLI | Verified with the isolated installation | Limits |
| --- | --- | --- |
| Codex 0.178.0 | Model discovery, new/resume, tip and historical fork. The fork reply excluded the later parent turn. A missing thread before dispatch led to one fresh handoff; the next turn resumed the replacement. | Missing ID injected for the probe, not a deleted user thread. |
| Claude Code 2.1.351 | Model discovery, new/resume, distinct tip fork, manual permission flag and persisted usage. | Not a historical fork or a test of every permission mode. |
| Antigravity 1.6.4 | Model discovery, negotiated ACP new/load/fork. Prompt text chunks, driver deltas and DSH text matched on all three turns, each ending in `end_turn`. | Applies to the capabilities negotiated by this version. |
| Yi Agent 0.1.20-dev+3d4885ff with independent plugin 0.2.0 | Model discovery, new/resume and `turn/interject` ACK matching the active turn through completion. | No native fork declared. Cache mapping failed separately; see below. |

**Independent plugin defect:** `dsh-external-agent-yi` 0.2.0 emits
`cachedInputTokens` and `cacheCreationInputTokens` instead of Driver v1
`cacheReadTokens` and `cacheWriteTokens`. A scripted sample with nonzero
read/write counts (4/3) exposed the mismatch. Fix and retest the mapping in
that plugin, including absent and zero counts. This is neither a Driver v1
compatibility defect nor evidence of a Yi CLI limitation. Do not translate
these aliases in the host or count successful execution as a cache test.

Cross-engine checks used real Codex and Claude Code with a deterministic Native
adapter. After reload, Codex received only the intervening changes. Cancelling
after admission left the confirmed checkpoint unchanged; the cancelled request
returned as history, not a second instruction. A concurrent session in the same
workspace completed independently. Late events, transport faults and interrupted
logs were controlled tests, not physical crash tests.

The shared RC.4 Web check used Chrome, real Codex and Claude Code processes and
local scripted model responses. Selecting Claude during Codex execution changed
the picker, not the running icon. The queue's steer action produced a live Inbox
splice inside one Codex turn; Claude ran next (two turns, two steps). Approval
rejection reached Codex. Stop, subsequent send and browser reload preserved the
visible cancellation and message attribution. This did not exercise Yi's UI,
every model or permission combination, or a host restart.

## Phase 5D — adapter mapping audit

Accept accurate declarations, outbound parameters and inbound event mappings, not feature parity. An absent CLI capability is not an adapter defect. A false declaration, dropped field, wrong owner or false success is. The following reflects bundled driver source and the independent Yi 0.2.0 fixture, not every installed CLI version.

| Driver | Input and control mapping | Output and recovery mapping |
| --- | --- | --- |
| Codex | Local images, developer instructions, MCP config, sandbox and approval policy. Plan requests read-only collaboration; live steer targets the bound turn. | Resume and turn-specific fork. Scope terminal notifications to the active thread and turn when IDs are present, including before `turn/start` replies. Convert usage totals to invocation counters. |
| Claude Code | Inline images or reference notes, appended system prompt, MCP config, permission and Plan flags. Queue rather than live steer. | Session resume and tip fork. Prefer result usage, otherwise aggregate by message ID. Missing cache counts are not measured zeros. A model window alone is not a token sample. |
| Antigravity | ACP image negotiation, stdio MCP, mode/model selection, Plan directive fallback. Without native append, resend changed guidance on resume. Queue rather than live steer. | Load/fork is negotiated. Suppress replay through the response boundary. Deliver preceding prompt updates before settling. Only `end_turn` is success. Use `usage_update.size` for the window, never `used` for billing. Turn counters come from the prompt response. |
| Independent Yi 0.2.0 | Declares images, resume and live steer, no per-turn MCP injection or native fork. Source maps Plan to read-only sandbox and guidance. | Integration tests cover registration, prompt delivery, resume and unload. The fixture emits `cachedInputTokens` and `cacheCreationInputTokens`, not v1 `cacheReadTokens` and `cacheWriteTokens`. Cache accounting is not verified or translated by the host. This is a separate driver-package mapping issue, not proof of a CLI limitation. |

Evidence in `tests/`: `activity-and-bridge.test.mjs` (`driver mapping:`, `drivers map permission modes`, `forward native fork parameters`) uses controlled subprocesses. `dsh-integration.test.mjs` exercises scoped MCP catalogs, single host approval, Plan filtering, attachment resolution, denied permissions and the independent Yi package. `rc1.test.mjs` covers live admission, ACK ownership, activity terminals, usage settlement and persistence. These checks do not certify live model tool selection, CLI enforcement, browser rendering or third-party feature parity.

## Phase 2 changes since the baseline

The matrix and probes below record **pre-fix** observations. For current driver
requirements see `build-a-driver.md`. Regression cases use the real RC.4 loop,
scripted drivers and simulated transports, not browser or paid CLI sessions.

| Phase | Current behavior | Regression entry points |
| --- | --- | --- |
| 2A | Scoped pre-step listeners admit live input; rewrites and changed policy require queued delivery. Keep text whitespace, mark image positions, reject unresolved input. Render dynamic host context alongside static guidance. Forward authoritative batch contexts and conclude only the CLI invocation. | `rc1.test.mjs` and `dsh-integration.test.mjs`: `external admission`, `live admission` |
| 2B | Retry only explicit pre-execution fork failures without activity. Recreate contribution scope and sink, close callbacks before ACK drain, preserve unstarted claims except permission rejection. | `rc1.test.mjs`: `external attempt`; `dsh-integration.test.mjs`: `Native fork routing` |
| 2C | Commit external step admission as a single Session batch. Derive each visible node at its actual sequence. Use canonical tool IDs, per-engine confirmed watermarks and provisional binding records. | `rc1.test.mjs`: `external history`, `atomic admission` |
| 2D | Settle open streams in their owning step, use authoritative block ends, project progress without tool execution, deduplicate terminal activity, and settle usage once. | `rc1.test.mjs`: `external output`; `activity-and-bridge.test.mjs`: simulated provider transports |
| 2E | Reject invalid input without replay, reprepare once on policy drift, drain pending host work before closing the step, and confirm prompt delivery only on success. Preserve provisional child bindings and ordered history. Convert Codex thread totals to invocation counters. | `rc1.test.mjs`: `external admission`, `external history`; `dsh-integration.test.mjs`: `external attempt`; `activity-and-bridge.test.mjs`: simulated Codex usage |
| 2F | Recheck cancellation after admission, cut off ACKs before cleanup, preserve valid original claims and honor new wakes during rollback. Reject parent IDs as fork results and keep distinct child IDs on ordinary failure. Filter early Codex usage by turn before computing totals. | `rc1.test.mjs`: `2F`, mixed attachments; `activity-and-bridge.test.mjs`: early old and current turn samples |

Limits: this does not add pause/resume within a running CLI, rewrite settled
history, infer missing token counts or guarantee exactly-once remote execution.
Image markers preserve references, not the original image bytes in summaries.
Session batching is not a claim about torn writes. Browser, actual CLI versions
and live Goal/Subagent/Workflow behavior remain separate Phase 3 checks.

## Compatibility matrix

Paths in the evidence column are relative to `tests/` or the indicated package's
`src/`. Official references below are relative to `@deepseek-ai/dsh/docs/`.

| Boundary | Observed behavior and evidence | Acceptance condition |
| --- | --- | --- |
| Followup, steer, inject | **Test** `rc1.test.mjs:94,134,292,343`; **probe** A below | Followup waits for next turn; injected context does not wake or live-steer; preserve FIFO and edits. |
| Live input admission | **Gap, probe A** `live-steer.mjs:31`; `loop.mjs:629` | Rejected text never reaches the driver; replacement text is the only payload sent. No duplicate hook or delivery on decline. |
| ACK, cancel, late output | **Test** `rc1.test.mjs:48,180,245,325,429,502` | Settle one occurrence only; no late replay or loss of fresh input on abort. |
| Pre-step and stopping | **Test** `dsh-integration.test.mjs:449,2343`; `rc1.test.mjs:134` | Apply host decisions at admission; drain new work before stopping, skip failed turns. No synthetic hooks per CLI inference. |
| Host tools and policy | **Probe B**, **test** `dsh-integration.test.mjs:1112`, `bundle-boot.test.mjs:591` | Run once through the scoped registry. Denial never executes the body. Distinguish direct and PTC roots. |
| Tool follow-up context | **Gap, probe B** `dsh-external-host-bridge/src/index.mjs:819` | Preserve batch `additionalContexts` in order, once, including partial results where applicable. Do not reconstruct suppressed PTC child contexts. |
| Tool termination | **Gap, probe B** same bridge | Honor authoritative successful `concluded` without reporting user cancellation or dropping pending context. Define driver stop capability before implementation. |
| Permissions and approval | **Test** `dsh-integration.test.mjs:258,1759,1878`; **open** mid-run changes | Separate host approval from CLI-native permissions. Check changes, denial, timeout and cancel against each live driver. |
| Plan mode | **Test** simulated service `dsh-integration.test.mjs:1112`; **source** drivers read `input.planMode` | Verify real plan review, approval, rejection and resume; a forwarded flag alone is insufficient. |
| Prompt, skills and preset | **Test** `dsh-integration.test.mjs:1112,2372`; **source** `host-context.mjs:144`, `external-driver.mjs:243` | Preserve eligible contributions; exclude duplicate native tool docs. Check custom runtime-context messages separately because the input converter skips them. |
| Files and images | **Test** `dsh-integration.test.mjs:1878`; **source** `external-driver.mjs:205` | Resolve admitted attachments; check missing files, image-only steer and unsupported models in clients. |
| Reasoning, tools, usage | **Source** `external-driver.mjs:826,925,966`; **test** `dsh-integration.test.mjs:620` | Compare live frames to replay, pair calls/results once and report only measured usage. UI rendering remains open. |
| Resume, fork, handoff | **Test** `dsh-integration.test.mjs:258,533,1559`; `rc1.test.mjs:113,153,245`; **probes F–H** | No parent-thread mutation, duplicate claims or lost history. Real CLI migration remains open. |
| Composer, queue and slots | **Source** `dsh-api-session-controller/lib/index.js:848`, `subsystems/slots.zh.md:241,254` | Browser check queue edits, commands, model picker, attachment, permission, plan and tool cards. Preserve controller intake; slot registration is not proof of function. |

## A. Admission probe

Use `rc1.test.mjs`'s harness. Hold A open; register a pre-step listener rejecting
B. Submit B while the driver is active, then complete A after the offer settles.
Compare the hook, driver input, `user/message` and final reason.

| B delivery | Driver offered B | Pre-step saw B | B persisted as user input | End |
| --- | --- | --- | --- | --- |
| Steer accepted | Yes | No | Yes | completed |
| Steer declined | Yes, before the hook | Yes | No | blocked |
| Steer unsupported | No | Yes | No | blocked |
| Inject | No | Yes | No | blocked |

`agent-lifecycle.zh.md:90` and `subsystems/core.zh.md:1022,1100` specify the
claimed-step waterfall and terminal checkpoint. A live ACK inside an open step
is not itself a new host step. Do not fire a second synthetic step after delivery.
First test a conservative queued fallback against live admission requirements.

## B. Host tool probe

Use `bootTestHarness`, `createMockDriver` and `queryMcpStdio` from
`dsh-integration.test.mjs`. Call a direct native-registry `probe_ping` tool once
through `dsh_host`. Observe `tools/result`, MCP reply, driver signal, subsequent
pre-step batches and committed assistant text. Set context via `tools/post-execute`
and termination via `execution.concludeTurn()` in `tools/execute`.

| Policy | Tool observation | Driver and session observation |
| --- | --- | --- |
| Add context | One additional message | Only `pong`; no follow-up batch |
| Conclude | `concludesTurn: true` | Only `pong`; driver still published `after-tool` |
| Both | Both fields present | No follow-up batch; `after-tool` committed |
| Deny | Tool body not called | MCP returned `isError: true` with denial reason |

See `subsystems/tools.zh.md:450,654`, `tool-execution-pipeline.zh.md:66` and
`subsystems/core.zh.md:1102`. Do not infer PTC child behavior from direct tools.

## C. Input and contributor boundaries

Inventory: `docs/build-a-driver.md:151,201,256`, `registry.mjs:217,1340`,
`external-driver.mjs:80,205,485,1029`. Use `rc1.test.mjs:20` with a scripted
driver, and the integrated harness in `dsh-integration.test.mjs` for host
context and model switches. Compare driver arguments, not just Session events.

| Input | Evidence | Boundary |
| --- | --- | --- |
| `prompt` | **Probe** waterfall replacement delivered and logged only `replacement`; empty message list completed without dispatch. Whitespace-only text instead dispatched an empty string. | Per-block trim and double-newline joining lose indentation, exact separators, message source and boundaries. A claimed message is not the same as a nonempty payload. |
| `attachments` | **Probe** text, image, file, text became `before`, `[File: file at /tmp/file]`, `after` in text plus one separate image. Image-only start and accepted steer both got empty text plus the same image descriptor, even on a text-only declaration. | Only images get descriptors. Relative positions are lost. Resolver exception without `savedPath` yielded empty prompt and no images, yet a completed turn. Distinguish unresolved references from a CLI failing to read a resolved path. |
| `systemPromptAppend`, prefix | **Probe** register `systemPrompt.section` and `systemPrompt.context` with different markers, the latter `required: true`. Real bridge forwarded the section but not the context. A standalone `runtime-context` user message was logged but sent as empty text. | `loop.mjs:740` skips native projection; `host-context.mjs:144` reads `assembly.sections`, not `contexts`. Independent host facts may overlap, but do not recover arbitrary scoped contributions. Handoff and history also skip these messages. |
| `cwd`, `model`, `reasoningEffort` | **Source** working directory service → sandbox root → header → process. Default model and blank effort become undefined. **Probe** selecting `m2` kept the same thread. | Selection is captured before the waterfall. Model catalog metadata is not a second dispatch validator. Verify actual CLI selection separately. |
| `mcpServers`, `env` | **Source** contributor names/keys overwrite on collision; prompt arrays preserve order. System text falls back to prompt prefix for drivers without native append. **Test** `dsh-integration.test.mjs:673,1112,2372`. | Bridge eligibility depends on scope, preset, settings, root and capabilities. Contributor inputs are per invocation, not durable Session fields. |
| Preparation failure | **Probe** third contributor threw: trace `1,2,3,-2,-1`, no driver, `error`, no `user/message`, empty Inbox. | `loop.mjs:866` suppresses claim return for non-cancel external dispatch exceptions, not just permission errors. Distinguish transient preparation failure from intentional policy rejection. Do not blindly retry either. |

Official reference: `subsystems/system-prompt.zh.md:162,171,205` and
`dsh-system-prompt/lib/index.js:564,682`. Dynamic contexts are distinct from
sections; suppression of optional contexts does not remove required ones.

## D. Control and lifetime

- **Probe:** toggle `planMode` while A runs. A started false. Accepted B used
  only `steer(text, attachments)`; declined B started a new invocation with
  true on the same thread. Changing sandbox mode to read-only during A did
  not renegotiate A; the next invocation rejected the unsupported permission.
  `permission` and `planMode` are snapshots, not guarantees about subsequent
  host tool checks. `auto` and unsupported tiers are rejected before start.
- **Probe:** `sink.request` with a scripted `allowed-once` resolved true;
  cancelling first called `abort` once, returned false on late grant and ended
  `aborted`. The late grant was labelled user rejection. Closed requests deny.
  **Source:** unknown kinds return unsupported, absent service allows only
  full, only `allowed-once` grants via the service; `updatedInput` echoes
  supplied raw input on grant. See `subsystems/approval.zh.md:28,128`.
- **Probe:** synchronous throw and rejected `done` ended `error`; empty resolve
  ended `completed` with no assistant settlement. Partial text on rejection
  remained a normal stream stop despite the turn error; pending tools got
  error results. Cancellation is different (`interrupted` partial message).
- **Gap, defensive probe:** hold a live ACK unresolved, resolve `done`, wait
  one event-loop tick, then emit text and request approval. Text was committed
  and a scripted grant returned true. After idle, text was ignored and approval
  denied. `turnClosed` is set after waiting for ACK, not at driver settlement.
  Late emission violates v1; draining an ACK should not keep other channels open.
- **Source/test:** normal ACK wait is bounded at ten seconds; failure/cancel
  cuts it short. `signal` is authoritative; optional `abort()` does not replace
  settling `done`. No general timeout for a non-cooperative driver, no pause
  handle and no exactly-once guarantee across lost remote ACKs. Runtime kit
  rejects premature process close, bad JSON and pending RPCs on cleanup;
  messages are serialized separately from RPC responses (`runtime-kit.mjs:134`).

## E. Stream and durable output

Use `ctx.on('agent/assistant-stream', ...)` alongside `snapshotEvents()`;
official settlement rules: `agent-lifecycle.zh.md:86`. These are observations
of external execution, not requests for DSH to run the CLI's tools again.

| Event sequence (probe unless noted) | Result |
| --- | --- |
| `reasoning_delta(why)`, `notice(wait)`, `text_delta(result)` | Reasoning `whywait`, text `result`. Notice has no independent durable identity. Unknown event types are ignored by source. |
| Same `itemId`, draft then `replace:true` final | Non-prefix replacement stored `draft\nfinal`. Prefix growth appends the suffix. Replacement is a Codex extension, not mandatory v1. |
| `activity` failed, declined or interrupted without `isError` | Each became `isError:false`, `Completed`. Explicit true records an error. `running` alone also became success on normal completion. Neither is evidence of successful execution. |
| Repeat completed ID after the step closes | Two call/result pairs. Deduplication is step-local. Terminal-only activities synthesize a start; later argument updates do not revise an existing start. |
| Start A, B; finish B, A | Two calls and two results before one step end. Rejecting with both open recovered two error results. |
| Start A, emit `middle`, complete A, emit `end` | Text attempt started in live step 1 but persisted as `middleend` in step 2. Also reproduced with no `end`. Closing the last tool advances the step under the open stream (`external-driver.mjs:813,878`). |
| Plan progress | Codex `turn/plan/updated` marker normalized as `reported` but not recorded; Antigravity uses the same unsupported status by source. Not equivalent to the Plan Mode switch. |

**Usage probe:** mount official `dsh-token-meter` after Session projections,
send one `usage` sample (input/output/cache read/write = `12/7/4/3`) and read
`sessionProjections.stateOf(session, 'tokenUsage').totals` after idle.

| Timing | Official totals in the same order |
| --- | --- |
| Before two overlapping tool calls in one step | `12/7/0/0` |
| Before one tool, then text in the next step | `24/14/0/0` |
| After the final tool with no more assistant output | `0/0/0/0` |

`external-driver.mjs:738,966` reuses the last sample, strips cache buckets and
only emits usage on stream commit. `contextWindow` separately updates request
context. Official `dsh-token-meter/lib/index.js:399` replaces within a step,
adds across steps. This proves a projection error, not a browser or billing
claim. Define sample scope before translating provider counters.

## F. Binding, history and handoff

- **Probe:** `turn_bound(T1)` then `session_bound(S1)` persisted both. A
  subsequent S2 without a turn temporarily inherited T1; T2 corrected it on
  final commit. A turn ID alone did not create a binding. A later invocation
  without a turn ID did not retain the previous turn ID. `externalSessionId`
  alias is accepted by source. Multiple records are checkpoints, not multiple
  remote executions.
- **Probe:** JSONL close/reopen reused S after a partial failed turn. Binding
  and then throwing before output advanced the watermark even without proof
  of remote acceptance. Throwing without binding or output left it unchanged.
  Binding records are best effort; `session_bound` is not a delivery ACK.
- **Probe:** external A → native → A resumed with only native changes. A →
  external B → A started fresh on return with bounded history. Only the latest
  binding is selected, not a per-engine map. Import writes a source record and
  optional resume checkpoint (`dsh-external-session-import/index.mjs:397`);
  see `bundle-boot.test.mjs` for import publication and recovery, not remote
  thread equivalence.
- **Gap:** pure external surface `[7,8,10]` derived two messages because the
  protected empty system head was omitted. `dsh_session_history(fromSeq:7)`
  found nothing and reported `0..1`. In another probe watermark 10, surface
  `[6,7,9,17]`, B threw before binding/output; C resumed with just C, omitting
  unsynced B at 17. Both readers substitute array indices for event sequences
  when lengths differ (`handoff-budget.mjs:198,393`, `session-history-tool.mjs:74`).
  The native system update realigned the simple control case. Do not infer
  remote acceptance or automatically replay a failed action from history.
- **Gap:** RC.4 `dsh-llm/lib/index.js:337` stores `toolCallId` and
  `source.callId`; both readers look for `message.callId`. A failed test tool
  became `[testtool (ok)]` and a separate `[tool (error)]` in handoff. History
  showed `ToolResult (tool, error)` without the actual ID. Raw result was correct.
- **Source:** history and budgeted digest group by content, not `turn/start`;
  tool then accepted steer can appear as two logical turns in one host turn.
  Text extraction skips image-only history, reasoning and dynamic context;
  omitted history hints depend on the host MCP server. Do not equate logical
  turn numbers, durable sequences and external turn IDs.

## G. Prefix recovery, not a physical crash test

Run `rc1.test.mjs:20` with JSONL, then substitute `dsh-session-persistence-sqlite`
for the persistence plugin. A binds S, reports T separately, starts and finishes
one tool and emits `answer`. For each of 18 nonempty log prefixes, seed a new
Session, align `dshSessionId` to avoid simulating a fork, flush, close, resume
and send B. Both backends gave the same observations. Indices below are
zero-based for this fixture only. Explicit selection control repeated on JSONL.

| Last event index | Observation |
| --- | --- |
| 0–2, through claim | No persisted model yet; dispatch failed without selection. Selecting the probe before B recovered A once, then B. |
| 3–6, step start through system head | A neither queued nor in history. At 3 selection was also absent. This window follows the official claim projection clearing on `step/start` (`upstream/dsh-agent-loop/index.js:109`); not solely an external regression. |
| 7, user | Fresh dispatch with A in handoff. |
| 8, initial binding | Resumed S with B only. Separate T was not durable until a later checkpoint. |
| 9–10, assistant tool block or call | One recovered error result. |
| 11–15, tool result through final step end | Kept one successful result; resumed S without replaying answer text. See F for sequence ambiguity. |
| 16–17, final binding and turn end | Resumed S. Open turn became interrupted at 16; completed turn stayed completed at 17. |

This tests replay of valid prefixes, not torn writes, process death between
atomic appends, SQLite import migration or the actual state of a remote CLI.
Live ACK splice + user append is a separate batched path (`loop.mjs:241`).

## H. Fork fallback is an execution boundary

Enable `fork` and `forkAtTurn` in the probe. Bind parent S/T, seed a different
child ID, send B and reject the native fork attempt. Inspect both input objects,
not merely whether the second request succeeds. Source: `external-driver.mjs:299,514,1020`.
Inherited bindings cannot be resumed directly; exact-turn fork uses the external
turn, while tip-only requires a loaded parent without later divergence.

| First attempt | Fresh fallback observed |
| --- | --- |
| Reject before output | Yes. B appeared both as `User: B` in history and as current request. The fallback rebuilt history after appending B. |
| Text, notice or still-running tool | No, ended error. |
| Completed tool, then reject | Yes. History contained the completed activity and B was dispatched again. The active map had already been cleared. This proves retry risk, not a duplicate real-world side effect. |
| Approval granted, then reject | Yes. Approval is not proof of execution, but neither is this proof the attempt never started. |
| Accepted live X, then reject | Yes. X appeared as history; B appeared twice in the new prompt. |
| Usage only, then reject | Yes. The new answer inherited the failed attempt's 99 input tokens. |
| Old sink emits `STALE` during fallback | New answer persisted as `STALEOK`. Defensive case: driver callback after settlement violates v1. |

The two attempts share a sink, contribution scope and mutable output state.
An empty active-tool map is not a no-side-effects checkpoint. Require positive
evidence of a pre-execution failure for automatic fallback, isolate attempts,
and build handoff from the pre-admission boundary.

## I. Provider and plugin limits

For current driver behavior and evidence limits see the Phase 5D mapping audit above.

**Source, not E2E:** `dsh-goal-round-driver/lib/index.js:223,249,295` observes
status, Inbox and pre-step; accepted live input is not a fresh pre-step.
`dsh-subagent/lib/index.js:368,1110` registers delegation via dynamic context
and stages structured output via `concludeTurn` plus result guards. Workflow
schema runs consume the child's structured value (`dsh-workflow-ptc`). A text
answer alone does not prove structured completion. Bridge PTC wraps `run_code`;
the authoritative outer result matters, not every nested event. Check actual
Goal rounds, scoped child guidance, structured result capture, failed outer
calls and pending input together before claiming parity. No child was launched.

## Validation gates

1. First protect admission, required context, terminal host tool semantics and
   retry isolation (A–D, H). Never rerun an observed activity to repair history.
2. Then test durable identity, sequence alignment, failed preparation, binding
   checkpoints and replay across stores (F–G). Avoid modifying native claim
   semantics as a side effect of fixing external recovery.
3. Pin stream ownership, status, plan progress, replacement and usage (E), then
   run live client, browser and scoped-plugin checks (I). Keep driver-specific
   translations outside the shared native branch.

Keep `npm run test:native-diff` at 64/64 alongside `npm test` and `npm run test:dsh`.
Turn the probes into regression tests before changing admission or tool delivery.
For real clients, test Codex with live steer and Claude Code / Antigravity with
queued fallback (`drivers/codex.mjs:214`, `claude.mjs:219`, `antigravity.mjs:216`).
All three declare MCP, image and fork capabilities; verify each independently.
