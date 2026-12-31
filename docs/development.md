# Developing External Agents

[Overview](../README.md) · [Driver contract](build-a-driver.md) · [Session importers](#add-a-session-importer) · [Compact spec (中文)](superpowers/specs/2026-12-31-external-agent-compact-design.md)

## Packages

| Package | Role |
| --- | --- |
| [`dsh-external-agents`](../packages/dsh-external-agents) | Entry bundle composing the toggleable plugin rows |
| [`dsh-hybrid-agent-loop`](../packages/dsh-hybrid-agent-loop) | Core hybrid loop, `ctx.externalAgents` registry, Session V4 synthesis & context handoff |
| [`dsh-external-agent-providers`](../packages/dsh-external-agent-providers) | Composer engine switcher UI + standalone `./codex`, `./claude`, `./antigravity` drivers & `./runtime-kit` |
| [`dsh-external-session-import`](../packages/dsh-external-session-import) | Shared import workflow and sidebar UI for registered providers |
| [`dsh-external-host-bridge`](../packages/dsh-external-host-bridge) | Dynamic `dsh_host` MCP bridge, `<dsh-host-environment>` context & preset status hint UI |

## Local Development & Testing

To try the current checkout, create a separate DSH profile, stop it, and run the following from the repository root. Replace the example path with that profile’s directory, then restart the profile to load all five packages.

```bash
node scripts/link-profile.mjs "$HOME/.dsh/profiles/external-agents-test" --enable
```

### Run the tests

Use Node 24 or later and point `DSH_MODULES_DIR` at the isolated target runtime
(verified on 0.3.0-rc.5; see the [release record](dsh-compatibility.md)). For the complete gate, also set `YI_DRIVER_DIR` to an
independent Yi driver checkout or unpacked release.

```bash
npm run verify:upgrade
```

### Bridge policy (M2)

The RC.5 bridge resolves built-ins, plugin class switches, legacy flat driver
settings, `bridgeByPreset[presetId]`, then explicit session fields. It uses the
provider pinned for the turn. Edits do not mutate an already opened MCP catalog.
Global bridge disablement, Minimal, Plan restrictions, driver capabilities and
workspace-tool exclusions still apply. An explicit `mcp` or `skills` value can
override its plugin class default, not the global bridge switch.

`ctx.externalAgents.updateDriverConfig(driverId, { bridgeByPreset: { standard:
{ tools: false, historyRecall: true } } })` edits only the supplied keys. Set a
key or a whole preset to `null` to inherit again. `tools: false` also blocks
new ordinary tools; skill, MCP and history controls are independent. Disabled
lists replace inherited lists. Older session records predating class switches
add exclusions instead, so they cannot silently opt into new default-off tools.

`GET /api/dsh-external-agents/host-bridge/catalog?presetId=standard` reads
scoped registrations under a temporary preset lease. PTC execution still uses
the selected ToolStep. The catalog reports visible MCP tool namespaces, not raw
server configuration. Native skill and MCP delivery are outside M2.

`POST /api/dsh-external-agents/host-bridge/session` takes `sessionId` and any
of `enabled`, `hostContext`, `historyRecall`, `tools`, `disabledTools`,
`disabledSkills`, `disabledMcpServers`, `classOverrides` (`mcp`, `skills`), or
`reset: true`. The response uses `toolsEnabled` for the switch and `tools` for
the catalog. Only the actual history descriptor enables handoff recall hints.

### Native delivery (M3)

Codex uses `skills/extraRoots/set`, Claude Code a temporary `CLAUDE_CONFIG_DIR`,
and Antigravity a temporary `--gemini-dir`. Only enabled, model-invocable DSH
skills are contributed. Existing CLI skills remain independent. Drivers without
native skills retain the `skill` tool when eligible. `activateSkillGatedTools`
defaults to true: before capturing ordinary tools, use the selected direct
`skill` binding once per successful skill per Agent. Skip implicit activation
in Plan, with ordinary tools or MCP disabled, or under a program-only root.

Managed stdio and streamable HTTP servers are delivered directly, not duplicated
in `dsh_host`. Disabled, OAuth and credential-template entries are omitted.
Antigravity requires negotiated HTTP support. Plan omits managed servers;
Minimal skips all bridge contributions. Unmanaged MCP tool namespaces retain
the host path. Verify delivery at the driver boundary, not by model tool usage.

### Execution lifecycle fault probes (5C.1–5C.6)

With `DSH_MODULES_DIR` set as above, run these separately from the upgrade gate:

```sh
DSH_HOME=$(mktemp -d) npm run probe:lifecycle
DSH_HOME=$(mktemp -d) DSH_TEST_SQLITE=1 npm run probe:lifecycle
```

The five driver and host probes check cancellation with a real clock (16.5 s observation limit per case). Regular JSONL and SQLite tests use a controlled clock for deadline boundaries, late disposal and approval denial. Process probes also run as strict tests in `npm test`. No model credentials or live CLI sessions are needed.

| Owner and boundary | Baseline observation | Required follow-up |
| --- | --- | --- |
| Runtime: async `startTurn` and handle `done` | Previously blocked until manual release; now share one 15 s grace after abort. | Preserve first-reaction ordering for `done` and Steer ACKs. A same-stack ACK may win, but a later ACK during grace cannot consume a retained Inbox entry. |
| Runtime: `attempt.close` | Host abort revokes bridge access and denies outstanding approvals immediately. Tracked operations drain within the remaining host grace. | A drain timeout before confirmation cannot turn into success. A cancelled approval does not grant late access. |
| Registry: contributor acquisition and LIFO release | `prepare` waits normally until cancellation. Late acquisition only runs its disposer. Cleanup callbacks start in reverse order even if one stalls past the deadline. | Slow cleanup after confirmation must not roll back delivered history. Completion order is not guaranteed after timeout. |
| Runtime Kit: transport EOF | EOF stops writes and rejects requests still awaiting responses. A received ordered response stops its control timer but stays pending until delivery. | Lifecycle termination rejects undelivered responses even if an earlier callback is blocked. After draining, allow up to 100 ms for exit diagnostics. Exit code zero is not success. |
| Runtime Kit: `close` vs ordered callbacks | Closing used to discard a queued terminal behind an async callback. Already received messages now drain in order. | Exit or EOF starts one 15 s drain limit, not a normal execution timer. Cancellation and explicit `stop()` interrupt the drain. A late success cannot override failure. |
| Runtime Kit: process ownership (POSIX) | A descendant holding stdout used to delay close after leader exit. The runner now signals its own detached process group at leader exit. | Tests check both pipe closure and descendant PID disappearance with and without cancellation. This excludes processes that leave the group and does not establish Windows behavior. |

The host grace starts when the attempt's host signal aborts (including driver completion or preparation failure). Preparation rollback, tracked work and cleanup share **one 15 s window**, not a fresh timer per callback. On user cancellation this overlaps the driver grace. It does not cap normal execution or interrupt synchronous code. The plugin closes its own bridge, not DSH's global tools, approvals or sessions.

On abort the plugin guards outstanding tracked tool operations; it also guards overdue contributor work through late disposal. While guarded, new Hybrid Loop steps (including native routes) for the same session ID or matching resolved working directory fail before dispatch. Unstarted input stays in the Inbox. Settlement removes the guard but does not wake the queue; check pending input before sending again. A never-settling operation can keep the guard in place indefinitely. This is an in-memory admission check within one registry, not a filesystem lock: it cannot stop already running work, detect path aliases or overlapping directories, coordinate other DSH processes, or survive restart. Review any side effects separately.

#### Control RPC deadlines and diagnostics

Each listed request gets its own **30 s** response budget. While handling a CLI-to-host RPC (including an approval), the runner pauses the clock and then resumes the remaining budget. Notifications do not renew it. Cancellation remains immediate at the runner; the separate 15 s cleanup and drain limits are unchanged.

| Phase | Codex | Antigravity |
| --- | --- | --- |
| `initialize` | `initialize` | `initialize` |
| `session` | `thread/start`, `thread/resume`, `thread/fork` | `session/new`, `session/load`, `session/fork` |
| `configuration` | — | `session/set_mode`, `session/set_model` |
| `admission` | `turn/start` response only | — |

There is no first-output, idle or overall turn deadline. Codex execution after admission, `turn/steer`, ACP `session/prompt` and Claude's stream-json user message are not control requests. Independent drivers do not inherit this policy automatically.

`EXTERNAL_CONTROL_TIMEOUT` carries `driver`, `phase`, `method` and `timeoutMs`, not RPC parameters. The runner stops the owned process and fails the turn. A lost response does not prove that the CLI did nothing: inspect the session and any side effects before resending. A timeout never selects a fresh thread or retries a prompt. Codex only treats a fork RPC rejection as unsupported for method-not-found (`-32601`).

Other runner diagnostics distinguish rejected RPCs (`EXTERNAL_RPC_ERROR`, original `rpcCode`), synchronous write failure (`EXTERNAL_WRITE_FAILED`), malformed JSON (`EXTERNAL_INVALID_JSON`, no raw line), outstanding requests at EOF (`EXTERNAL_TRANSPORT_CLOSED`), missing terminal (`EXTERNAL_MISSING_TERMINAL`, exit code/signal when known) and drain expiry (`EXTERNAL_DRAIN_TIMEOUT`). Native process errors retain their OS codes. CLI-provided stderr and RPC error messages may still contain sensitive content.

The `control deadline:` tests in `tests/activity-and-bridge.test.mjs` use local subprocesses and a controlled clock, not live model latency.

The `review:` tests also exercise the interval between response receipt and delivery. Codex captures the active startup attempt at line receipt. Replay before submission and events from a discarded attempt cannot enter a later turn via queued callbacks. During admission, buffer at most 4096 notifications or 4 Mi UTF-16 code units of serialized notifications; exceeding either limit fails the attempt. Approval requests are answered separately. A matching admission response releases buffered output in order, subject to thread and turn IDs. An untagged notification arriving after a retry cannot independently prove which attempt originated it.

For Codex resume and fork, reject approvals from known historical turns, including
IDs seen in replay before submission. Before the start response arrives, a
request needs a turn ID matching `turn/started` or the latest `inProgress` turn.
If no start notification identifies the turn, query `thread/turns/list` once per
attempt. Race that lookup against response **receipt**, not ordered delivery:
the approval itself may be ahead of delivery in the queue. An unsupported or
unanswered lookup cannot authorize an ambiguous request. The two-second lookup
budget does not limit human approval time or turn execution. A start response
without an ID does not erase the historical IDs.

#### Recovery acceptance (5C.6)

The `fault recovery:` cases in `tests/rc1.test.mjs` run under both JSONL and SQLite in `verify:upgrade`. To isolate them with `DSH_MODULES_DIR` set:

```sh
for store in 0 1; do
  DSH_HOME=$(mktemp -d) DSH_TEST_SQLITE=$store node --import ./tests/register-dsh-loader.mjs \
    --test --test-timeout=30000 --test-name-pattern='fault recovery:' tests/rc1.test.mjs || exit 1
done
```

The Codex driver talks to a controlled app-server subprocess. After a confirmed baseline turn, the next process exits after partial output, emits malformed JSON, or withholds the `turn/start` reply (controlled clock). The test disposes the DSH service context, opens the same store in a new context and checks the actual RPC inputs. A separate case restores the event prefix captured after dispatch and a completed tool but before terminal events. This models an interrupted host log, not a machine crash, live CLI compatibility or recovery of unflushed writes.

| Boundary | Expected recovery |
| --- | --- |
| Claimed before `step/start` | Restore the unstarted Inbox entry once. Removing it must survive reopening. |
| Dispatched, no confirmed result | Keep the previous confirmed sequence. Do not enqueue or resend the started request. Preserve the provisional thread and recorded work. |
| Explicit follow-up | Resume the original thread when available. Include the unconfirmed suffix as history, not as the current request. Advance the watermark only on successful completion. |
| Already confirmed, cleanup interrupted | Keep the confirmed binding. Do not replay the completed step. |

When diagnosing a failed turn, compare the last confirmed sequence, provisional thread/turn IDs, pending Inbox entries and actual CLI dispatches. Check external side effects before asking for another operation. Recovery does not roll back files, reconnect to a running CLI process, or guarantee exactly-once external effects. A host restart also loses in-memory cleanup guards. The separate real-clock lifecycle probes above complement the upgrade gate; their overlapping process tests should not be counted twice.

### Semantic continuity checks

Verify what DSH delivers, not just a successful CLI exit. Check ordered content and exclusions on the visible DSH surface, driver inputs, native requests and captured CLI protocol messages. Model answers and voluntary tool use are observations, not acceptance criteria. These checks cover continuation, switching and Fork, not Rewind.

| Scenario | Required evidence |
| --- | --- |
| Switch and reload | The second driver sees Alpha71/Python/LIME82. The native request sees the rename. On return the original thread receives the correction and dependency rule once, without re-injecting LIME82. |
| Fork | Branch after the native constraint, before the parent rename. Fork at the original CLI turn plus the intervening DSH delta. Child sees Beta39, not Future55; parent never sees Child44. |
| Missing thread | Fresh history includes the original intent, assistant facts and later corrections in order. The current input occurs once. The next turn resumes the replacement thread without replay. Unknown, mismatched or post-start errors never retry. |
| Failure or cancellation | Do not advance the confirmed sequence. Reload preserves prior work and unconfirmed input as history, not a new instruction. A call without a visible result has unknown status. |
| Long handoff | Keep a middle correction when the full message fits. Trimming must preserve Unicode surrogate pairs and complete retrieval ranges. At zero history budget (explicit `maxChars: 0` or exhausted context), retain omission metadata and a range marker, not historical text. Wrappers and notices are separate from the history budget. Only advertise `dsh_session_history` when exposed by the bridge. |

For omitted history, verify the MCP catalog and explicitly query the indicated range. For a capped response, repeat with the returned `offset` (UTF-16 units in the formatted body), keeping the sequence range and `includeToolResults` fixed. Reassemble pages and compare with the source, including oversized single events. Queries read the live surface, not a frozen snapshot. With retrieval disabled, verify the limitation is visible rather than claiming full delivery.

Opt-in real-model check (requires configured Codex and Claude Code CLIs and `DSH_MODULES_DIR`; sends synthetic prompts, uses quota and creates CLI threads):

```sh
DSH_HOME=$(mktemp -d) DSH_SEMANTIC_LIVE=1 node --import ./tests/register-dsh-loader.mjs --test --test-timeout=240000 --test-name-pattern='semantic continuity: switch' tests/dsh-integration.test.mjs
```

The external drivers run read-only in a temporary workspace with approvals denied. Native uses a deterministic adapter, not a live model. The test checks thread identity, fork boundary and delivered history, and logs answers for diagnostics only. It substitutes a nonexistent ID for the last resume without deleting an existing thread. It does not inspect hidden model context or establish live parity for Yi or Antigravity.

### Review an Agent Loop upgrade

Use the [compatibility checklist and unified upgrade gate](dsh-compatibility.md)
after reviewing the candidate. The commands below also work independently for diagnosis.

Point `DSH_MODULES_DIR` at the target DSH installation, including the official
`@deepseek-ai/dsh-agent-loop` package. Run `npm run test:native-diff` separately
from the external driver tests. Each scenario runs in two isolated Cordis contexts
with the same scripted native model. The installed official loop is the reference
(expected); the Hybrid loop is actual. Compare request contents, lifecycle and
Inbox events, turn outcomes, final status and both pending queues.

The comparison exits nonzero on any difference; there is no allowlist. The test
requires the official `dsh-token-meter` and `dsh-compaction-basic` packages too.

#### Native audit: DSH 0.3.0-rc.4

The official package matches `upstream/dsh-agent-loop/index.js` byte for byte.
All 64 probes match after the fix. Keep the native step inline: awaiting a
wrapper changes the order of `step/end` and `agent/turn-stopping` callbacks.
The first pre-step fixes the engine for the turn, even if a listener changes
the pending selection. A driver owns a provider route
only while it holds the corresponding LLM adapter registration.

Against the pre-fix Hybrid source at `309c9ec`, 51 of 64 probes matched. The table
lists all 13 historical mismatches. A microtask here means `queueMicrotask` from the synchronous
`session/event` listener for the first `step/end`, not a timer or a UI click.

| Trigger | Official | Hybrid |
| --- | --- | --- |
| Microtask: steer B | Two stopping checkpoints | One |
| Microtask: inject B | Two stopping checkpoints | One |
| Microtask: cancel | Stopping checkpoint before abort | No stopping checkpoint |
| Microtask: followup B | Stopping before enqueue | Enqueue before stopping |
| Microtask: select model with queued B | Stopping before selection | Selection before stopping |
| Microtask: steer B; first stopping listener injects context | Context and B together, 2 requests total | B then context, 3 requests |
| Microtask: cancel after request failure | Error, `agent/error` emitted | Aborted, no `agent/error` |
| Microtask: steer B after tool | B in request 3 | B in request 2 |
| Microtask: switch model after tool | Request 2 uses original model | Request 2 uses new model |
| Synchronous `turn/end` cancel retaining B | A and B run | B left queued |
| Same cancellation after retry | 3 attempts including B | 2 attempts, B left queued |
| Unavailable hidden driver matches native provider ID | Native model called | External driver invoked instead |
| Disabled driver matches native provider ID | Native model called | Error, neither engine called |

The first nine differences disappeared when only the native step body was
inlined as upstream in a diagnostic process. The next two came from checking
`signal.aborted` after publishing `turn/end` for both routes. The last two
required an ID collision with a registered driver that had no active LLM route.

Controls: official against itself matched 64/64. With the inline step, upstream
post-turn condition and forced native routing in memory, 64/64 also matched.
This is a diagnostic control, not a fix or a test of external dispatch.
Both unmodified loops leave a steer queued when posted in a microtask from
`turn/end` without other pending work. This is not a Hybrid-only regression.

Coverage includes native requests, hooks, tool policy and continuation, retry,
manual compaction, model changes, cancellation, queue edits, JSONL resume and
recovery from selected event prefixes. It does not establish parity for every
interleaving, SQLite, real providers, browser input, full preset boot, external
live steering history, or mixed-engine session migration.

Edit `packages/dsh-hybrid-agent-loop/src/loop.mjs` directly. Keep the upstream
baseline untouched until upgrading. Neither installation nor tests regenerate code.

1. Run `npm run review:loop` to inspect local changes against the recorded base.
2. Unpack a verified release of `@deepseek-ai/dsh-agent-loop`. Run
   `npm run review:loop -- /path/to/package` with its package directory.
3. In the printed temporary directory review `custom.diff`, `upstream.diff`,
   `license.diff` and `candidate.mjs`. A conflict returns nonzero and leaves
   three-way markers in the candidate. Resolve those manually. Compare the
   candidate with the new upstream using `git diff --no-index` (on clean merges
   this comparison is saved as `result.diff`).
4. Check turn selection, pre-step rejection, permission failure versus cancellation,
   stream framing, live input, registry startup and factory ownership even if Git
   reports no conflict. Review `compatibility.mjs` against changed Agent fields
   and `session-projection.mjs` against changed event schemas. One CLI call may
   log several tool steps; live input need not start another step.
   The native loop owns turn boundaries, the Inbox and session recovery.
   Check replay between the live claim splice and its user message. A live
   claim returns to its next-step position, an ordinary claim to the next-turn head.
5. Copy the reviewed candidate to `src/loop.mjs` in the hybrid package. Replace
   `upstream/dsh-agent-loop/index.js` with the pristine new `lib/index.js`,
   update the version and hash in its README and refresh `LICENSE.deepseek`.
   Review the diff again, run the unified gate against the target runtime and inspect
   `npm pack --dry-run` from the hybrid package before committing these together.

## Add a Session Importer

Register a history adapter alongside your driver. The adapter follows the calling Cordis plugin's lifetime. The dialog scans enabled sources progressively, caches summaries in temporary SQLite storage, and requests full conversations on import.

Registration requires `listProjects`, `listSessions`, and `readSession`. For streaming discovery, you can also implement `scan({ signal, emit })` and await `emit(project, sessionSummary)` for each session or `emit(project)` for an empty project. When present, `scan` replaces calls to the two listing methods during discovery.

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
    // Include id, title, cwd, externalSessionId, and optionally updatedAt (epoch ms or ISO).
    return { sessions: await listMySessions({ projectId, cursor, signal }), cursor: null };
  },
  async readSession({ sessionId, signal }) {
    // Return the full ordered text snapshot and its source metadata.
    const { title, cwd, externalSessionId, model, messages } = await readMySession(sessionId, signal);
    return { id: sessionId, title, cwd, externalSessionId, model, messages };
  },
});
```

Use a stable `sourceId` for each provider installation or account. Project IDs, session IDs, and pagination cursors are opaque strings. Deduplication checks both `id` and `externalSessionId` under the same `providerId`, regardless of `sourceId`. Keep both identifiers unique across all sources for that provider. A collision can make a different session appear already imported.

Import history is staged before Agent setup. Only the final source record commits an import, after preset setup and any required directory authorization. A binding marked `imported` cannot establish completion by itself. Retrying skips incomplete logs, and the import plugin rejects direct activation of those logs.

Use the original absolute working directory for both project `path` and session `cwd`, even when several directories share a destination. If `id` encodes a lookup key, return the native thread ID as `externalSessionId` in both summaries and snapshots for deduplication and resume. It defaults to `id` in the snapshot.

Return messages in conversation order. Use `{ role: 'user' | 'assistant', text }` for plain text or `blocks` to preserve reasoning, tool calls, and tool results. Resolve provider-specific history formats in the adapter. The [Yi adapter](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) uses the local app-server as its source.
