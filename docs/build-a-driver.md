# Build an External Agent Driver for DeepSeek Harness

This guide is a self-contained specification for integrating any local coding CLI or agent into **DeepSeek Harness (DSH)** via `dsh-external-agents`.

## Minimum integration boundary

An independent Cordis plugin declares `export const inject = ['externalAgents']` and calls `ctx.externalAgents.registerDriver(driver)` in `apply`. This is the only service call required. Driver and provider IDs must each be unique in their own registry. No built-in provider name, ordering entry, Runtime import or core patch is required. The service owns registration cleanup on plugin disposal; the returned function also allows explicit removal.

A text-only driver needs only the required fields in section 3. Emit `text_delta` through the sink and return `{ done: Promise<void> }`. Without a catalog the route exposes `default`; without an availability hook it is available. Host guidance and history can be included in `input.prompt`: forward the complete prompt. Stateless drivers should set `resume: false` if they expose a session ID. Map permissions and Plan constraints to actual behavior, not unsupported claims.

The package and registration examples below include optional features. UI metadata, locale files, discovery, binary configuration, `runtimeKit`, session import, MCP and live controls are not prerequisites for text execution. An independently enabled DSH bundle needs a manifest and a patch that inserts its plugin.

---

## 1. Package Layout

A third-party driver is an ordinary npm package (ESM, Node.js `>= 22`) with **zero `@deepseek-ai/*` imports**:

```text
dsh-external-agent-my-cli/
├── package.json
├── cordis.patch.yml
├── locale/
│   ├── en.json
│   └── zh.json
└── src/
    ├── index.mjs
    └── driver.mjs
```

### `package.json`

```json
{
  "name": "dsh-external-agent-my-cli",
  "version": "0.1.0",
  "type": "module",
  "main": "./src/index.mjs",
  "exports": {
    ".": "./src/index.mjs",
    "./driver": "./src/driver.mjs",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./locale/*.json": "./locale/*.json",
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  },
  "engines": {
    "node": ">=22",
    "dsh": ">=0.4.0-rc.1 <0.5.0-0"
  }
}
```

### `cordis.patch.yml`

```yaml
- insert:
    - id: external-agent-my-cli
      name: 'dsh-external-agent-my-cli'
      config:
        discoverOnStart: true
        exposeUnavailable: false
```

### `locale/en.json` & `locale/zh.json`

```json
{
  "meta": {
    "title": "External Agent My CLI",
    "description": "Connect local My CLI into DeepSeek Harness."
  }
}
```

---

## 2. Plugin Entry (`src/index.mjs`)

`ctx.externalAgents` is provided by `dsh-hybrid-agent-loop`. Registering via `ctx.externalAgents.registerDriver(...)` automatically binds lifecycle cleanup to your plugin's Cordis scope, mounts a virtual LLM route, adds your engine to the composer switcher, and exposes your provider in **Settings → External Agents**.

```js
import { createMyCliDriver } from './driver.mjs';

export const name = 'external-agent-my-cli';
export const inject = ['externalAgents'];

export function apply(ctx, config = {}) {
  const driver = createMyCliDriver({
    binaryPath: config.binaryPath || undefined,
    runtimeKit: ctx.externalAgents.runtimeKit,
  });
  ctx.externalAgents.registerDriver(driver, {
    discoverOnStart: config.discoverOnStart !== false,
    exposeUnavailable: Boolean(config.exposeUnavailable),
    binaryPath: config.binaryPath || '',
  });
}
```

### Built-in `ctx.externalAgents.runtimeKit`

Avoid shipping extra npm dependencies by using the helpers already exposed on `ctx.externalAgents.runtimeKit`:

- `searchPaths(env?)` — returns deduplicated absolute search dirs (`PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`).
- `findBinaryExecutable(binaryName, explicitPath?, env?)` — resolves an executable file path or returns `undefined`.
- `spawnJsonLineProcess({ binary, args, cwd, env, signal, onMessage })` — spawns a line-delimited JSON / JSON-RPC child process with ordered async message delivery and AbortSignal teardown.
- `stopProcess(child)` — cross-platform process-group termination.

---

## 3. `ExternalAgentDriver` v1 Contract

