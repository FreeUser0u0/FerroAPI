# FerroAPI Architecture

This document records the decisions that the implementation must follow. If code and
this document disagree, stop and resolve the difference before continuing.

## Layers

```
React UI (src/)            ferro CLI / MCP host (stdio)
    │ typed invoke(),          │ CLI args, JSON-RPC 2.0
    │ Channels, Events         │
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

| Module     | Responsibility                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `error`    | `FerroError` with stable codes, serialized to the UI                                                                           |
| `state`    | `AppState`: workspace, HTTP client, response cache, in-flight map, mock, load test, stream registry, import cache              |
| `models`   | Serde models shared by storage and IPC. Wire format is camelCase                                                               |
| `commands` | Thin `#[tauri::command]` adapters. No business logic                                                                           |
| `http`     | reqwest client, request building, cancellation, response cache, body streaming                                                 |
| `storage`  | Path guard, workspace lifecycle, tree scan, atomic writes, watcher, environments, mocks, settings, entry operations            |
| `template` | Parse and resolve `{{var}}`, report missing and used variables                                                                 |
| `graphql`  | Validate GraphQL bodies and build compact JSON payloads shared by sending and snippets                                         |
| `codegen`  | cURL, Python and JavaScript snippet generation                                                                                 |
| `mock`     | Hand-written tokio HTTP/1.1 mock server, route matching, hot reload, request log                                               |
| `loadtest` | Bounded concurrency, latency percentiles, cancellation, progress channel                                                       |
| `stream`   | WebSocket and SSE connection lifecycles, SSE parser, event batching, connection registry                                       |
| `import`   | Postman, Insomnia, Bruno, OpenAPI/Swagger and cURL parsers, CLI Ferro export/import-dir helper, preview cache, workspace apply |
| `headless` | Shared read-only workspace context, template/environment resolution, HTTP runner, report schema and redactor                   |
| `cli`      | `ferro` argument parsing, workspace discovery, exit codes, human and JSON output routing                                       |
| `mcp`      | Stdio JSON-RPC 2.0 framing, legacy/modern MCP eras, tool schemas, sanitized inspection and guarded `request_run`               |

The `ferro` binary entry point is `src-tauri/src/bin/ferro.rs`; it calls
`ferro_api_lib::cli::run_from_env()` and exits with the returned code.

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
- Desktop response metadata, headers, URLs and body previews/cache are redacted at the Rust
  IPC boundary with the shared `Redactor`, and `Set-Cookie`/`Set-Cookie2` headers are omitted
  from response and stream header views. The in-memory cookie jar captures raw cookies from
  the final response only, marks cookies without `Domain` as host-only, and rejects
  public-suffix `Domain` attributes.
- Secrets are never logged, and snippets redact them by default. GraphQL validation errors
  never echo query, variables or operation name text, and MCP `request_get` returns GraphQL
  metadata only.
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
- The UI keeps `requestStore` as an active-tab facade over `tabsStore`. Each tab owns its
  `TabResponseState`; `responseStore` exposes the active tab, and previews evicted from
  the frontend budget reload through `http_response_chunk`. File tabs never
  outlive their workspace: closing a workspace closes its file tabs, and close is refused
  while a file tab is dirty.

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
  keys and values, auth credentials, raw bodies, GraphQL `query`/`variables`/`operationName`,
  form fields and multipart text fields in one pass. Secret values become `********`;
  missing tokens stay as written and are reported. Values inserted from the environment are
  never rescanned.
- `http_send` resolves the request with the active or overridden environment before
  building it, returns `INVALID_INPUT` with sorted names when variables are missing, and
  never starts a request in that case. GraphQL bodies are validated and encoded as compact
  `application/json` payloads after template resolution; empty queries and invalid or
  non-object variables return `INVALID_INPUT` before any network request without echoing
  values. The open workspace root is passed to the HTTP builder, so binary bodies and
  multipart file paths work when a request provides a valid workspace-relative path.
