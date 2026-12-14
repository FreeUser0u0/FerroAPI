# FerroAPI IPC Contract (Phase 1)

Frozen at Gate 0. Command names, argument names and field names in this document are the
public contract between `src/lib/tauri/` and `src-tauri/src/commands/`. Changing them
requires updating both sides and this document in the same change.

## Conventions

- Command names are `snake_case`. Rust arguments are `snake_case`; Tauri maps them to
  `camelCase` for JavaScript, so the UI passes `requestId`, `destPath`, and so on.
- JSON keys are `camelCase`, including inside tagged unions.
- Commands return `Result<T, FerroError>`. A failure rejects the promise with the error
  object; `invokeCommand()` in `src/lib/tauri/client.ts` converts it to `IpcError`.
- Paths on the wire are UTF-8 strings. Workspace-relative paths use `/` on every OS.
- Bodies never cross IPC as one large string: metadata carries a bounded preview and the
  rest is read in chunks.

## Commands

| Command                 | JavaScript arguments                                    | Resolves to                                 |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------- |
| `http_send`             | `{ input: SendRequestInput }`                           | `HttpResponseMeta`                          |
| `http_cancel`           | `{ requestId: string }`                                 | `boolean` (whether a request was in flight) |
| `http_response_chunk`   | `{ requestId: string, offset: number, length: number }` | `BodyChunk`                                 |
| `http_response_save`    | `{ requestId: string, destPath: string }`               | `SavedResponse`                             |
| `http_response_release` | `{ requestId: string }`                                 | `null`                                      |

Only `src/lib/tauri/http.ts` may call these commands.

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
    | 'IO'
    | 'PARSE'
    | 'INTERNAL'
  message: string
  detail?: string
  path?: string
}
```

Codes are stable and safe for the UI to branch on. `message` is user-facing and short;
`detail` carries the technical cause. Secrets (tokens, cookies, passwords, auth headers)
must never appear in either field or in the logs.

`NOT_FOUND` means the response cache has no entry for that `requestId` (it was released,
evicted by the LRU cap, or never existed). The UI should treat it as "response expired,
send again".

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
