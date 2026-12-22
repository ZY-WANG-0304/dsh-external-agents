# Developing External Agents

[Overview](../README.md) · [Driver contract](build-a-driver.md) · [Session importers](#add-a-session-importer)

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

Use Node 24 or later and point `DSH_MODULES_DIR` at an isolated RC1 installation.

```bash
npm test
DSH_HOME=$(mktemp -d) npm run test:dsh
# Pack all five plugins and boot a temporary profile with the RC1 resolver only
npm run test:packed
```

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
   reports no conflict. Review external-driver.mjs and live-steer.mjs against any
   changed Agent fields. One CLI call may log several tool steps.
   The native loop owns turn boundaries, the Inbox and session recovery.
   Check replay between the live claim splice and its user message. A live
   claim returns to its next-step position, an ordinary claim to the next-turn head.
5. Copy the reviewed candidate to `src/loop.mjs` in the hybrid package. Replace
   `upstream/dsh-agent-loop/index.js` with the pristine new `lib/index.js`,
   update the version and hash in its README and refresh `LICENSE.deepseek`.
   Review the diff again, run both suites against the target runtime and inspect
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