- Required: `contractVersion: 1`, nonblank `id`, `provider.id`, `provider.displayName`, and `startTurn`. Return a handle synchronously with a `done` promise. Resolve it only after the invocation finishes; reject it on failure. Returning nothing, an empty handle or a non-promise `done` is a contract error, not a successful turn.
- Optional: UI, model discovery, configuration and capability fields. Boolean capabilities default to false except `resume`. `forkAtTurn` requires `fork`. Use only the permission and modality values below. An explicit `reasoningEffort: false` disables effort selection and forwarding, even for models advertising efforts. Omission preserves legacy model metadata.
- Compatibility only: a bare `Promise<void>` signals completion without live controls. For an async factory resolving to a handle, the runtime waits for its `done` too; controls become available only after the handle arrives. Prefer the synchronous handle for new drivers. No completion is inferred from a binding or output event.

```ts
interface ExternalAgentDriver {
  contractVersion: 1;
  id: string; // Unique driver ID, e.g. 'my-cli'
  provider: {
    id: string; // Virtual LLM provider route ID, e.g. 'local-my-cli'
    displayName: string; // Full display name, e.g. 'My CLI'
  };
  ui?: {
    shortLabel?: string; // Compact label for the composer menu
    iconKey?: 'codex' | 'claude' | 'antigravity'; // Optional built-in icon key
    iconUrl?: string; // Safe base64 raster data URL (png/jpeg/webp, <= 64 KB)
    iconSvg?: string; // Safe standalone `<svg ...>...</svg>` string (<= 64 KB)
  };
  capabilities?: {
    resume?: boolean; // Supports resuming prior CLI threads (default: true)
    fork?: boolean; // Supports native session/thread fork from a parent externalSessionId (default: false)
    forkAtTurn?: boolean; // Supports truncating native fork at a specific externalTurnId (default: false)
    steer?: boolean; // Supports mid-turn steering via returned `steer(text)` handle
    safeNoticeSteer?: boolean; // Opt in to live-steering async notices/relays without interrupting active tool calls (default: false)
    backgroundEvents?: boolean; // Persistent driver can subscribe to out-of-turn background task callbacks (default: false)
    mcpServers?: boolean; // Per-turn MCP servers, including dsh_host
    skills?: boolean; // Opt in to native skill definitions independently of MCP
    reasoningEffort?: boolean; // Supports reasoning effort selection
    systemPromptAppend?: boolean; // Supports native system/developer prompt injection
    permissions?: Array<'readOnly' | 'default' | 'full'>; // Default: ['default', 'full']
    inputModalities?: Array<'text' | 'image'>; // Default: ['text']
  };
  defaultReasoningEfforts?: string[];
  defaultContextWindow?: number;
  initialModels?: DriverModelEntry[];

  // Optional availability & live binary path configuration (recommended)
  isAvailable?: () => boolean;
  getBinaryPath?: () => string | null;
  setBinaryPath?: (nextPath: string) => void; // Enables live path editing in Settings -> External Agents
  describeModel?: (info: { available: boolean }) => string;

  // Optional dynamic model catalog discovery (called on startup & on-demand refresh)
  discoverModels?: (callbacks: {
    onUpdate: (models: DriverModelEntry[]) => void;
    onDone: () => void;
  }) => (() => void) | void;

  // Optional (required when capabilities.backgroundEvents === true):
  // Subscribe to out-of-turn background task events for a persistent external session.
  // Drivers MUST NEVER run model inference on their own upon background completion;
  // only emit standard task_started / task_updated / task_notification events to `onEvent`.
  subscribeBackgroundEvents?: (
    externalSessionId: string,
    onEvent: (event: BackgroundTaskEvent) => void,
  ) => (() => void) | void;
  // Request a targeted stop. Emit task_notification once the CLI confirms termination.
  cancelBackgroundTask?: (externalSessionId: string, taskId: string, reason?: string) => boolean | Promise<boolean>;

  // Optional: compact an existing thread without starting a turn.
  compact?: (input: CompactInput, sink: Pick<TurnSink, 'emit'>) => Promise<CompactResult>;

  // Required: execute one turn
  startTurn: (input: TurnInput, sink: TurnSink) => {
    done: Promise<void>;
    steer?: (
      text: string,
      attachments?: TurnImageAttachment[],
      items?: readonly TurnInputItem[],
    ) => Promise<boolean | void> | boolean | void;
    abort?: () => void;
  };
}

interface CompactInput {
  operationId: string;
  externalSessionId: string;
  cwd: string;
  permission: 'readOnly' | 'default' | 'full';
  signal: AbortSignal;
  model?: string | undefined; // undefined for the default route
  env: Record<string, string>;
}

type CompactResult =
  | { outcome: 'completed'; beforeTokens?: number; afterTokens?: number; durationMs?: number }
  | { outcome: 'no_change' }
  | { outcome: 'unconfirmed' };

interface TurnImageAttachment {
  path: string;
  mediaType?: string;
  name?: string;
}

type TurnContextForm =
  | 'instructions'
  | 'catalog'
  | 'snapshot'
  | 'notice'
  | 'relay'
  | 'recall';

type TurnInputItem =
  | { kind: 'prefix'; text: string }
  | { kind: 'handoff'; mode: 'fresh' | 'fork' | 'incremental'; text: string }
  | {
      kind: 'context';
      source: string;
      form?: TurnContextForm;
      baseline?: true;
      paths?: string[];
      label?: string;
      summary?: string;
      text: string;
      attachments?: TurnImageAttachment[];
    }
  | { kind: 'user'; text: string; attachments?: TurnImageAttachment[] }
  | { kind: 'retry' };

interface DriverModelEntry {
  id: string;
  name?: string;
  description?: string;
  reasoningEfforts?: string[]; // e.g. ['low', 'medium', 'high', 'xhigh', 'max']
  defaultReasoningEffort?: string;
  contextWindow?: number;
  inputModalities?: Array<'text' | 'image'>;
}
```

