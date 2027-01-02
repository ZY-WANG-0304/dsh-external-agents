# Build an External Agent Driver for DeepSeek Harness

This guide is a self-contained specification for integrating any local coding CLI or agent into **DeepSeek Harness (DSH)** via `dsh-external-agents`.

You can paste this entire document (or its URL) directly into a coding agent (Codex, Claude Code, Cursor, Yi Agent, etc.) to scaffold and test a standalone driver plugin.

---

## Copy-Ready Prompt for Your Coding Agent

```text
Build a standalone DeepSeek Harness external coding agent driver plugin for <YOUR_CLI_NAME>
following the ExternalAgentDriver v1 contract in this document.

Requirements:
1. Zero `@deepseek-ai/*` runtime dependencies and zero external npm dependencies.
2. Declare `export const inject = ['externalAgents']` and register the driver via
   `ctx.externalAgents.registerDriver(driver, { discoverOnStart, exposeUnavailable, binaryPath })`.
3. Reuse `ctx.externalAgents.runtimeKit` (`findBinaryExecutable`, `spawnJsonLineProcess`, `stopProcess`, `searchPaths`).
4. Implement `isAvailable()`, `getBinaryPath()`, `setBinaryPath(nextPath)` (so users can configure
   the CLI path live in DSH Settings -> External Agents), `discoverModels({ onUpdate, onDone })`,
   and `startTurn(input, sink)`.
5. Map DSH `permission` (`readOnly` | `default` | `full`) and `planMode` faithfully, and avoid
   double-prompting for `dsh_host` MCP tool approvals.
6. Ship `package.json` (`dsh.bundle.patch`), `cordis.patch.yml`, `locale/en.json`, `locale/zh.json`,
   and unit tests covering contract fields, model discovery, and turn execution.
```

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
  "peerDependencies": {
    "dsh-hybrid-agent-loop": ">=0.1.0"
  },
  "engines": {
    "node": ">=22",
    "dsh": ">=0.2.2-rc.3"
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
- `spawnJsonLineProcess({ command, args, cwd, env, signal, onMessage, onStderr, onExit })` — spawns a line-delimited JSON / JSON-RPC child process with ordered async message delivery and AbortSignal teardown.
- `stopProcess(child)` — cross-platform process-group termination.

---

## 3. `ExternalAgentDriver` v1 Contract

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
    steer?: boolean; // Supports mid-turn steering via the returned handle
    safeNoticeSteer?: boolean; // Opt in to live-steering async notices/relays without interrupting active tool calls (default: false)
    backgroundEvents?: boolean; // Persistent driver can subscribe to out-of-turn background task callbacks (default: false)
    mcpServers?: boolean; // Supports per-turn MCP servers (dsh_host and native DSH MCP server configs)
    skills?: boolean; // Supports provider-native delivery of DSH skill definitions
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
- `items: readonly TurnInputItem[]` — Ordered, immutable structured input items (`prefix`, `handoff`, `context`, `user`, `retry`). The protocol removes baseline instructions and redundant skill catalogs before delivery. Drivers should retain subdirectory instruction updates and render all delivered context items.
- `cwd: string` — Workspace directory.
- `model: string` — Selected model ID (`'default'` if using the fallback model).
- `reasoningEffort?: string` — Selected reasoning effort, if any.
- `permission: 'readOnly' | 'default' | 'full'` — Effective DSH permission level:
  - `'readOnly'`: read-only sandbox + ask approval before mutations.
  - `'default'`: workspace-write + ask approval outside workspace.
  - `'full'`: full access, no approval prompts.
- `planMode: boolean` — Orthogonal DSH Plan Mode toggle. When `true`, disallow mutating workspace tools and instruct the CLI to produce a plan only.
- `externalSessionId?: string` — Previous CLI thread/session ID emitted via `session_bound` when resuming the same session.
- `forkFromSessionId?: string` — Parent CLI thread/session ID to natively fork from when `capabilities.fork === true` (mutually exclusive with `externalSessionId`).
- `forkAtTurnId?: string` — Inclusive external turn ID to fork through when `capabilities.forkAtTurn === true` (e.g. Codex `thread/fork` `lastTurnId`).
- `attachments?: Array<{ path: string; mediaType?: string; name?: string }>` — Attached images/files.
- `mcpServers?: Record<string, { transport: 'stdio'; command: string; args: string[]; env?: Record<string, string>; cwd?: string } | { transport: 'streamable-http'; url: string; headers?: Record<string, string> }>` — Per-turn MCP servers. `dsh_host` is the bridge for DSH host tools; other entries are DSH-configured MCP servers that the provider should connect to with its own MCP client.
- `skills?: Array<{ name: string; description: string; content: string; whenToUse?: string; provider?: string; source?: string; resourceBase?: object }>` — DSH skills selected for the turn. Drivers should materialize them in the provider's native skill mechanism. The DSH `skill` tool is not bridged.
- `env?: Record<string, string>` — Extra environment variables from TurnContributors.
- `systemPromptAppend?: string` — Host environment block (e.g. `<dsh-host-environment>`) when `capabilities.systemPromptAppend === true`.
- `signal: AbortSignal` — Aborted when the user stops the turn or the session disposes.
- `requestApproval?: (req: { toolName: string; title?: string; description?: string; arguments?: unknown }) => Promise<{ decision: 'allow' | 'deny' }>` — Bridges CLI approval prompts into DSH's native approval card.

> **Tip (`dsh_host` single approval):** If your CLI asks for approval before calling MCP tools on server `dsh_host` (or tool names prefixed with `mcp__dsh_host__`), auto-allow them at the outer CLI layer so DSH's inner native tool pipeline shows a single approval card instead of prompting twice.

### Live steering

Non-user messages stay queued unless the driver opts in with `safeNoticeSteer`.
A queued next-step message blocks later live input until consumed or removed.
The host filters redundant context before invoking the driver. Keep the order
of notices, context items and human messages when rendering structured input.

### `sink.emit(event)`

Emit structured events as the CLI streams output:

| Event `type` | Payload | Purpose |
| --- | --- | --- |
| `session_bound` | `{ type: 'session_bound', sessionId: string, turnId?: string }` | Persist the CLI's native thread ID (and optional turn ID) for subsequent resume/fork turns (`externalSessionId` alias also accepted). |
| `turn_bound` | `{ type: 'turn_bound', turnId: string }` | Record the external turn ID for a subsequent native fork through `forkAtTurnId`. |
| `text_delta` | `{ type: 'text_delta', text: string }` | Stream assistant text. |
| `reasoning_delta` | `{ type: 'reasoning_delta', text: string }` | Stream reasoning / thought text. |
| `activity` | `{ type: 'activity', id: string, kind: 'tool' \| 'command' \| 'file' \| 'search' \| 'mcp' \| 'other' \| 'agent' \| 'plan' \| 'approval' \| 'compaction', toolName?: string, activityStatus: 'running' \| 'completed' \| 'failed' \| 'declined' \| 'interrupted', detail?: string, arguments?: unknown, isError?: boolean }` | Render an activity card. [Compaction](#optional-native-compaction-v1) uses a dedicated status row and accepts optional trigger and token statistics. |
| `usage` | `{ type: 'usage', inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, contextWindow?: number }` | Report the latest token counters and optional context window. |
| `notice` | `{ type: 'notice', text: string, phase?: 'preparation' }` | Show a progress notice. |
| `task_started` | `{ type: 'task_started', taskId: string, kind?: 'shell' \| 'agent' \| 'monitor' \| 'other', description: string, awaited?: boolean }` | Record an external background task started during the turn. `awaited` distinguishes awaited work (`true`) from detached background processes (`false`, default) and is preserved across turn end. |
| `task_updated` | `{ type: 'task_updated', taskId: string, description?: string, status?: 'running', awaited?: boolean, detail?: string }` | Update progress metadata for a running background task without polluting reasoning text. |
| `task_notification` | `{ type: 'task_notification', taskId: string, kind?: 'shell' \| 'agent' \| 'monitor' \| 'other', description?: string, status: 'completed' \| 'failed' \| 'killed' \| 'interrupted' \| 'lost', awaited?: boolean, summary?: string }` | Settle a background task to a terminal state so it is removed from `<active-background-tasks>` handoff lists. |
| `error` | `{ type: 'error', message: string }` | Report a turn error. |

---

## 5. Reference Implementation

- Complete standalone third-party plugin: [`dsh-external-agent-yi`](https://github.com/ZY-WANG-0304/dsh-external-agent-yi)
- Built-in drivers in this repository:
  - [`packages/dsh-external-agent-providers/src/drivers/codex.mjs`](../packages/dsh-external-agent-providers/src/drivers/codex.mjs) (`app-server` JSON-RPC)
  - [`packages/dsh-external-agent-providers/src/drivers/claude.mjs`](../packages/dsh-external-agent-providers/src/drivers/claude.mjs) (`stream-json`)
  - [`packages/dsh-external-agent-providers/src/drivers/antigravity.mjs`](../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs) (ACP JSON-RPC)

## 6. Testing Locally in DeepSeek Harness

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
