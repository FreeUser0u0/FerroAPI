# FerroAPI Architecture

This document records the decisions that the implementation must follow. If code and
this document disagree, stop and resolve the difference before continuing.

## Layers

```
React UI (src/)
    │ typed invoke(), Channels, Events
Rust core (src-tauri/src/)
    │
User's repository (plain JSON files)
```

- **React owns view state only.** Tabs, selection, dialogs and layout live in Zustand.
- **Rust owns the network and the filesystem.** No `tauri-plugin-fs` is exposed to the
  webview. Every file operation goes through one path guard.
- **The repository is the source of truth.** There is no database and no hidden index
  that can override the files on disk.

## Non-negotiable rules

1. **One entity per file.** Requests are `*.ferro.json`, mocks are `*.ferro-mock.json`,
   environments are `*.json` inside `.ferroapi/environments/`.
2. **No generated IDs or timestamps in files.** A file's path is its identity and its
   filename is its display name. This keeps Git diffs small and stable.
3. **Canonical serialization:** UTF-8 without BOM, LF line endings, 2-space indent,
   trailing newline, camelCase keys, defaults omitted.
4. **Explicit save.** `Ctrl+S`, no autosave by default. Saving checks the content hash
   from load time and refuses to overwrite an externally changed file.
5. **One template engine.** `{{variable}}` is parsed and resolved in Rust only. The UI
   calls `template_resolve` for previews and never re-implements resolution.
6. **Bounded IPC payloads.** Responses cross IPC as metadata plus a 1 MB preview, with
   chunked reads for more. Never send a whole large body as one string.
7. **Atomic writes.** Write a temp file in the same folder, flush, then rename. Retry
   transient Windows locks.
8. **Watcher safety.** Debounce filesystem events and ignore events whose content hash
   matches our own recent write.

## Rust modules

| Module        | Responsibility                                                                      |
| ------------- | ----------------------------------------------------------------------------------- |
| `error`       | `FerroError` with stable codes, serialized to the UI                                |
| `state`       | `AppState`: workspace, HTTP client, response cache, in-flight map, mock, load test  |
| `models`      | Serde models shared by storage and IPC. Wire format is camelCase                    |
| `commands`    | Thin `#[tauri::command]` adapters. No business logic                                |
| `http`        | reqwest client, request building, cancellation, response cache, body streaming      |
| `storage`     | Path guard, workspace lifecycle, tree scan, atomic writes, watcher, app-local state |
| `template`    | Parse and resolve `{{var}}`, report missing and used variables                      |
| `codegen`     | cURL, Python and JavaScript snippet generation                                      |
| `mock_server` | axum server on `127.0.0.1`, hot-reloaded routes, request log                        |
| `load_tester` | Bounded concurrency, latency percentiles, cancellation, progress channel            |

## On-disk layout

```
<workspace>/
├─ .ferroapi/
│  ├─ workspace.json          tracked
│  ├─ .gitignore              ignores *.secrets.json
│  ├─ environments/*.json     tracked; *.secrets.json ignored
│  └─ mocks/*.ferro-mock.json tracked
└─ any/folders/*.ferro.json   tracked, anywhere in the repo
```

The **active** environment is stored in the OS app-config directory, not in the
repository, so switching environments never creates a commit. `defaultEnvironment` in
`workspace.json` is tracked and shared.

## IPC conventions

- Rust arguments are snake_case; JavaScript calls use camelCase.
- Paths on the wire are relative and use `/`, even on Windows.
- Absolute paths are accepted only for destinations chosen by the user in a save dialog.
- Commands are async and return `Result<T, FerroError>`.
- Long-running progress is delivered through `Channel<T>`; filesystem changes and mock
  server logs use app events.

## Security

- `WorkspaceGuard` rejects absolute paths, `..`, drive letters, NUL bytes and Windows
  reserved names, then canonicalizes and verifies the path is inside the workspace.
- Strict production CSP. No `unsafe-eval`. No remote script or style origins.
- Mock server binds to `127.0.0.1` unless the user explicitly opts into `0.0.0.0`.
- Secrets are never logged, and snippets redact them by default.
- No telemetry and no network calls except requests the user sends.

## Phase 1 known limitations

- A response larger than the 64 MiB cache capacity is previewed but immediately evicted;
  `http_response_chunk` and `http_response_save` then return `NOT_FOUND`. Streaming large
  bodies to a temp file is the planned fix.
- Binary bodies and multipart file parts require a workspace and are rejected until
  Phase 2 can provide one; the UI disables those controls.
- An explicit enabled `Authorization` header suppresses the whole auth tab, including an
  API-key header with a different name. Revisit when API-key auth ships in Phase 3.
- Cancelling a request surfaces `CANCELLED` as the response error state.

## Roadmap

| Phase | Scope                                                           |
| ----- | --------------------------------------------------------------- |
| 0     | Scaffold, Tauri shell, tooling, CI-quality baseline             |
| 1     | Request builder, Rust HTTP executor, response viewer            |
| 2     | Git-native workspaces, file tree, save conflicts, file watching |
| 3     | Environments, template preview, auth helpers, code snippets     |
| 4     | Mock server, load tester, settings, packaging                   |

## Quality loop

Every implementation packet follows: **PLAN → CODE → REVIEW → TEST → DEBUG**, and does
not finish until its checks pass. The Lead re-runs the checks independently before
approving the packet.
