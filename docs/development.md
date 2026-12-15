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