---

## 4. `startTurn(input, sink)` Details

### `input`

- `prompt: string` — Backward-compatible default-rendered prompt derived from `input.items` (for legacy v1 drivers that do not read `input.items`).
- `items: readonly TurnInputItem[]` — Ordered, immutable structured input items (`prefix`, `handoff`, `context`, `user`, `retry`). The protocol layer already applies dynamic context filtering before delivery (skipping `plan-mode`, root `baseline: true` `agent-instructions`, host-only internal sources, and `skill-catalog` only when host bridge or native skills already delivered the catalog), while keeping durable session logs intact. Drivers should faithfully render every delivered item rather than hardcoding secondary skip lists; `notice`/`relay` items are wrapped in `<dsh-notice>`/`<dsh-relay>` with `summary` when rendered to text.
- `cwd: string` — Workspace directory.
- `model?: string` — Selected model ID, or `undefined` for the CLI default.
- `reasoningEffort?: string` — Selected reasoning effort, if any.
- `permission: 'readOnly' | 'default' | 'full'` — Effective DSH permission level:
  - `'readOnly'`: read-only sandbox + ask approval before mutations.
  - `'default'`: workspace-write + ask approval outside workspace.
  - `'full'`: full access, no approval prompts.
- `planMode: boolean` — Orthogonal DSH Plan Mode toggle. When `true`, disallow mutating workspace tools and instruct the CLI to produce a plan only.
- `externalSessionId?: string` — Previous CLI thread/session ID emitted via `session_bound` when resuming the same session.
- `forkFromSessionId?: string` — Parent CLI thread/session ID to natively fork from when `capabilities.fork === true` (mutually exclusive with `externalSessionId`).
- `forkAtTurnId?: string` — Inclusive external turn ID to fork through when `capabilities.forkAtTurn === true` (e.g. Codex `thread/fork` `lastTurnId`).
- `attachments?: Array<{ path: string; mediaType?: string; name?: string }>` — Images in encounter order. Mixed prompts mark their positions with `[Image N]` (one-based); files are inline path references. Image-only requests can have empty text. Declare image support in the model or driver catalog. Unresolved references and unsupported images fail before dispatch.
- `mcpServers` — A map of names to `{ command, args, env, cwd? }` (stdio, including `dsh_host`) or `{ transport: 'streamable-http', url, headers }`. Only forward supported transports. Never log headers or environment values.
- `skills` — Only for `capabilities.skills: true`. Each entry has `name`, `content` and optional metadata including `description`, `whenToUse` and `resourceBase`. Scope generated files to the turn and remove them on all exit paths.
- `env?: Record<string, string>` — Extra environment variables from TurnContributors.
- `systemPromptAppend?: string` — Host environment block (e.g. `<dsh-host-environment>`) when `capabilities.systemPromptAppend === true`.
- `signal: AbortSignal` — Stop this invocation on abort, including user cancellation, disposal or successful host-tool conclusion. A host conclusion stops the driver, not the parent Agent. Host tool contexts still enter the next-step Inbox.