- `codegen_snippet` mirrors the HTTP builder: raw query appending, API-key placement,
  explicit `Authorization` precedence, auto content types, form encoding and Bearer/Basic
  headers. It supports cURL, Python and JavaScript, redacts secret values and literal
  credentials by default, emits GraphQL as the executable compact JSON payload with
  `Content-Type: application/json` (using the same validation as sending), and emits
  workspace-relative file bodies and multipart file parts with a note to run the snippet
  from the workspace root.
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
  before any run starts. Binary bodies and multipart file parts are supported by
  preloading their workspace-relative files once at start, capped at 64 MiB in total. At
  most four runs are active; each run uses bounded concurrency, streams
  throttled `progress` events through a `Channel`, and finishes with one `done` event.
  Cancellation stops new requests while in-flight requests complete.
- Latency is measured to response headers; percentiles use nearest-rank on sorted
  samples. Every HTTP status counts as succeeded, while transport errors and timeouts are
  grouped by code and message. Load tests never touch the response cache or viewer, and
  secret values never appear in events.
- Settings live in the OS app-config directory as canonical `settings.json` (16 KiB cap,
  unknown fields preserved). They store the theme, mock bind address and port plus
  load-test defaults. The theme defaults to `ferro-dark` for older settings files and is
  validated against the allowed theme list; mock changes apply to the next server start.
  Malformed files report only a line and column.
- The UI adds the sidebar mock panel, the mock manager (list, editor, conflict banner,
  start/stop/reload, delete), a polling request-log dialog, a settings dialog with theme
  preview and a load-test dialog opened from the request toolbar.

## Stage 2 live connections, importers, tree actions and file bodies

- `RequestFile.transport` is `http` (default when omitted in older files), `websocket` or
  `sse`. Rust serializes the default as `"http"`. The UI opens `http_send` only for HTTP
  requests and routes `websocket` / `sse` requests to the stream commands.
- The Rust `stream` module owns every live connection through `StreamRegistry`: at most
  16 concurrent connections, one cancellation token and one event batcher per connection,
  and registering an existing connection id cancels the previous connection. WebSocket
  handshakes use a 10 s timeout and send a ping every 30 s; WebSocket connections do not
  auto-reconnect. SSE uses a 15 s connect timeout, requires a `text/event-stream`
  response, defaults `Accept: text/event-stream` and `Cache-Control: no-cache`, sends
  `Last-Event-ID` on resume, honours server `retry` hints (capped at 30 s), and retries
  with exponential backoff (500 ms doubling, capped at 30 s) up to 10 attempts. Auto
  reconnect is on by default for SSE; `stream_set_auto_reconnect` flips a shared
  `AtomicBool` for an open connection, and the loop re-checks it after the backoff sleep
  before retrying.
- Both transports resolve templates and the environment in Rust with actual secret values
  before connecting; secrets never appear in events. Outgoing WebSocket messages support
  text and base64 binary payloads. Incoming messages carry bounded previews (64 KiB text,
  48 KiB binary, base64-encoded) with a `truncated` flag and byte count.
- Events are emitted on `stream:event` as `StreamBatch` envelopes keyed by `connectionId`.
  The batcher flushes at most 64 events or every 50 ms to keep IPC bounded. The SSE parser
  caps lines at 512 KiB and one event's accumulated data at 1 MiB. Closing a tab, deleting
  a file or folder whose path contains the tab, `workspace_close` and `workspace_restore`
  cancel matching connections or all connections.
- The frontend keeps live state per tab in `streamStore` (at most 400 log entries per
  tab) and drives commands through `streamController`. The Stream panel handles connect,
  disconnect, manual reconnect, auto-reconnect toggle for SSE, text/binary sends and log
  clearing.
- `import` parses Postman collections and environments (including GraphQL bodies), Insomnia
  v4 JSON or YAML exports, Bruno `.bru` files and collection folders, OpenAPI 3 / Swagger 2
  JSON or YAML (via `yaml_serde`) and cURL commands. Source text is capped at 20 MiB per
  file or pasted text (cURL commands at 1 MiB); a Bruno collection folder is capped at 20 MiB total text, 5000
  visited entries and 32 folder levels. Postman, Insomnia, Bruno and OpenAPI produce at
  most 2000 requests each, and unsupported constructs produce warnings instead of failing
  the preview. Insomnia exports join request groups into folders, rewrite `{{ _.name }}`
  templates to `{{name}}`, map `application/graphql` / `application/graphql+json` bodies to
  native GraphQL and import environment `data` as public values. Bruno collections read
  `bruno.json` (name and `ignore`), inherit headers and auth from `collection.bru` and
  `folder.bru`, skip hidden, ignored, `node_modules` and symlink entries, resolve
  `environments/*.bru` `extends` chains across the collection, import `vars:secret` keys as
  empty secret values, map `body:graphql` + `body:graphql:vars` to native GraphQL, and warn
  on unsupported methods/auth, skipped binary file bodies and multipart file parts that
  need a workspace file. Parsing never touches the workspace. Previews are cached in memory
  for 15 minutes, at most 8 plans at a time, and returned with an `importId` and a display
  tree.
