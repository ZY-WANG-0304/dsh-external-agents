# Developing External Agents

[Overview](../README.md) · [Driver contract](build-a-driver.md) · [Session importers](#add-a-session-importer) · [Compact spec (中文)](superpowers/specs/2026-12-31-external-agent-compact-design.md)

## Packages

| Package | Role |
| --- | --- |
| [`dsh-external-agents`](../packages/dsh-external-agents) | Entry bundle composing the toggleable plugin rows |
| [`dsh-hybrid-agent-loop`](../packages/dsh-hybrid-agent-loop) | Core hybrid loop, `ctx.externalAgents` registry, Session V4 synthesis & context handoff |
| [`dsh-external-agent-providers`](../packages/dsh-external-agent-providers) | Composer engine switcher UI + standalone `./codex`, `./claude`, `./antigravity` drivers & `./runtime-kit` |
| [`dsh-external-session-import`](../packages/dsh-external-session-import) | Shared import workflow and sidebar UI for registered providers |
| [`dsh-external-host-bridge`](../packages/dsh-external-host-bridge) | `dsh_host` host-tool bridge, native skills/MCP delivery, `<dsh-host-environment>` context & preset status hint UI |

## Stable release record — 2026-12-27

`dsh-external-agents@0.2.2` (`latest`, `dd5f8bb`) passed 44 unit and 22
integration checks with the DSH `0.2.2-rc.3` desktop runtime for integration.
Two additional post-release checks passed: base app boot and Web PTC/host
bridge/session import. They used scripted drivers, not live model calls.

To repeat the smoke checks, install `dsh-external-agents@0.2.2` with
`npm install --ignore-scripts --legacy-peer-deps` in an empty directory.
Verify all five versions and SHA-512 integrities against the release archives.
Use `npm ci` with this lockfile in isolated test profiles instead of linking
source packages. Use the desktop loader for DSH runtime dependencies only.

The migration reserves space for the wildcard and four fixed task exceptions
within the 512-item limit. If more than 507 ordinary entries remain after
compaction, `legacyDynamicDefaults` preserves the old dynamic defaults.
This is a same-line migration, not a migration to the separate 0.3.x profile.

## Local Development & Testing

To try the current checkout, create a separate DSH profile, stop it, and run the following from the repository root. Replace the example path with that profile’s directory, then restart the profile to load all five packages.

```bash
node scripts/link-profile.mjs "$HOME/.dsh/profiles/external-agents-test" --enable
```

### Run the tests

The integration tests run from this repository alone using the DSH desktop runtime on macOS. They verify pre-step hooks and fork boundaries through native DSH events.

```bash
# Pure Node unit tests
node --test tests/activity-and-bridge.test.mjs

# Full DSH runtime integration & app-boot tests
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --import ./tests/register-dsh-loader.mjs \
  --test --test-timeout=30000 \
  tests/dsh-integration.test.mjs \
  tests/bundle-boot.test.mjs
```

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

Use the original absolute working directory for both project `path` and session `cwd`, even when several directories share a destination. If `id` encodes a lookup key, return the native thread ID as `externalSessionId` in both summaries and snapshots for deduplication and resume. It defaults to `id` in the snapshot.

Return messages in conversation order. Use `{ role: 'user' | 'assistant', text }` for plain text or `blocks` to preserve reasoning, tool calls, and tool results. Resolve provider-specific history formats in the adapter. The [Yi adapter](https://github.com/ZY-WANG-0304/dsh-external-agent-yi) uses the local app-server as its source.