### Input, control and approval

DSH owns the Inbox and turn boundaries. One `startTurn` call runs a CLI request.
The first pre-step selects native execution or one external driver for the DSH
turn. Switching engines affects the next turn, not injected input, steering or
`agent/turn-stopping` continuations. A model or effort change within the same
driver can apply to its next invocation. Contributors receive the effective
`modelSelection`, which may differ from the user's pending choice.

The same DSH turn can call the driver again for pending next-step input, before
a separately queued followup. Settle `done` only once output and tool events are
complete. Reject it on failure. Stop the process on `input.signal` cancellation
and settle `done` even on cancellation. An optional handle `abort()` must be idempotent.

The Runtime gives an aborted driver **15 seconds total** across asynchronous
`startTurn` and `done`, not 15 seconds per phase. Normal execution has no such
deadline. A handle returned after expiry is stopped, not admitted for steering;
late settlement cannot publish output or confirm a cancelled user request.
Expiry logs a warning and ends the driver wait. It does not prove that processes
or writes have stopped, and does not bound separate host-tool or contributor
cleanup. Drivers remain responsible for releasing their own resources.

Invalid attachments are rejected rather than retried on the next send. A policy
change during preparation allows one fresh preparation before admission. If
the policy keeps changing, unstarted input stays queued. On driver exit DSH
cancels pending approvals and host tool batches and waits for settlement before
closing the step. Prompt-prefix deduplication only records successful delivery.
Admission fixes the execution policy immediately before publishing `step/start`.
Settings changed by a synchronous listener apply to subsequent admissions;
cancellation is checked again after publication, before calling `startTurn`.
If a pre-step rewrite produces invalid input, only an independently invalid
original message can be rejected. Valid originals remain queued without spinning.

Declare `capabilities.steer` and return `steer` only for live delivery. A resolved
`true` or `undefined` acknowledges acceptance. A rejected promise or `false` leaves
the input in the native Inbox. Only an eligible queue head can be sent, with
one request in flight. By default only explicit human steers (`source.kind === 'user'`)
are offered live; async notices, relays, and scheduled triggers stay queued in strict
FIFO order until the current turn finishes (holding any trailing human steer behind a
queued notice head) unless the driver declares `capabilities.safeNoticeSteer: true`.
`done` ends the driver turn and stops new offers. Only the result returned by `steer()`
determines acceptance.

Live delivery is an optimization. The host runs scoped `agent/pre-step` hooks
with the active selection, not a pending engine switch. Only an unchanged
single message without a new request series can go live. Rewrites and added
context stay queued; rejection blocks delivery. The same single occurrence
at the same proposed step can reuse its decision on fallback. A changed
batch, same-driver model or effort, execution policy, workspace, preset or
plan mode requires fresh admission. Never run the waterfall inside a driver.
The active CLI is not reconfigured by a settings change. Once `done` settles
the sink is closed even while an outstanding steer ACK is being drained.

On normal completion DSH waits up to ten seconds for an in-flight ACK.
On failure or cancellation DSH cuts off the ACK when it observes the turn
ending. Cancellation also ends a normal completion wait immediately.
Settle the returned promise for accepted input before reporting failure.
An async wrapper can delay settlement past the cutoff even if the underlying
RPC succeeded. DSH ignores late replies and keeps unconfirmed input in the
Inbox, respecting edits, removals and clears. A lost ACK can cause a remote
CLI to receive the input twice.

A new wake request during failure cleanup (including preparation rollback)
starts another run. Cancellation revokes earlier wakes, not later sends.
Pending input alone does not trigger an automatic retry after failure.

Use `await sink.request({ kind: 'approval', toolName, reason, detail, rawInput })`
and proceed only on `allow === true`. Translate protocol-specific permissions,
activities, approval responses and cancellation inside the driver. A tool name
alone does not establish that a call targets the authenticated host bridge.

### Fork and resume

If the CLI explicitly cannot restore a thread **before** submitting the user
request, reject with `error.code = 'EXTERNAL_RESUME_UNAVAILABLE'`. This is a
promise that no work began. Emit no events (including `session_bound`) first
except for preparation notices as described below.
The runtime may try once on a fresh thread with the visible DSH history, not
just the incremental update. Never silently create an empty thread with only
the incremental prompt. Timeout, permission denial, ambiguous disconnect and
post-submission errors must not use this code. The fork code is not interchangeable.