- `import_apply` consumes the cached plan under the workspace lock. The destination must
  be the workspace root (empty string) or an existing workspace folder; missing folders
  are created through the guard. Requests are written as canonical, atomically created
  `.ferro.json` files capped at 4 MiB, with `skip`, `overwrite` or `rename` conflict
  policies (renames use `Name (2)`, `Name (3)`, ...). Requested environments are imported
  only when `includeEnvironments` is set: public values go to the environment file and
  secrets to `*.secrets.json` (Bruno `vars:secret` entries are stored as empty enabled
  values), using the same conflict policy and name sanitization. Per-item failures are
  collected in `result.errors` rather than aborting the run; a missing or expired preview
  returns `NOT_FOUND`. `import_cancel` drops a pending plan.
- Workspace tree actions live in `storage::entry`: `workspace_rename` keeps the request
  suffix and rejects existing target names with `CONFLICT`; `workspace_duplicate` copies a
  request or folder recursively, skipping hidden, generated and non-request files (and
  symlinks) while counting `skippedFiles`, with a 5000-file cap and auto-numbered names;
  `workspace_move` rejects moving a folder into itself or a descendant and refuses
  collisions; `entry_delete` moves entries to the Recycle Bin. All paths pass
  `WorkspaceGuard`, reuse the shared watcher suppression and emit `workspace:changed`.
  `workspace_tree` accepts `includeEmpty` (default false); the UI stores its Show empty
  folders preference in `localStorage` under `ferroapi.workspace.showEmptyFolders`.
- `workspace_relativize` validates a file picked in the native dialog through the guard
  and returns `{ relative, name, size, mime }`. Binary request bodies and multipart file
  fields store workspace-relative paths only. Sends resolve and open the file through the
  guard, reject non-regular files and files larger than 1 GiB, and stream the body from
  disk without reading it all into memory; text-only multipart forms do not require a
  workspace, while file bodies without one fail. Load tests preload referenced files once
  into shared memory (64 MiB total cap) and return `NO_WORKSPACE` without an open
  workspace. Snippets emit workspace-relative file paths with a run-from-root note.
- The frontend keeps each tab's response state (`meta`, `loading`, `error`, active view
  tab, view mode, `bodyEvicted`) in `tabsStore`. Previews count against a 16 MiB budget;
  when exceeded, the oldest inactive previews are dropped and marked `bodyEvicted`.
  Selecting an affected tab shows Reload preview, which re-reads the preview through
  `http_response_chunk` while the backend's 64 MiB LRU cache still has the entry.
- The UI adds the import dialog (paste cURL or choose a file, preview tree, destination
  picker, conflict policy, environment toggle, apply and open first request), tree
  actions (rename, duplicate, move dialog, delete confirmation, Show empty folders) and
  the Body editor binary/multipart file controls.

## Stage 2 known limitations

- Live connection logs are memory-only: each tab keeps the newest 400 events, and text
  and binary previews are truncated to 64 KiB and 48 KiB. There is no log export.
- WebSocket connections require a manual reconnect; SSE auto-reconnect stops after 10
  attempts. Connections close when their tab, workspace or app closes; there is no proxy
  configuration, TLS client-certificate UI or connection sharing across tabs.
- Importers map requests and environments only. Postman scripts, tests, pre-request scripts
  and collection variables are not executed; Insomnia and Bruno scripts and tests are not
  executed. Unsupported OpenAPI, Postman, Insomnia and Bruno features are skipped or
  reported as warnings; Bruno multipart file parts are imported disabled without a workspace
  file, binary file bodies are skipped, and a single `.bru` environment with `extends` is
  imported without inheritance until the whole collection is imported. Imports do not
  create mocks, load tests or settings.
