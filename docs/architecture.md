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

| Module     | Responsibility                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------- |
| `error`    | `FerroError` with stable codes, serialized to the UI                                              |
| `state`    | `AppState`: workspace, HTTP client, response cache, in-flight map, mock, load test                |
| `models`   | Serde models shared by storage and IPC. Wire format is camelCase                                  |
| `commands` | Thin `#[tauri::command]` adapters. No business logic                                              |
| `http`     | reqwest client, request building, cancellation, response cache, body streaming                    |
| `storage`  | Path guard, workspace lifecycle, tree scan, atomic writes, watcher, environments, mocks, settings |
| `template` | Parse and resolve `{{var}}`, report missing and used variables                                    |
| `codegen`  | cURL, Python and JavaScript snippet generation                                                    |
| `mock`     | Hand-written tokio HTTP/1.1 mock server, route matching, hot reload, request log                  |
| `loadtest` | Bounded concurrency, latency percentiles, cancellation, progress channel                          |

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
- Long-running progress is delivered through `Channel<T>`; filesystem changes use app
  events, and mock request logs are polled with `mock_log`.

## Security

- `WorkspaceGuard` rejects absolute paths, `..`, drive letters, NUL bytes and Windows
  reserved names, then canonicalizes and verifies the path is inside the workspace.
- Strict production CSP. No `unsafe-eval`. No remote script or style origins.
- Mock server binds to `127.0.0.1` unless the user explicitly opts into `0.0.0.0`.
- Secrets are never logged, and snippets redact them by default.
- No telemetry and no network calls except requests the user sends.

## Phase 2 workspace behaviour

- `workspace_open` canonicalizes the chosen folder, creates `.ferroapi/workspace.json` and
  `.ferroapi/.gitignore` only when missing, starts one recursive `notify` watcher and
  stores the root in app-local `state.json`. `workspace_restore` reopens it at startup;
  a missing folder clears the stale entry.
- Every user path passes `WorkspaceGuard`: relative `/` paths only; absolute paths, drive
  prefixes, `.`/`..`, hidden segments, reserved device names, trailing dots/spaces,
  control characters, forbidden characters and any symlink component are rejected.
- Requests are loaded with a BLAKE3 hash. `request_save` compares the current file hash
  with `baseHash` unless `force` is set and returns `CONFLICT` without writing on
  mismatch. Writes use a same-folder `NamedTempFile`, flush and `sync_all`, then an
  atomic persist; creates use `persist_noclobber` so they never overwrite. Unknown
  request fields survive load and save.
- The watcher debounces 250 ms, coalesces workspace-relative paths, drops hidden,
  generated and temporary names, and suppresses FerroAPI's own writes and deletes for
  3 seconds while the on-disk hash still matches. Watcher startup failures are logged
  and leave tree refresh manual. Removed entries are always emitted because their type
  cannot be inspected after removal; the tree scan filters non-request files.
- The UI keeps `requestStore` as an active-tab facade over `tabsStore`; switching tabs
  clears the response view. File tabs never outlive their workspace: closing a
  workspace closes its file tabs, and close is refused while a file tab is dirty.

## Phase 3 environment behaviour

- Environments live in `.ferroapi/environments/<name>.json`; secrets live next to them in
  `<name>.secrets.json` and are ignored by the generated `.ferroapi/.gitignore`. Names are
  display names, `.json` is stripped once and `.secrets` names are rejected. Every command
  validates the name and rejects symlinks; files are capped at 1 MiB.
- Writes are canonical (LF, 2-space indent, one trailing newline) and atomic. Unknown
  fields survive load/save. Create never overwrites, save compares the public and secret
  hashes from load, and delete moves both files to the Recycle Bin.
- The active environment is app-local, keyed by the canonical workspace root. Resolution
  is remembered name, then tracked `workspace.json.defaultEnvironment`, then none.
  `workspace_close` keeps the map; deleting an environment prunes its entry. Environment
  files are re-read on load, list and send; the folder is not watched.
- `template_resolve` resolves the URL, param keys and values (enabled or disabled), header
  keys and values, auth credentials, raw bodies, form fields and multipart text fields in
  one pass. Secret values become `********`; missing tokens stay as written and are
  reported. Values inserted from the environment are never rescanned.
- `http_send` resolves the request with the active or overridden environment before
  building it, returns `INVALID_INPUT` with sorted names when variables are missing, and
  never starts a request in that case. The open workspace root is passed to the HTTP
  builder, so binary bodies and multipart file paths work when a request provides a valid
  workspace-relative path.
- `codegen_snippet` mirrors the HTTP builder: raw query appending, API-key placement,
  explicit `Authorization` precedence, auto content types, form encoding and Bearer/Basic
  headers. It supports cURL, Python and JavaScript, redacts secret values and literal
  credentials by default, and rejects binary bodies and multipart file parts.
- The UI adds the sidebar selector, the environment manager (public and secret editors,
  conflict banner, create/delete, `Ctrl+S`, dirty-switch guard) and read-only preview and
  snippet dialogs. Snippets render with CodeMirror syntax highlighting for cURL/shell,
  Python and JavaScript. A modal guard keeps request hotkeys from firing behind dialogs.

