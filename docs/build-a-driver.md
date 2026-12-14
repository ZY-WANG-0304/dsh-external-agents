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
    "dsh": ">=0.3.0-rc.1 <0.4.0"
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
    mcpServers?: boolean; // Supports mounting DSH `dsh_host` MCP server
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

  // Required: execute one turn
  startTurn: (input: TurnInput, sink: TurnSink) => {
    done: Promise<void>;
    steer?: (text: string, attachments?: Attachment[]) => Promise<boolean | void> | boolean | void;
    abort?: () => void;
  };
}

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

- `prompt: string` — User prompt (includes incremental handoff context when switching engines mid-session).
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
- `attachments?: Array<{ path: string; mediaType?: string; name?: string }>` — Attached images/files.
- `mcpServers?: Record<string, { command: string; args: string[]; env?: Record<string, string> }>` — Ephemeral MCP servers contributed by DSH (including `dsh_host`).
- `env?: Record<string, string>` — Extra environment variables from TurnContributors.
- `systemPromptAppend?: string` — Host environment block (e.g. `<dsh-host-environment>`) when `capabilities.systemPromptAppend === true`.
- `signal: AbortSignal` — Aborted when the user stops the turn or the session disposes.
### Input, control and approval

DSH owns the Inbox and turn boundaries. One `startTurn` call runs a CLI request.
The same DSH turn can call the driver again for pending next-step input, before
a separately queued followup. Settle `done` only once output and tool events are
complete. Reject it on failure. Stop the process on `input.signal` cancellation
and settle `done` even on cancellation. An optional handle `abort()` must be idempotent.

Declare `capabilities.steer` and return `steer` only for live delivery. A resolved
`true` or `undefined` acknowledges acceptance. A rejected promise or `false` leaves
the input in the native Inbox. Only an eligible queue head can be sent, with
one request in flight. `done` ends the driver turn and stops new offers. Only
the result returned by `steer()` determines acceptance.

On normal completion DSH waits up to ten seconds for an in-flight ACK.
On failure or cancellation DSH cuts off the ACK when it observes the turn
ending. Cancellation also ends a normal completion wait immediately.
Settle the returned promise for accepted input before reporting failure.
An async wrapper can delay settlement past the cutoff even if the underlying
RPC succeeded. DSH ignores late replies and keeps unconfirmed input in the
Inbox, respecting edits, removals and clears. A lost ACK can cause a remote
CLI to receive the input twice.

A new wake request during failure cleanup starts another run. Pending input
alone does not trigger an automatic retry after failure.

Use `await sink.request({ kind: 'approval', toolName, reason, detail, rawInput })`
and proceed only on `allow === true`. Translate protocol-specific permissions,
activities, approval responses and cancellation inside the driver. A tool name
alone does not establish that a call targets the authenticated host bridge.

### `sink.emit(event)`

Emit structured events as the CLI streams output:

| Event `type` | Payload | Purpose |
| --- | --- | --- |
| `session_bound` | `{ type: 'session_bound', sessionId: string, turnId?: string }` | Persist the CLI's native thread ID (and optional turn ID) for subsequent resume/fork turns (`externalSessionId` alias also accepted). |
| `turn_bound` | `{ type: 'turn_bound', turnId: string }` | Record the external turn ID produced for this turn so mid-session rewind/fork can truncate at `forkAtTurnId`. |
| `text_delta` | `{ type: 'text_delta', text: string }` | Stream assistant text. |
| `reasoning_delta` | `{ type: 'reasoning_delta', text: string }` | Stream reasoning / thought text. |
| `activity` | `{ type: 'activity', id: string, kind: 'tool' \| 'command' \| 'file' \| 'search' \| 'mcp' \| 'other', toolName?: string, activityStatus: 'running' \| 'completed' \| 'failed' \| 'declined' \| 'interrupted', detail?: string, arguments?: unknown, isError?: boolean }` | Render native DSH tool/activity cards. |
| `usage` | `{ type: 'usage', inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }` | Report token usage for the turn. |
| `notice` | `{ type: 'notice', text: string }` | Show a progress notice. |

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