- Import previews expire after 15 minutes and at most 8 are cached; applying an expired
  preview requires a new preview. Conflict resolution is chosen once per apply run.
- Tree actions have no drag-and-drop and never prompt to overwrite a name collision; the
  move dialog offers folder destinations and excludes the moved folder and its
  descendants. Duplicate skips non-request files and hidden entries.
- Binary and multipart file bodies must reference files inside the open workspace and are
  not previewed in the editor. Renaming or deleting a referenced file does not update
  saved requests. Load tests cap preloaded referenced files at 64 MiB in total.
- Frontend preview eviction is memory-only; reloading an evicted preview fails if the
  backend 64 MiB LRU cache has also dropped the response, in which case the request must
  be sent again.

## Stage 4 CLI, headless runner and MCP server

- `headless` is the shared execution layer for `ferro run` and `ferro mcp`. It opens a
  `WorkspaceContext` without creating `.ferroapi/`, writing files or starting a watcher.
  Discovery order is explicit `--workspace`, then the nearest ancestor
  `.ferroapi/workspace.json` marker, then (CLI only) the current folder. Marker discovery
  keeps relative targets relative to the starting folder; explicit workspaces and MCP
  resolve from the workspace root. The desktop app's remembered active environment is
  never consulted: only an explicit environment or the tracked `defaultEnvironment`
  applies.
- `run_target` executes one request file or a folder of requests sequentially in
  workspace-tree order (folders before requests, case-insensitive by display name) and
  supports `--fail-fast`. Setup problems (arguments, workspace, target, environment)
  return `SetupError` and stop before any request runs; request problems (parse, missing
  variables, invalid GraphQL bodies, unsupported transport, network, limits, HTTP `>= 400`)
  become per-item failures inside the report. Headless runs support HTTP only; WebSocket
  and SSE items fail with `INVALID_INPUT`. GraphQL bodies are validated and sent through the
  same shared payload builder as the desktop app, so invalid variables or an empty query
  become `INVALID_INPUT` item failures without network traffic.
- Reports use `schemaVersion: 1` with camelCase fields: workspace, environment, summary,
  per-item `path`/`name`/`ok`/`request`/`response`/`error`. Bodies are capped at the
  configured limit, previews are bounded, and binary previews are base64 of the bounded
  redacted bytes. Response `Set-Cookie`/`Set-Cookie2` headers are omitted and
  `size.headersBytes` covers the reported headers after filtering/redaction. The CLI uses
  10 MiB response and 256 KiB preview limits, no extra duration or attachment cap. MCP
  `request_run` uses 5 MiB response, 32 KiB preview, a 30 s hard exchange timeout, 25 MiB
  per attachment, and 64 variable overrides of at most 64 KiB each.
- `Redactor` replaces known secrets in one longest-first pass without rescanning
  replacements. Sources are enabled secret environment values, request auth credentials
  (Bearer token, Basic password and `user:pass` forms, API-key value), enabled
  `Authorization` headers and literal URL userinfo (raw and percent-decoded username and
  password, `user:pass` and base64 forms). It applies to CLI response `finalUrl`, headers
  (after dropping `Set-Cookie`/`Set-Cookie2`), `contentType`, UTF-8 and binary body
  previews (binary previews are rebuilt from redacted raw bytes before base64 encoding)
  and item error fields; request summaries expose only method and redacted URL. The same
  helpers sanitize desktop `HttpResponseMeta`, cached body bytes, stream `StreamOpened`
  metadata/errors/close reasons and omit `Set-Cookie`/`Set-Cookie2`. Actual credentials
  are still sent to the server, including URL userinfo sent as Basic auth.
- The `cli` module implements `ferro run`, `ferro import`, `ferro export`, `ferro schema`
  and `ferro mcp` with clap. Exit codes are `0` success, `1` item failure, `2`
  setup/usage error and `3` internal/output failure. JSON reports are always plain pretty
  JSON on stdout; setup errors with `--json` print an `ErrorReport` to stdout, otherwise
  errors go to stderr. Colors are used only when the stream is a terminal and `NO_COLOR`
  is unset.