## Phase 4 mock, load test and settings behaviour

- Mock routes live in `.ferroapi/mocks/<name>.ferro-mock.json`, are capped at 1 MiB and
  use the same canonical, atomic, unknown-field-preserving storage as requests. Create
  never overwrites, save compares the load-time BLAKE3 hash unless forced, and delete
  moves the file to the Recycle Bin. If the server is running, create, save and delete
  reload the compiled routes; a failed reload keeps the old routes.
- Routes match on method and path. Literal segments match exactly, `:param` segments match
  one non-empty segment, exact paths beat parameterised paths and ties break on display
  name. Disabled routes never serve. A match applies `delayMs`, sends the configured
  headers and body, and adds `text/plain; charset=utf-8` when a non-empty body has no
  configured `Content-Type`. Misses return a JSON `404` naming the method and path.
- The mock server is implemented directly on tokio HTTP/1.1 with one request per
  connection, so the backend needs no new crates. It binds `settings.mockHost` and
  `settings.mockPort`, defaults to loopback, starts idempotently, and stops on workspace
  open, restore and close as well as on demand. Invalid route files make start fail
  without binding; reload is all-or-nothing.
- The in-memory log keeps the newest 200 entries, newest first. The log and request count
  reset on every start and on stop, and `mock_clear_log` empties them while running. The
  UI polls `mock_status` and `mock_log`; the folder and settings file are not watched.
- Load tests validate the request and resolve templates and the environment in Rust
  before any run starts. Binary bodies and multipart file parts are rejected. At most four
  runs are active; each run uses bounded concurrency, streams throttled `progress` events
  through a `Channel`, and finishes with one `done` event. Cancellation stops new requests
  while in-flight requests complete.
- Latency is measured to response headers; percentiles use nearest-rank on sorted
  samples. Every HTTP status counts as succeeded, while transport errors and timeouts are
  grouped by code and message. Load tests never touch the response cache or viewer, and
  secret values never appear in events.
- Settings live in the OS app-config directory as canonical `settings.json` (16 KiB cap,
  unknown fields preserved). They store the mock bind address and port plus load-test
  defaults, apply to the next server start, and report malformed files with only a line
  and column.
- The UI adds the sidebar mock panel, the mock manager (list, editor, conflict banner,
  start/stop/reload, delete), a polling request-log dialog, a settings dialog and a
  load-test dialog opened from the request toolbar.

## Phase 4 known limitations

- The mock server is HTTP/1.1 only and closes each connection after one response, so it
  is not a keep-alive or TLS endpoint. HTTPS/TLS, WebSockets and proxy recording are out
  of scope.
- Matching ignores query strings, request bodies and request headers. Paths support only
  literal segments and single-segment `:param` placeholders; there are no wildcards,
  globs, regexes or optional segments.
- `.ferroapi/mocks/` and `settings.json` are not watched. External edits appear after a
  reload, the next start or the next refresh. The server never auto-starts and has no
  per-workspace settings.
- The request log is memory-only and is discarded on stop and start. Only the newest 200
  entries are available and there is no export.
- Load tests reject binary bodies and multipart file parts, never distribute across
  machines, and do not save reports or draw charts. A maximum of four runs can be active.
- Installers are unsigned and there is no auto-update or crash reporting, per the Phase 4
  non-goals.

## Phase 3 known limitations

- `.ferroapi/environments/` is not watched. External edits appear after a refresh, the
  next load or the next send.
- `defaultEnvironment` has no UI; edit `.ferroapi/workspace.json` to change it.
- There is no per-request environment override in the UI, no environment folders or
  ordering, and no environment rename action.
- Snippets do not support binary bodies or multipart file parts, and the editor keeps
  those controls disabled.
- The environment manager edits one environment at a time; switching with unsaved edits
  asks for confirmation and discards them.

## Phase 2 known limitations

- Identity is the workspace-relative path. If a file is renamed outside the app while a
  tab is open, the tab behaves as if the old file was deleted (banner plus `NOT_FOUND`
  on save); reopen the renamed file in a new tab.
- Empty folders are not part of the tree (per contract). A folder created with New
  folder stays selected so a new request can be created inside it, but it only appears
  in the tree after it contains a request.
- Switching tabs clears the response viewer; responses are active-tab scoped.
- The tree has no rename, move or drag-and-drop actions in Phase 2; use Explorer or Git.
- Removing any non-hidden file can trigger one harmless tree rescan, because a removed
  path cannot be classified as a file or a folder.
- Symlink creation tests are skipped when Windows Developer Mode or policy denies it;
  the path guard itself always rejects symlink components.
- The workspace display name can only be changed by editing `.ferroapi/workspace.json`;
  there is no workspace rename UI yet.

## Phase 1 known limitations

- A response larger than the 64 MiB cache capacity is previewed but immediately evicted;
  `http_response_chunk` and `http_response_save` then return `NOT_FOUND`. Streaming large
  bodies to a temp file is the planned fix.
- An explicit enabled `Authorization` header suppresses the whole auth tab, including an
  API-key header with a different name. This is intentional Phase 3 behaviour and is
  mirrored by snippet generation.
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