Only reject a native fork with `error.code = 'EXTERNAL_FORK_UNAVAILABLE'`
when the driver knows the user request has **not** started. Generic failures,
including ambiguous CLI exits, never authorize resubmission. Tool dispatch,
approval, live delivery, a turn ID or output preclude fallback. An eligible
fallback gets a fresh sink, signal and contributor scope; the current request
is excluded from its history. Never submit it on the parent thread.

For both paths, a pre-submission capability diagnostic may use
`{ type: 'notice', phase: 'preparation', text }` without a turn ID. It remains
visible but does not count as execution or erase prior execution evidence.
Unmarked notices, including API retries, still block fallback. Never mark a
notice as preparation if submission may have occurred.

Session/turn binding events identify the thread, not successful delivery.
The host retains the last confirmed sequence until completion. Unconfirmed
history may be supplied as context, not a request to rerun work. Returning to
an engine uses its own checkpoint. An inherited binding is never resumed as
the child thread, and incomplete checkpoints are not native fork targets.
Fork must return a distinct child ID. Validate it before configuring the child
or sending input. Codex and Antigravity reject malformed or parent IDs with
`EXTERNAL_INVALID_FORK_RESULT`, not a retry signal. The host never stores the parent ID as
the fork result. An ordinary failure after `session_bound` retains the child
as unconfirmed even before output; an explicit safe fallback discards it.
A turn ID belongs to the currently announced session, or to the first session
announced if it arrives first. Rebinding clears it unless the driver supplies
the new session's turn ID explicitly.

### `sink.emit(event)`

Emit structured events as the CLI streams output:

