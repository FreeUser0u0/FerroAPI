# FerroAPI IPC Contract

Introduced at Gate 0 and extended in later phases without changing frozen names. Command
names, argument names and field names in this document are the public contract between
`src/lib/tauri/` and `src-tauri/src/commands/`. Changing them requires updating both sides
and this document in the same change.

## Conventions

- Command names are `snake_case`. Rust arguments are `snake_case`; Tauri maps them to
  `camelCase` for JavaScript, so the UI passes `requestId`, `destPath`, and so on.
- JSON keys are `camelCase`, including inside tagged unions.
- Commands return `Result<T, FerroError>`. A failure rejects the promise with the error
  object; `invokeCommand()` in `src/lib/tauri/client.ts` converts it to `IpcError`.
- Paths on the wire are UTF-8 strings. Workspace-relative paths use `/` on every OS.
- Bodies never cross IPC as one large string: metadata carries a bounded preview and the
  rest is read in chunks.
- Long-running UI updates use Tauri events: `workspace:changed` with payload
  `{ paths: string[] }` and `stream:event` with a `StreamBatch` payload.

## Commands

| Command                 | JavaScript arguments                                    | Resolves to                                 |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------- |
| `http_send`             | `{ input: SendRequestInput }`                           | `HttpResponseMeta`                          |
| `http_cancel`           | `{ requestId: string }`                                 | `boolean` (whether a request was in flight) |
| `http_response_chunk`   | `{ requestId: string, offset: number, length: number }` | `BodyChunk`                                 |
| `http_response_save`    | `{ requestId: string, destPath: string }`               | `SavedResponse`                             |
| `http_response_release` | `{ requestId: string }`                                 | `null`                                      |

Only `src/lib/tauri/http.ts` may call these commands.

### Workspace tree actions and file picking (Stage 2)

| Command                | JavaScript arguments                    | Resolves to                                                      |
| ---------------------- | --------------------------------------- | ---------------------------------------------------------------- |
| `workspace_tree`       | `{ includeEmpty?: boolean }`            | `WorkspaceTree` (empty folders only when `includeEmpty` is true) |
| `workspace_rename`     | `{ path: string, name: string }`        | `EntryChange`                                                    |
| `workspace_duplicate`  | `{ path: string, name?: string }`       | `EntryChange`                                                    |
| `workspace_move`       | `{ path: string, destination: string }` | `EntryChange`                                                    |
| `workspace_relativize` | `{ path: string }`                      | `WorkspaceFileRef`                                               |
| `entry_delete`         | `{ path: string }`                      | `null`                                                           |

These commands require an open workspace (`NO_WORKSPACE`) and validate every path through
the workspace guard (`PATH_NOT_ALLOWED`). Rename and move reject an existing target name
with `CONFLICT`; move rejects a folder destination inside the moved folder. Duplicate
skips hidden, generated, symlink and non-request entries and reports that count in
`skippedFiles`.

```ts
interface EntryChange {
  from: string
  to: string
  name: string
  kind: 'folder' | 'request'
  skippedFiles: number
}

interface WorkspaceFileRef {
  relative: string
  name: string
  size: number
  mime: string
}

interface WorkspaceChangedEvent {
  /** Workspace-relative paths with `/` separators, de-duplicated. */
  paths: string[]
}
```

### Live streams (Stage 2)

| Command                     | JavaScript arguments                               | Resolves to    |
| --------------------------- | -------------------------------------------------- | -------------- |
| `stream_ws_connect`         | `{ input: StreamConnectInput }`                    | `StreamOpened` |
| `stream_ws_send`            | `{ connectionId: string, message: WsOutgoing }`    | `boolean`      |
| `stream_ws_close`           | `{ connectionId: string }`                         | `boolean`      |
| `stream_sse_connect`        | `{ input: StreamConnectInput }`                    | `StreamOpened` |
| `stream_sse_close`          | `{ connectionId: string }`                         | `boolean`      |
| `stream_set_auto_reconnect` | `{ connectionId: string, autoReconnect: boolean }` | `boolean`      |
| `stream_close_all`          | none                                               | `number`       |

```ts
type StreamKind = 'websocket' | 'sse'
type StreamStatus = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error'
type StreamDirection = 'in' | 'out'
type StreamMessageKind = 'text' | 'binary'

interface StreamConnectInput {
  connectionId: string
  request: RequestFile
  environmentOverride?: string
  /** Defaults to true when omitted. */
  autoReconnect?: boolean
}

interface StreamOpened {
  connectionId: string
  kind: StreamKind
  url: string
  status: number | null
  statusText: string | null
  headers: ResponseHeader[]
  contentType: string | null
  openedAt: number
}

interface WsOutgoing {
  kind: StreamMessageKind
  /** UTF-8 text, or base64 bytes when `kind` is `binary`. */
  data: string
  encoding: BodyEncoding
}

interface StreamMessageEvent {
  type: 'message'
  connectionId: string
  direction: StreamDirection
  kind: StreamMessageKind
  data: string
  encoding: BodyEncoding
  bytes: number
  truncated: boolean
  at: number
  event?: string
  eventId?: string
  retry?: number
}

interface StreamStatusEvent {
  type: 'status'
  connectionId: string
  status: StreamStatus
  at: number
  code?: number
  reason?: string
  message?: string
  attempt?: number
}

type StreamEventPayload = StreamMessageEvent | StreamStatusEvent

interface StreamBatch {
  connectionId: string
  events: StreamEventPayload[]
}
```

