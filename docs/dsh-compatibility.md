# DSH upgrade gate

Start with the [three-way review](development.md#review-an-agent-loop-upgrade).
Never replace the pristine base just to pass the check. Compare both the changes
to the official package and the final customization diff, even on a clean merge.
The recorded RC.2 loop and license still match RC.5 byte-for-byte. Keep the
original baseline until the upstream implementation actually changes.

```sh
DSH_MODULES_DIR=/absolute/path/to/target/node_modules \
YI_DRIVER_DIR=/absolute/path/to/unpacked/dsh-external-agent-yi \
npm run verify:upgrade
```

Use a trusted, independent Yi checkout or unpacked release (tested with 0.2.0).
The gate does not download plugins. It checks the target Loop and license against
the reviewed baseline, resolves core peers, then runs the official-vs-Hybrid
native differential suite **first**. A failure, missing suite, skipped or todo
case is not a pass. Next come provider tests, JSONL integration with the real Yi
plugin and a scripted app-server, the RC Inbox suite on SQLite, and packed boot.
Missing Yi leaves the run incomplete with a nonzero exit. Each suite uses a
separate temporary DSH home. `npm run test:sqlite` runs just the SQLite suite.
The native suite checks scenario names against `tests/native-baseline.txt`;
review additions or renames together with the tests. The gate checks that the
entire inventory actually ran, not just a filtered subset.

## Published candidate — 2026-12-27

`dsh-external-agents@0.3.0-rc.1` (`next`, `428df02`) targets DSH 0.3.x.
The release gate ran against DSH and Agent Loop `0.3.0-rc.5`, Node `26.13.1`
and independent Yi driver `0.2.0`. All 462 checks passed: 64 native differential,
96 runtime/provider/bridge, 175 DSH/JSONL/Yi, 125 SQLite and 2 packed checks.
The three-way preview reproduced the maintained loop; both Runtime Kit copies matched.

For post-release verification, install the published bundle in a clean directory
with `npm install --ignore-scripts --legacy-peer-deps dsh-external-agents@0.3.0-rc.1`.
Check all five package versions and SHA-512 integrities against the release archives.
Use that lockfile with `npm ci` in fresh test profiles instead of linking the checkout.
Both base app boot and Web PTC/host bridge/session import passed without the
workspace loader. These two smoke checks are separate from the release gate.

The [external execution record](external-compatibility.md) distinguishes historical
CLI evidence from these scripted checks. Do not infer live model behavior, Yi cache
accounting or DSH 0.4.x support. The stable 0.2.x channel uses separate profiles;
cross-line configuration migration is not a release requirement.

## Phase 5 closeout (2026-12-25)

`npm run verify:upgrade` passed on the working tree based on `60d7aca`, with
DSH and Agent Loop 0.3.0-rc.4, Node 26.3.0 and independent Yi plugin 0.2.0.
The official loop and license matched the reviewed base byte-for-byte. The
three-way merge candidate matched the maintained loop. Both Runtime Kit copies
were identical.

| Suite | Passed |
| --- | ---: |
| Native differential | 64 |
| Runtime, providers and bridge | 68 |
| DSH integration, JSONL and independent Yi | 163 |
| SQLite | 121 |
| Packed standalone text driver and app boot | 2 |
| **Total** | **418** |

No failures, skips, cancellations or pending tests. The 75 targeted checks
from 5F.2 are not additional cases. The [live integration record](external-compatibility.md#phase-5f--integration-acceptance-2026-12-25)
is separate from this gate. No blocking defect was found in the host suite or
bundled drivers. The independent Yi plugin's cache-field mapping remains open
in that package; its successful execution tests do not certify cache accounting.

## Upstream dependency inventory

Check the named symbols in the target packages under `@deepseek-ai`. These are
manual review obligations, not guarantees provided by a clean textual merge.
Paths without a package prefix refer to `dsh-hybrid-agent-loop/src`.

| Upstream surface | Local review point | Regression suite |
| --- | --- | --- |
| `dsh-agent` Agents.setFactory, profile startedBundles | `loop.mjs` startup, bundle `cordis.patch.yml` | bundle-boot, packed |
| `dsh-agent-loop` phase, wake, cancel, turn and step ordering | `loop.mjs` inline native path; `compatibility.mjs` failure latch | native-diff, rc1 |
| Inbox claim, splice, recovery and synchronous insert events | `loop.mjs` projection, `compatibility.mjs` live delivery | native-diff, rc1 JSONL + SQLite |
| `dsh-agent` AgentModel.current, modelSelectionProjectionDefinition pending/lastUsed | `compatibility.mjs` selectTurnRoute, Host Bridge `host-context.mjs` | native-diff, turn route |
| `agent/pre-step` waterfall, `agent/turn-stopping` serial, Cordis dispatch | `loop.mjs`, `compatibility.mjs` live.admit and takeLiveAdmission | turn route, live admission, rc1 |
| AssistantStreamAttempt constructor, attempt counter, revision, requestHeaderLogged and requestSurfaceGeneration | `compatibility.mjs` executionHost and executeSelectedTurn; `loop.mjs` supplies class | rc1, native-diff |
| `dsh-session-store` surface nodes, deriveEventMessage, request/header and plugin records | `history.mjs`, `binding-store.mjs`, `session-projection.mjs` | rc1, bundle-boot |
| `dsh-session` ToolCallRecovery, V4 assistant/attempt and `dsh-token-meter` replacement rules | `session-projection.mjs` step/event projection | rc1 usage and interrupted tools |
| `dsh-tools` ToolStep and batch pipeline; `dsh-system-prompt` assembly | Host Bridge `index.mjs`, `host-context.mjs` | dsh-integration, bundle-boot |
| `dsh-user-approval`, plan and permission services | `external-driver.mjs` policy and approval adapter | dsh-integration, rc1 |
| `dsh-llm` registerAdapter ownership and disposal | `registry.mjs` | native-diff, Yi unload/reload |
| SessionData, createFromData, fork and replay | `loop.mjs`, Session Import `index.mjs` | bundle-boot, rc1 |
| Composer slots and `modelSelection.lastUsed` projection | Provider `client.js` | activity-and-bridge, real browser smoke test |

## Ownership rules

`loop.mjs` enters through `compatibility.mjs`. `external-driver.mjs` adapts host
policy, input, history, approval and contributor services. `session-projection.mjs`
owns Step numbering within the invocation, stream blocks, V4 events and recovery
of already published calls. It reports the active Step to the official Loop.

`runtime.mjs`, `binding.mjs` and `live-steer.mjs` run without a DSH installation.
They accept operations, not Agent or Session objects. Invocation state owns
activity IDs and the final usage sample. Each attempt gets a new binding
candidate and delivery scope. Safe fallback discards the candidate, not the
admitted user batch. `binding.mjs` decides whether history is inherited; the
host stamps a confirmed checkpoint only after the final Step has been written.
The standalone invocation tests exercise this boundary without a DSH installation.
The test loader resolves workspace package exports; packed boot runs without it.

- The compatibility layer owns one route per Turn, created at the first pre-step.
  Native-to-native selection stays dynamic. The engine is not a second persisted
  model choice. The official projection retains a nonmatching pending choice.
- The Inbox owns messages and recovery. Live delivery owns only eligibility and
  the in-flight ACK. On failure establish the wake boundary and cut off ACKs
  before calling reentrant cleanup. Do not wake just because old input exists.
- The host caches a live pre-step decision on the current route, never on the
  driver or Session. A pending engine switch does not invalidate the active
  selection. Recheck the Inbox head, driver ownership and policy after admission.
  The standalone `executeExternalCliTurn` entry has no enclosing Loop route;
  its admission state lasts only for that invocation.
- The host owns cancellation. Each external attempt owns local conclusion,
  resources and draining; it cannot start another host Turn. Only explicit safe
  fork failure permits a fresh fallback. A binding is not a confirmed watermark.
- Driver v1 owns inference, tool decisions and provider usage normalization.
  Settle usage once per invocation, not per projected Step. DSH owns TokenMeter.

After automated checks, separately record the actual CLI versions, browser
engine switching during an active turn, next-turn behavior, approval, restart,
fork and resume results. Scripted drivers are not evidence for these checks.

## History and checkpoint contract

Host Bridge and Session Import use the matching Hybrid package as a peer.
The `./history` entry has no host imports. It reads the visible surface in
order, excludes runtime context and reasoning, and groups by host turn before
applying sequence bounds. The tool uses inclusive bounds; handoff starts after
the checkpoint. Only the latter summarizes arguments and joins adjacent tool
results. Omission references retain the same 1-based indices as the tool.

`./binding-store` owns the existing plugin record format. Imports and normal
completions stamp the last event before the binding; a provisional write keeps
the attempt's previous watermark. Legacy records never search beyond their
own sequence for a turn end. Invalid checkpoints replay visible history rather
than skipping input. A tip-only fork requires a matching parent record and no
later work. The import source record, not the binding, still commits an import.

## RC.2 to RC.4 rehearsal (2026-12-21)

The upstream Loop and license diffs were empty. The syntax-checked three-way
candidate matched the maintained Loop. Reviewed the RC.2 chat-tool and computer
use defaults against preset-scoped discovery; no change to the host preset.
The old CUA build cleanup guide does not apply to npm runtime packages.

- RC.4 Web PTC, isolated Chrome: hold the first Codex response, select Claude,
  steer, then send a new turn. The original probe counted HTTP requests
  (Codex, Codex, Claude), not CLI turns. For UAT-01 require a live Inbox ACK
  before releasing the first response, a single Codex turn ID, the steer in
  the next model request and Claude only on the following DSH turn.
  The running icon reads `lastUsed`; the picker shows the pending selection.
- Codex 0.178.0 and Claude Code 2.1.351 used real processes against local
  deterministic HTTP responses. Fresh, cross-process resume and distinct fork
  identities passed for both. This does not prove fork truncation or cloud inference.
- Reject a Codex command in Chrome: `approval/decided` recorded `rejected` and
  the next model request contained the rejection. Restart the RC.4 host using
  the same temporary profile: Codex resumed the same thread and advanced the
  confirmed checkpoint.
- Antigravity 1.6.1 completed ACP initialization. Yi 0.1.20-dev+3d4885ff
  completed initialization and model listing. Neither ran an authenticated
  inference turn. The separate Yi 0.2.0 plugin suite uses a scripted app-server.

## Phase 4 closeout (2026-12-22)

After `60d7aca`, the UAT-01 replay showed two DSH turns and two steps, not
three steps. The Codex trace contained one turn ID, with the steered user item
between task start and completion. Claude handled the next DSH turn. For future
upgrades, retain both the live Inbox splice and the CLI turn ID as evidence:
the picker, final badge and HTTP request count alone cannot prove live delivery.

Run `tests/rc1.test.mjs` on both JSONL and SQLite. The `live admission:` cases
cover standalone execution, normal delivery, pending switches, rejection,
policy drift, driver decline, edits, completion during admission, a new request
series and hook errors. For the native reference, compare scenario names against
`tests/native-baseline.txt`, not the total number of tests across backends.