| Event `type` | Payload | Purpose |
| --- | --- | --- |
| `session_bound` | `{ type: 'session_bound', sessionId: string, turnId?: string }` | Persist the CLI's native thread ID (and optional turn ID) for subsequent resume/fork turns (`externalSessionId` alias also accepted). |
| `turn_bound` | `{ type: 'turn_bound', turnId: string }` | Record the external turn ID for a subsequent native fork through `forkAtTurnId`. |
| `text_delta` | `{ type: 'text_delta', text: string }` | Stream assistant text. |
| `reasoning_delta` | `{ type: 'reasoning_delta', text: string }` | Stream reasoning / thought text. |
| `activity` | `{ type: 'activity', id: string, kind: 'tool' \| 'command' \| 'file' \| 'search' \| 'mcp' \| 'other' \| 'agent' \| 'plan' \| 'approval' \| 'compaction', toolName?: string, activityStatus: 'running' \| 'completed' \| 'failed' \| 'declined' \| 'interrupted', detail?: string, arguments?: unknown, isError?: boolean }` | Render an activity card. [Compaction](#optional-native-compaction-v1) uses a dedicated status row and accepts optional trigger and token statistics. |
| `usage` | `{ type: 'usage', inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, contextWindow?: number }` | Report cumulative counters for this invocation, not deltas. Input excludes both cache buckets. Omit unknown counters. The latest value per counter is settled once. A positive window size alone updates request context without reporting token consumption. |
| `notice` | `{ type: 'notice', text: string, phase?: 'preparation' }` | Show a progress notice. |
| `task_started` | `{ type: 'task_started', taskId: string, kind?: 'shell' \| 'agent' \| 'monitor' \| 'other', description: string, awaited?: boolean }` | Record an external background task started during the turn. `awaited` distinguishes awaited work (`true`) from detached background processes (`false`, default) and is preserved across turn end. |
| `task_updated` | `{ type: 'task_updated', taskId: string, description?: string, status?: 'running', awaited?: boolean, detail?: string }` | Update progress metadata for a running background task without polluting reasoning text. |
| `task_notification` | `{ type: 'task_notification', taskId: string, kind?: 'shell' \| 'agent' \| 'monitor' \| 'other', description?: string, status: 'completed' \| 'failed' \| 'killed' \| 'interrupted' \| 'lost', awaited?: boolean, summary?: string }` | Settle a background task to a terminal state so it is removed from `<active-background-tasks>` handoff lists. |

Emit `session_bound` before starting cross-turn work. Early events are buffered until binding or turn completion. Only `task_notification` can carry terminal status. Foreground cancellation and driver removal retire unresolved tasks as `lost`.

Task identity includes the host session, driver, external session and task ID. Archived sessions still accept terminal events for tracked jobs without scheduling a reply. A replacement binding retires the previous subscription. Use `lost` when the connection or binding disappears without proof of termination. The host marks the mirror failed and the external process may still be running.

Return `false` synchronously to decline a stop before LocalJobs enters `stopping`. A later asynchronous refusal updates progress while waiting for terminal confirmation. During owner or service teardown only, the mirror fails unresolved jobs after at most three seconds. Claude stop requests wait up to five seconds for a matching control reply or task termination. Codex limits each background lookup and interrupt RPC to five seconds and reports lost ownership after five consecutive unavailable detached polls.

The default text renderer keeps passive context in the preamble and preserves FIFO across user messages, notices and relays.

Claude Code registers a `UserPromptSubmit` callback on the launched stream-json connection only. It accepts the initial prompt and blocks subsequent autonomous prompts while still consuming task events. No user or project settings are written for this hook. Shutdown allows three seconds for SIGTERM cleanup before forced termination. A hard crash can leave child processes alive.

Session, turn and activity IDs must be nonblank strings. Invalid IDs are ignored.
Activity IDs must be unique within an invocation. The first terminal event
wins. Non-success states imply error even without `isError`; unfinished calls
are not reported as successes. Built-in `kind: 'plan', activityStatus:
'reported'` progress and notices are reasoning, not tool requests. For the
optional text `itemId`/`replace` extension, send the final snapshot before
the containing stream settles. The canonical block end supersedes its deltas;
already committed messages cannot be rewritten by a later delta.

---

## 5. Reference Implementation

- Complete standalone third-party plugin: [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi)
- Built-in drivers in this repository:
  - [`packages/dsh-external-agent-providers/src/drivers/codex.mjs`](../packages/dsh-external-agent-providers/src/drivers/codex.mjs) (`app-server` JSON-RPC)
  - [`packages/dsh-external-agent-providers/src/drivers/claude.mjs`](../packages/dsh-external-agent-providers/src/drivers/claude.mjs) (`stream-json`)
  - [`packages/dsh-external-agent-providers/src/drivers/antigravity.mjs`](../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs) (ACP JSON-RPC)

## 6. Testing Locally in DeepSeek Harness

Use the public `dsh-hybrid-agent-loop/driver-v1` export from the package under test. It loads only Node built-ins and does not start DSH. This is a test import, not a runtime dependency of the plugin. For a standalone check without installing the package, copy the single [v1 module](../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs) and import `./driver-v1.mjs` instead. Point the driver at a controlled fixture, not a live account.

```js
import assert from 'node:assert/strict';
import { assertValidDriver, checkDriverTurn } from 'dsh-hybrid-agent-loop/driver-v1';

assertValidDriver(driver);
const events = await checkDriverTurn(driver, {
  cwd: process.cwd(), permission: 'default', planMode: false, prompt: 'reply OK',
  attachments: [], env: {}, mcpServers: {}, signal: AbortSignal.timeout(5000),
}, { emit() {}, request: async () => ({ kind: 'approval', allow: false }) });
assert.equal(events.filter(event => event.type === 'text_delta').map(event => event.text).join(''), 'OK');
```

`assertValidDriver` uses the registration checks without dispatch or registry collision checks. `checkDriverTurn` repeats that validation, executes one turn, checks the synchronous handle, live control declaration and basic event payloads before forwarding them, then returns the events. Nonstandard `cachedInputTokens` and `cacheCreationInputTokens` are flagged, not translated. No usage event is required.

The checker combines its own cancellation signal with the caller's. Failure stops forwarding events, denies outstanding and late approvals, and requests cleanup without waiting for a broken driver to settle. A late handle is stopped and its completion observed. This does not certify physical cleanup, legacy return shapes, replay or optional protocol semantics.

In the workspace, `npm test` covers the bundled drivers; `YI_DRIVER_DIR=/path/to/yi DSH_MODULES_DIR=/path/to/node_modules npm run test:dsh` includes the independent Yi package. `npm run test:packed` with `DSH_MODULES_DIR` set checks standalone validation and a separate text-only bundle's registration, execution and disposal.

1. Install `dsh-external-agents` and your package in a DSH profile (or symlink it into `<profile>/node_modules/<pkg>` and add `<pkg>` to `package.json` `dsh.profile.bundles`).
2. Open **Settings → External Agents** in DSH to verify your provider appears with its icon, resolved binary path, capabilities, discovered models, and live toggle.
3. Switch to your engine in the composer toolbar and verify streaming output, session resume, permission mapping, and Plan Mode.


### Background task ownership

Use a distinct task ID per driver and session for each task lifetime. Terminal
records are final. Late progress or duplicate completion cannot reopen a task.
A stop request leaves the job stopping until the driver reports a terminal
event or its transport closes. Drivers should release listeners on unsubscribe.

Codex tracks child threads from completed `collabAgentToolCall` spawn operations
and interrupts only an owned child's active turn. A foreground command with a
`processId` is not sufficient evidence of background execution. Claude Code
uses stream-json task events and the `stop_task` control request. Both drivers
retain a connection past turn completion only for outstanding subscribed work.
The connection is process-local and cannot survive a Harness restart.

## Optional native compaction (v1)

Manual commands and in-turn progress are independent. A driver can support
either or both without adding a capability flag.

### Manual `/compact`

Implement `async compact(input, sink)` using the types in [section 3](#3-externalagentdriver-v1-contract). Omit it if
your engine cannot compact an existing session. The host rejects manual
compaction when `capabilities.resume` is `false` (default `true`), even if the
method exists. First emit `session_bound` during a normal turn. A fork needs
its own binding before it can compact. The active permission must be supported.

The host supplies an operation ID, the existing external session ID, working
directory, permission policy and abort signal. Resume only that session. Never
create a replacement thread or inject a normal user turn.

Return `{ outcome: 'completed' }` on confirmed success, `no_change` when the
engine explicitly reports no work, or `unconfirmed` when a sent operation may
have taken effect. Reject on definite failure or cancellation. Release owned
resources before settling. Optional `beforeTokens`, `afterTokens` and
`durationMs` must come from the engine.

The host settles the command from the returned promise. Manual sink events
are ignored. An acknowledgement alone does not confirm completion. Correlate
replies with the current operation and session, ignore replayed results, and
preserve explicit errors. Never retry an uncertain request automatically.
Observe `input.signal` during startup and execution. The host requests
cancellation after five minutes and holds the maintenance lock until the
promise settles. Stop the CLI operation and release resources promptly.

### Progress during `startTurn`

Automatic compression can be reported independently through the existing
`compaction` activity kind. Keep the same activity ID from start to completion.
Use `running` for progress. Repeated updates may supply a missing `trigger`
(`auto`, `manual`, or `unknown`) or revise engine-reported `beforeTokens`,
`afterTokens` and `durationMs` (non-negative safe integers). The first known
trigger wins. Missing or invalid statistics leave prior values intact.

Report `completed` for success, `failed` or `declined` for failure, and
`interrupted` for cancellation. A `completed` event with `isError: true`
counts as failure. The first terminal event wins. Only end the turn when
the engine finishes the task.

For example, emit these events from the corresponding CLI callbacks. Allocate
a new ID for each compaction in the same turn.

```js
const activity = { type: 'activity', kind: 'compaction', id: 'compact-1' };
sink.emit({ ...activity, activityStatus: 'running', trigger: 'unknown' });
sink.emit({ ...activity, activityStatus: 'running', trigger: 'auto', beforeTokens: 48215 });
sink.emit({ ...activity, activityStatus: 'completed', afterTokens: 2048, durationMs: 820 });
```

The same row updates in place and hides on success. Failures and cancellations
stay visible. A running activity without a terminal event becomes unconfirmed
when the turn ends, or cancelled on abort. Do not infer compaction from a token
drop or a pause. If the CLI exposes no reliable signal, omit these events.

### Verify the integration

1. Follow the [command setup](usage.md#compact-the-active-conversation). In an
   idle session, run `/compact` after a bound turn. Verify one native request,
   no extra `startTurn`, and the same thread ID on the next normal message.
2. Simulate a disconnect after dispatch. Expect `unconfirmed` and no retry.
   Confirm that a definite engine error still reaches the user.
3. Replay the progress example followed by tool output and a final answer.
   Verify one status row, hidden on completion and replay, with no progress
   text in model history.