Events are delivered under `stream:event` as `StreamBatch` envelopes. Callers ignore
batches whose `connectionId` does not match their tab's connection. `stream_set_auto_reconnect`
applies only to SSE connections and changes the live retry loop for an open connection.

### Importers (Stage 2)

| Command               | JavaScript arguments              | Resolves to         |
| --------------------- | --------------------------------- | ------------------- |
| `import_preview_file` | `{ path: string }`                | `ImportPreview`     |
| `import_preview_text` | `{ text: string, kind?: string }` | `ImportPreview`     |
| `import_apply`        | `{ input: ImportApplyInput }`     | `ImportResult`      |
| `import_cancel`       | `{ importId: string }`            | `boolean`           |
| `import_destination`  | `{ path: string }`                | `ImportDestination` |

`import_preview_file` reads a native-picked file (absolute path, capped at 20 MiB) and
never writes to the workspace. `import_preview_text` detects the format automatically or
accepts `kind: 'curl'`. Preview commands return an `importId` valid for 15 minutes (at
most 8 cached plans). `import_apply` requires an open workspace; a missing or expired
`importId` returns `NOT_FOUND`, and a destination that is not an existing workspace folder
returns `PATH_NOT_ALLOWED` or `NOT_FOUND`. `import_destination` validates a native-picked
folder and returns its workspace-relative path and display name.

```ts
type ImportFormat = 'postman' | 'postmanenvironment' | 'openapi' | 'swagger' | 'curl'
type ImportConflictPolicy = 'skip' | 'overwrite' | 'rename'

interface ImportWarning {
  path: string
  message: string
}

interface ImportPreview {
  importId: string
  format: ImportFormat
  sourceName: string
  requestCount: number
  folderCount: number
  environments: string[]
  warnings: ImportWarning[]
  nodes: TreeNode[]
}

interface ImportApplyInput {
  importId: string
  /** Workspace-relative destination folder; empty is the workspace root. */
  destination: string
  policy: ImportConflictPolicy
  includeEnvironments: boolean
}

interface ImportResult {
  created: number
  overwritten: number
  skipped: number
  environments: string[]
  errors: ImportWarning[]
  firstRequest: string | null
}

interface ImportDestination {
  path: string
  name: string
}
```

## Request models

```ts
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

interface KeyValuePair {
  key: string
  value: string
  enabled: boolean
}

interface MultipartField extends KeyValuePair {
  kind: 'text' | 'file'
  filePath?: string
}

type AuthConfig =
  | { type: 'none' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apiKey'; key: string; value: string; in: 'header' | 'query' }

type RequestBody =
  | { type: 'none' }
  | { type: 'json' | 'text' | 'xml'; raw: string }
  | { type: 'formUrlEncoded'; fields: KeyValuePair[] }
  | { type: 'multipart'; fields: MultipartField[] }
  | { type: 'binary'; filePath: string }

interface RequestFile {
  version: 1
  /** Omitted in older files, which means 'http'. Rust serializes 'http' explicitly. */
  transport?: 'http' | 'websocket' | 'sse'
  method: HttpMethod
  url: string
  params: KeyValuePair[]
  headers: KeyValuePair[]
  auth: AuthConfig
  body: RequestBody
  settings?: { timeoutMs?: number; followRedirects?: boolean }
  description?: string
}

interface SendRequestInput {
  requestId: string
  request: RequestFile
  environmentOverride?: string
}
```

Serialization rules:

- `method` is an uppercase string.
- `params`, `headers` and body field lists are arrays; duplicate keys are allowed and
  order is preserved.
- Unset optional fields are **omitted**, never `null`: `settings` when empty,
  `description`, `environmentOverride`, `filePath`, and error `detail` / `path`.
- Unknown request-file fields are preserved across load/save so an older build does not
  destroy data written by a newer one (enforced in Phase 2).
- `url` is stored exactly as typed, including `{{tokens}}`, `%XX` escapes and any query
  string. Params are stored raw; the backend does not re-encode `%XX`.
- `transport` selects the UI path: `http` uses `http_send`, `websocket` uses
  `stream_ws_connect` and `sse` uses `stream_sse_connect`.
- `body.filePath` (binary) and `MultipartField.filePath` (file fields) are
  workspace-relative paths with `/` separators. The backend rejects paths outside the
  workspace, non-regular files and files larger than 1 GiB, and streams them from disk.