- `ferro import` previews read-only by default and parses the same Postman, Insomnia,
  Bruno, OpenAPI/Swagger and cURL sources as the desktop importer, plus CLI-only Ferro
  export directories. `--apply` uses the shared apply logic without a watcher or marker
  creation; per-item failures stay in `result.errors` and exit `1`. `ferro export` writes
  a deterministic canonical mirror (requests plus public environments, never secrets) to
  an absolute destination outside the workspace. `ferro schema` prints a deterministic
  JSON command/report document. See [the CLI contract](cli-contract.md).
- `mcp` serves newline-delimited JSON-RPC 2.0 on stdio: compact single-line responses
  with LF and flush per message, EOF exits `0`, blank lines ignored, 1 MiB line cap with
  discard and `-32600` response, `-32700` for invalid JSON or UTF-8, and no responses to
  notifications. The server supports the legacy `initialize` revisions `2024-11-05`
  through `2025-11-25` (unknown versions fall back to `2025-11-25`, pre-init requests
  return `-32002`, legacy `ping` returns `{}`) and the modern stateless `2026-07-28` era
  selected by `params._meta` (`resultType: "complete"`, `_meta` serverInfo,
  `server/discover`, `-32022` for unsupported versions).
- MCP tools are `workspace_tree`, `request_get`, `environments_list` and `request_run`
  in fixed order, with closed schemas and read-only/destructive annotations. Inspection
  views omit auth, header/query values, body content and environment values (literal URL
  userinfo is stripped from `request_get` URLs while scheme, host/templates, path, query
  and fragment stay verbatim), cap the tree at 2000 nodes, scrub absolute workspace roots
  to `<workspace>` and reject paths outside the workspace. For GraphQL bodies,
  `request_get` returns only `type: "graphql"` with `byteLength`, `variablesByteLength` and
  `hasOperationName`, and never returns query, variables or operation name text. Shape
  errors are JSON-RPC `-32602`; semantic/IO failures are `isError: true` tool results
  carrying `{schemaVersion, ok, error}`. `request_run` runs one request file and sets
  `isError = !report.ok`, executing GraphQL bodies with the same pre-network validation
  and redaction as the CLI. `--read-only` hides `request_run` and rejects calls to it with
  `-32602`.

## Stage 4 known limitations

- Headless runs support HTTP only. WebSocket and SSE request files fail as item failures
  with `INVALID_INPUT`; P4 live streaming is not available in the CLI.
- `ferro run` executes sequentially; there is no parallel mode, report file output, load
  testing or mock serving in the CLI. `ferro export` produces only the canonical
  plain-text mirror and never exports secrets.
- MCP advertises only the `tools` capability; resources, prompts, sampling, elicitation
  and batch JSON-RPC are not supported. Tool calls are processed one line at a time.
- `ferro mcp` uses an in-memory workspace context for the session; external file edits
  are picked up on the next inspection or run, and there is no filesystem watcher.
- `request_run` is limited to one saved request file per call and cannot define ad-hoc
  URLs, headers or raw requests.

## GraphQL requests and additional importers

- `RequestBody::Graphql { query, variables, operation_name }` is tagged `"type": "graphql"`
  on disk. `query` and `variables` default to `""` and are always serialized;
  `operationName` defaults to `""` and is omitted when empty. The body editor exposes the
  query, a variables JSON text area and an optional operation name.
- The `graphql` module validates and encodes the payload for `http_send`, `ferro run`,
  `ferro mcp request_run` and `codegen_snippet`. Template resolution covers the query,
  variables and operation name. Empty queries and invalid or non-object variables return
  `INVALID_INPUT` before any network request and never echo payload contents. Valid payloads
  are compact JSON with stable key order (`query`, optional trimmed `operationName`,
  `variables`) and `Content-Type: application/json`.
- `ferro mcp request_get` returns GraphQL metadata only: `type: "graphql"`, `byteLength`,
  `variablesByteLength` and `hasOperationName`; it never returns query, variables or
  operation name text.
- Insomnia v4 exports (JSON or YAML) and Bruno collections (folder or single `.bru` file)
  import through the shared preview/apply pipeline. Insomnia maps request groups to folders,
  rewrites `{{ _.name }}` templates to `{{name}}`, imports environment `data` as public
  values, maps `application/graphql` / `application/graphql+json` bodies to native GraphQL
  and warns on unsupported methods/auth, cookie API keys, custom bearer prefixes, multipart
  file parts imported disabled, folder cycles and deep folders. Bruno inherits collection/folder headers and
  auth, reads `bruno.json` name/ignore, imports request/environment `.bru` files and
  `environments/*.bru` (resolving `extends` across a collection and importing `vars:secret`
  keys as empty secret values), maps `body:graphql` + `body:graphql:vars` to native GraphQL,
  and warns on unsupported methods/auth, skipped binary file bodies, unresolved/cyclic
  inheritance and multipart file parts imported disabled until a workspace file is attached.
  A single `.bru` environment with `extends` warns that inheritance is only resolved for
  whole collections. Limits: 20 MiB source per file or pasted text (cURL commands at 1 MiB;
  20 MiB total text for a Bruno folder), 2000 requests, 32 levels, and 5000 visited entries
  for Bruno.
- Postman collections map `graphql` body mode to native GraphQL; empty query, variables and
  operation name produce `body: none`. GraphQL support is payload encoding only: there is no
  schema validation, introspection or autocomplete.

## Stage 3 themes, icons and interface polish

- The theme catalog lives in `src/lib/themes.ts` and `src/types/settings.ts`: Ferro Dark
  (default), Ferro Light, Dracula, Nord, Tokyo Night, GitHub Dark, GitHub Light and
  Catppuccin Mocha. `src/index.css` defines every semantic token with `@theme static`
  (Ferro Dark fallback) and overrides the full set inside `[data-theme='...']` blocks, so
  Tailwind utilities, CodeMirror chrome/syntax colors and Sonner toast variables all follow
  the active theme. `src/stores/themeStore.ts` applies `data-theme`, the `.dark` class,
  `color-scheme` and the Sonner appearance mode.
- `AppSettings.theme` defaults to `ferro-dark`, is persisted in machine-local
  `settings.json` and is validated against the allowed list in Rust; settings files without
  the field load as Ferro Dark. `main.tsx` loads settings at startup so the saved theme is
  applied on launch. The Settings dialog previews a selection immediately, restores the
  saved theme on Cancel/Escape/backdrop and persists it on Save; Restore defaults previews
  Ferro Dark.
- `src/lib/fileIcons.ts` classifies workspace entries, MIME/content types, body types and
  import formats into 25 icon ids. `.ferro.json` requests, `workspace.json`, environment
  files, `*.secrets.json`, extensions, folders and binary fallbacks have distinct rules.
  `src/components/ui/FileTypeIcon.tsx` renders original 16px inline SVGs inspired by the
  Material Icon Theme, decorative by default and optionally labelled. Icons are used in
  the workspace tree, tabs, import preview, body editor, response body and status row.
- Interface polish aligns the sidebar header with the tab strip, separates sidebar
  sections, simplifies the status bar, unifies request/response/stream headers and action
  buttons with focus-visible rings, and gives the shared modal and form controls consistent
  radii, spacing and scrolling. Existing accessible names and behaviors are preserved.

## Stage 3 known limitations

- Themes are visual-only; there is no custom palette editor or theme import/export. Adding
  a theme requires updating the TypeScript ids and swatch metadata, the CSS token block and
  the Rust allowlist together.
- The theme is a machine-local preference, not a per-workspace setting.
- File and data-type icons are chosen by name, extension and MIME heuristics; an unknown
  binary or extension uses the generic file icon.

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
- Load tests accept binary bodies and multipart file parts by preloading workspace files
  once at start (64 MiB total cap), never distribute across machines, and do not save
  reports or draw charts. A maximum of four runs can be active.
- NSIS and MSI installers exist but are unsigned, and there is no auto-update, updater
  plugin or crash reporting. Code signing and release publishing are deferred.

## Phase 3 known limitations

- `.ferroapi/environments/` is not watched. External edits appear after a refresh, the
  next load or the next send.