- `multipart` forms with only text fields do not require an open workspace; binary or
  multipart file fields require one.

## Response models

```ts
interface HttpResponseMeta {
  requestId: string
  status: number
  statusText: string
  httpVersion: string
  headers: { name: string; value: string }[]
  url: string
  finalUrl: string
  redirected: boolean
  timing: { ttfbMs: number; totalMs: number }
  size: { bodyBytes: number; headersBytes: number }
  contentType: string | null
  body: {
    kind: 'text' | 'binary' | 'empty'
    encoding: 'utf8' | 'base64'
    preview: string
    previewTruncated: boolean
    totalBytes: number
  }
  receivedAt: number
}

interface BodyChunk {
  requestId: string
  offset: number
  data: string
  encoding: 'utf8' | 'base64'
  eof: boolean
}

interface SavedResponse {
  path: string
  bytes: number
}
```

- `headers` preserves duplicates and wire order.
- `ttfbMs` is measured after response headers arrive; `totalMs` after the last body byte.
- `headersBytes` is the sum of name and value byte lengths.
- `httpVersion` is a display string such as `HTTP/1.1` or `HTTP/2.0`.
- `receivedAt` is a Unix epoch timestamp in milliseconds.
- When `body.kind` is `binary`, `preview` is base64 and the remaining bytes are fetched
  through `http_response_chunk` or saved with `http_response_save`.
- `http_response_chunk` caps `length` at 1 MiB. The caller advances `offset` by the
  decoded byte count, not the string length.
- The frontend keeps per-tab response previews in memory up to a 16 MiB budget. When the
  budget is exceeded, the oldest inactive tab previews are marked `bodyEvicted` and can
  be reloaded through `http_response_chunk` with the same `requestId`, provided the
  backend's 64 MiB LRU cache still holds the response.

## Errors

Every command failure is serialized as:

```ts
interface FerroError {
  code:
    | 'INVALID_URL'
    | 'INVALID_INPUT'
    | 'TIMEOUT'
    | 'DNS'
    | 'TLS'
    | 'CONNECT'
    | 'REQUEST'
    | 'REDIRECT'
    | 'DECODE'
    | 'RESPONSE_TOO_LARGE'
    | 'CANCELLED'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'NO_WORKSPACE'
    | 'PATH_NOT_ALLOWED'
    | 'IO'
    | 'PARSE'
    | 'INTERNAL'
  message: string
  detail?: string
  path?: string
}
```

Stable codes are safe for the UI to branch on. `message` is user-facing and short;
`detail` carries the technical cause. Secrets (tokens, cookies, passwords, auth headers)
must never appear in either field or in the logs.

`NOT_FOUND` means a requested entry does not exist: the response cache has no entry for
that `requestId` (released, evicted by the LRU cap, or never existed), a workspace file
is missing, or an import preview expired. `CONFLICT` means an on-disk hash changed since
load or a workspace/import target name already exists. `NO_WORKSPACE` means a command
needs an open workspace. `PATH_NOT_ALLOWED` means a path failed the workspace guard.

## Runtime limits

| Limit                  | Value                                   |
| ---------------------- | --------------------------------------- |
| Response preview       | 1 MiB                                   |
| Chunk read cap         | 1 MiB                                   |
| Full response body cap | 100 MiB (`RESPONSE_TOO_LARGE` above it) |
| Response cache         | 64 MiB LRU across requests              |
| Default timeout        | 30 s                                    |
| Timeout override       | clamped to 1 ms – 600 s                 |
| Redirects              | 10 max, per-request disable supported   |
| Connect timeout        | 10 s                                    |

## Stage 2 limits

| Limit                        | Value                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| Import source                | 20 MiB; pasted cURL text 1 MiB                                                     |
| Requests per Postman/OpenAPI | 2000                                                                               |
| Cached import previews       | 8 plans, 15 minutes each                                                           |
| Imported request file        | 4 MiB canonical JSON                                                               |
| Binary / multipart file body | 1 GiB per file, streamed from disk                                                 |
| Load-test preloaded files    | 64 MiB total                                                                       |
| Live connections             | 16 concurrent, one per tab                                                         |
| Stream event batching        | 64 events or 50 ms per `stream:event` batch                                        |
| Stream previews              | text 64 KiB, binary 48 KiB (base64)                                                |
| SSE parser                   | line 512 KiB, event data 1 MiB                                                     |
| SSE reconnect                | 10 attempts, 500 ms doubling backoff capped at 30 s; server `retry` capped at 30 s |
| SSE connect timeout          | 15 s                                                                               |
| WebSocket handshake / ping   | 10 s handshake timeout, 30 s ping interval                                         |
| Frontend response previews   | 16 MiB total per app; 400 stream log entries per tab                               |
| Workspace tree depth         | 32 levels                                                                          |
| Folder duplicate cap         | 5000 files per duplicate                                                           |