- `defaultEnvironment` has no UI; edit `.ferroapi/workspace.json` to change it.
- There is no per-request environment override in the UI, no environment folders or
  ordering, and no environment rename action.
- Snippets support workspace-relative file bodies and multipart file paths; they embed
  the relative path and a run-from-root note rather than the file contents, and reject
  absolute, drive-letter, `.`/`..` or empty paths.
- The environment manager edits one environment at a time; switching with unsaved edits
  asks for confirmation and discards them.

## Phase 2 known limitations

- Identity is the workspace-relative path. If a file is renamed outside the app while a
  tab is open, the tab behaves as if the old file was deleted (banner plus `NOT_FOUND`
  on save); reopen the renamed file in a new tab.
- A folder created with New folder stays selected so a new request can be created inside
  it; when Show empty folders is off it only appears in the tree after it contains a
  request.
- The response viewer now keeps per-tab results in memory (see the IPC contract limits).
- The tree supports rename, duplicate, move via a folder dialog and delete to the Recycle
  Bin; there is no drag-and-drop and no overwrite prompt on name collisions.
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

## Windows packaging

- `src-tauri/tauri.conf.json` pins the Windows package: product name `FerroAPI`, identifier
  `dev.ferroapi.desktop`, main binary `FerroAPI.exe`, version parity with `package.json` and
  `src-tauri/Cargo.toml`, and bundle targets `nsis` and `msi`. `staticVCRuntime` links the
  C++ runtime statically.
- Tauri builds two executables from the same Rust crate: the GUI (`FerroAPI.exe`) and the
  `ferro` CLI (`src-tauri/src/bin/ferro.rs`). The GUI embeds the frontend; the CLI is the
  headless runner and MCP server described above. Both are portable.
- The NSIS installer is per-user (`%LOCALAPPDATA%\FerroAPI`, HKCU Add/Remove Programs and
  install-location keys). The MSI installer is per-machine (`%ProgramFiles%\FerroAPI`, HKLM
  Add/Remove Programs) and needs elevation. The WiX upgrade code is pinned so MSI upgrades
  replace the previous install.
- Both installers embed the WebView2 bootstrapper and run it silently when the runtime is
  missing. A portable `FerroAPI.exe` still needs the WebView2 Runtime on the machine; the
  CLI does not.
- `src-tauri/windows/nsis/cleanup.nsh` runs after NSIS uninstall and only removes the HKCU
  install-location key, pruning the empty vendor key. It skips update mode, never removes
  app data or workspaces, and is not involved in MSI uninstall. App data stays in
  `%APPDATA%\dev.ferroapi.desktop` and `%LOCALAPPDATA%\dev.ferroapi.desktop`; only the
  NSIS opt-in "Delete the application data" path removes it.
- `scripts/windows/verify-package.mjs` checks config invariants, version parity, expected
  artifacts, the CLI `--version` output and the absence of updater dependencies or `.sig`
  files. `scripts/windows/smoke-installer.mjs` runs the installer lifecycle with a sentinel
  workspace and reports exit codes `0` (pass), `1` (failure or precondition), `2` (usage)
  and `3` (skipped). MSI lifecycle checks require an elevated PowerShell.
- Code signing, the updater plugin and release publishing are intentionally deferred. The
  installers are unsigned, so Windows may show an unknown-publisher or SmartScreen warning.

## Roadmap

| Phase   | Scope                                                                       |
| ------- | --------------------------------------------------------------------------- |
| 0       | Scaffold, Tauri shell, tooling, CI-quality baseline                         |
| 1       | Request builder, Rust HTTP executor, response viewer                        |
| 2       | Git-native workspaces, file tree, save conflicts, file watching             |
| 3       | Environments, template preview, auth helpers, code snippets                 |
| 4       | Mock server, load tester, settings, packaging                               |
| Stage 2 | Live WebSocket/SSE, importers, tree actions, per-tab responses, file bodies |
| Stage 3 | Multi-theme engine, Material-style file/data icons, UI/UX polish            |
| Stage 4 | `ferro` CLI runner, shared headless layer, stdio MCP server                 |

## Quality loop

Every implementation packet follows: **PLAN → CODE → REVIEW → TEST → DEBUG**, and does
not finish until its checks pass. The Lead re-runs the checks independently before
approving the packet.
