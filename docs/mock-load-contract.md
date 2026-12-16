# FerroAPI Mock Server, Load Test and Settings Contract (Phase 4)

Frozen at the start of Phase 4. Command names, argument names, field names, file
formats and event shapes in this document are the public contract between the
TypeScript wrappers in `src/lib/tauri/` and the Rust commands in
`src-tauri/src/commands/`. Changing them requires updating both sides, this document and
the TypeScript types in the same change.

Phase 1 (`docs/ipc-contract.md`), Phase 2 (`docs/workspace-contract.md`) and Phase 3
(`docs/environment-contract.md`) remain in force. This document only adds mock routes,
the local mock server, the load tester and app settings.

## Goals

- Keep mock routes as small, tracked JSON files that review well in Git.
- Serve them from a local HTTP server that starts and stops on demand.
- Run bounded, cancellable load tests against any request and show live progress.
- Store machine-local preferences (mock bind address, load-test defaults) outside the
  repository.

## Mock files

Mocks live in `.ferroapi/mocks/<name>.ferro-mock.json` and are tracked in Git. The file
name is the display name. Canonical JSON follows the workspace rules: UTF-8 without BOM,
LF, 2-space indent, one trailing newline, camelCase keys, defaults written explicitly.

```json
{
  "version": 1,
  "method": "GET",
  "path": "/users/:id",
  "status": 200,
  "headers": [
    {
      "key": "Content-Type",
      "value": "application/json",
      "enabled": true
    }
  ],
  "body": "{\"id\":1,\"name\":\"Ferro\"}",
  "delayMs": 0,
  "enabled": true
}
```

Defaults when a field is missing: `version: 1`, `method: "GET"`, `path: "/"`,
`status: 200`, `headers: []`, `body: ""`, `delayMs: 0`, `enabled: true`. Unknown
top-level fields are preserved.

Validation:

- `path` starts with `/`, is at most 256 characters, and cannot contain `?` or `#`.
  A segment that starts with `:` is a single-segment parameter; the rest of the path is
  literal. At most 16 parameter segments are allowed.
- `method` is one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`.
- `status` is 100–599; `delayMs` is 0–60000; at most 100 headers.
- A header key is a valid HTTP token of 1–128 characters; a value has no CR or LF.
- `body` and the canonical file are at most 1 MiB.
- `enabled: false` routes are listed and edited but never served.

Naming follows the workspace display-name rules (1–120 characters, no leading dot, no
trailing dot or space, no path characters, no reserved device names). One trailing
`.ferro-mock.json` or `.ferro-mock` suffix is stripped before validation, so `users` and
`users.ferro-mock` both store `users.ferro-mock.json`. Names ending in `.secrets` are
rejected. Hidden files, temporary files, directories and files without the
`.ferro-mock.json` suffix are ignored by the list.

## Mock storage commands

| Command       | JavaScript arguments              | Resolves to     |
| ------------- | --------------------------------- | --------------- |
| `mock_list`   | none                              | `MockSummary[]` |
| `mock_load`   | `{ name }`                        | `LoadedMock`    |
| `mock_create` | `{ name }`                        | `LoadedMock`    |
| `mock_save`   | `{ name, mock, baseHash, force }` | `LoadedMock`    |
| `mock_delete` | `{ name }`                        | `null`          |

All five require an open workspace and return `NO_WORKSPACE` otherwise.

```ts
interface MockSummary {
  name: string
  method: HttpMethod
  path: string
  status: number
  enabled: boolean
}

interface LoadedMock {
  name: string
  hash: string // BLAKE3 hex of the file bytes
  modifiedAt: number // Unix epoch milliseconds
  mock: MockRoute
}

interface MockRoute {
  version: number
  method: HttpMethod
  path: string
  status: number
  headers: KeyValuePair[]
  body: string
  delayMs: number
  enabled: boolean
}
```

- `mock_create` creates the `mocks` folder lazily and writes a default `GET /` route with
  status 200 and an empty body. It never overwrites; an existing file returns `CONFLICT`.
- `mock_load` returns `NOT_FOUND` for a missing file, `PARSE` with a path for malformed
  JSON and `INVALID_INPUT` for an oversized file or an invalid route.
- `mock_save` compares the stored hash with `baseHash` unless `force` is set, then writes
  canonical bytes atomically and validates the route first. A stale hash returns
  `CONFLICT` ("Mock changed on disk since it was loaded") without writing.
- `mock_delete` moves the file to the OS Recycle Bin. A missing file returns
  `NOT_FOUND`.
- If the server is running, `mock_create`, `mock_save` and `mock_delete` reload the
  routes automatically after a successful write. A failed reload keeps the old routes and
  returns the error.

## Mock server commands

| Command          | JavaScript arguments | Resolves to      |
| ---------------- | -------------------- | ---------------- |
| `mock_start`     | none                 | `MockStatus`     |
| `mock_stop`      | none                 | `MockStatus`     |
| `mock_status`    | none                 | `MockStatus`     |
| `mock_reload`    | none                 | `MockStatus`     |
| `mock_log`       | none                 | `MockLogEntry[]` |
| `mock_clear_log` | none                 | `null`           |

`mock_start`, `mock_stop`, `mock_reload` and `mock_clear_log` require an open workspace.
`mock_status` and `mock_log` return the current idle state without one.

```ts
interface MockStatus {
  running: boolean
  host: string | null
  port: number | null
  routeCount: number
  requestCount: number
  startedAt: number | null // Unix epoch milliseconds
}

interface MockLogEntry {
  id: number
  timestamp: number
  method: string
  path: string
  status: number
  durationMs: number
  route: string | null // mock display name, null when nothing matched
}
```

- `mock_start` binds `settings.mockHost` and `settings.mockPort`. It is idempotent: when
  already running it returns the current status without rebinding.
- A bind failure returns `IO` with a detail and leaves the server stopped. Invalid mock
  files make `mock_start` fail with `PARSE` and leave it stopped.
- `mock_reload` re-reads every mock file and swaps the routes. On error the old routes
  stay active. It is a no-op returning the idle status when the server is stopped.
- `mock_stop` is idempotent. It cancels the listener and waits for it to finish. Closing
  or switching the workspace stops the server and clears its routes and log.
- `mock_log` returns the newest 200 entries, newest first. The log and request count reset
  on every start; `mock_clear_log` empties the log without stopping the server.
- Routes are matched by method and path. Literal segments match exactly. `:param`
  matches one non-empty segment. Exact paths win over parameterised paths; ties are
  broken by display name, case-insensitively. Disabled routes never match.
- A match responds with the stored status, the enabled headers in order and the body. If
  the body is non-empty and no `Content-Type` header is configured, the server adds
  `text/plain; charset=utf-8`. `delayMs` is applied before responding.
- No match returns `404` with `Content-Type: application/json` and the body
  `{"error":"No mock route matches <METHOD> <path>"}`.
- Only HTTP/1.1 is required. The server binds loopback unless the user selects `0.0.0.0`
  in settings.

## Load test

```ts
interface LoadTestInput {
  request: RequestFile
  environmentOverride?: string
  requests: number // 1..100000
  concurrency: number // 1..100, at most requests
  timeoutMs?: number // 1..600000, defaults to settings.loadTestTimeoutMs
  followRedirects?: boolean // defaults to true
}

interface LoadTestLatency {
  minMs: number
  p50Ms: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  meanMs: number
}

interface LoadTestResult {
  runId: string
  total: number
  completed: number
  succeeded: number // any HTTP response, including 4xx and 5xx
  failed: number // transport error or timeout
  cancelled: boolean
  durationMs: number
  requestsPerSecond: number
  latency: LoadTestLatency
  statuses: Array<{ status: number; count: number }> // sorted by status
  errors: Array<{ code: ErrorCode; message: string; count: number }> // sorted by count desc
  bytesReceived: number
}

type LoadTestEvent =
  | { type: 'progress'; completed: number; total: number; inFlight: number; elapsedMs: number }
  | { type: 'done'; result: LoadTestResult }
```

| Command           | JavaScript arguments | Resolves to         |
| ----------------- | -------------------- | ------------------- |
| `loadtest_start`  | `{ input, onEvent }` | `{ runId: string }` |
| `loadtest_cancel` | `{ runId }`          | `boolean`           |

- `loadtest_start` validates the input, resolves the environment and builds the first
  request before returning. Validation errors, missing variables (`INVALID_INPUT` with
  sorted names) and a missing explicit environment (`NOT_FOUND`) reject the command; no
  run starts.
- Binary bodies and multipart file parts return `INVALID_INPUT`; the load tester does not
  read files inside the loop.
- The command returns immediately after spawning the run. Progress and the final result
  are delivered through `onEvent`.
- Progress events are throttled: at most one every 100 ms, plus one when the run
  finishes. `inFlight` is the number of requests currently executing.
- Each response counts as succeeded regardless of status. Transport failures and
  timeouts count as failed and are grouped by error code and message.
- Latency is measured from starting the request until response headers arrive, in
  milliseconds rounded to one decimal. Percentiles use the nearest-rank method on the
  sorted completed latencies. `requestsPerSecond` is `completed / durationMs * 1000`.
- `loadtest_cancel` cancels one run and returns whether it was running. In-flight
  requests finish; no new requests start. The done event reports `cancelled: true`.
- Load tests work without a workspace (scratch request, no environment). They never use
  or modify the response cache and never touch the response viewer.
- At most four runs may be active at once; the fifth start returns `INVALID_INPUT`.
- A run is removed from the active map when it finishes or is cancelled.
- `timeoutMs` overrides the request settings timeout for the whole run.
  `followRedirects` overrides the request settings flag; when omitted it defaults to
  `true`, not to the request setting.
- Headers, auth, bodies, query parameters and templates follow the same rules as
  `http_send`. An explicit enabled `Authorization` header still suppresses the auth tab.
  Environment secret values are used for the run but never appear in events or errors.

## Settings

Settings live in the OS app-config directory as `settings.json`, never in the
repository. Canonical JSON, at most 16 KiB, unknown fields preserved.

```json
{
  "version": 1,
  "mockHost": "127.0.0.1",
  "mockPort": 8787,
  "loadTestRequests": 100,
  "loadTestConcurrency": 10,
  "loadTestTimeoutMs": 30000,
  "theme": "ferro-dark"
}
```

| Command         | JavaScript arguments | Resolves to   |
| --------------- | -------------------- | ------------- |
| `settings_get`  | none                 | `AppSettings` |
| `settings_save` | `{ settings }`       | `AppSettings` |

- A missing file returns the defaults: `127.0.0.1`, `8787`, `100`, `10`, `30000`, and
  theme `ferro-dark`. Files without `theme` also load as `ferro-dark`.
- `mockHost` is exactly `127.0.0.1` or `0.0.0.0`.
- `mockPort` is 1024–65535, `loadTestRequests` 1–100000, `loadTestConcurrency` 1–100,
  `loadTestTimeoutMs` 1–600000.
- `theme` is one of `ferro-dark`, `ferro-light`, `dracula`, `nord`, `tokyo-night`,
  `github-dark`, `github-light` or `catppuccin-mocha`.
- `settings_save` validates, writes atomically and returns the saved values. Invalid
  values return `INVALID_INPUT`.
- Malformed settings return `PARSE` with the file path.
- Settings apply to the next `mock_start`, the defaults shown in the load-test dialog and
  the UI theme. A running server keeps its bound address until it is restarted.

## Errors

No new error codes. These operations use `INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`,
`NO_WORKSPACE`, `PARSE` and `IO` as described above. Error messages and details never
contain environment values, secrets or mock response bodies.

## Limits

| Limit                 | Value          |
| --------------------- | -------------- |
| Mock file size        | 1 MiB          |
| Mock display name     | 120 characters |
| Mock path             | 256 characters |
| Mock headers          | 100            |
| Mock response body    | 1 MiB          |
| Mock delay            | 60 seconds     |
| Mock route parameters | 16             |
| Mock log entries      | 200            |
| Load test requests    | 100000         |
| Load test concurrency | 100            |
| Load test timeout     | 600000 ms      |
| Active load tests     | 4              |
| Settings file size    | 16 KiB         |

## Non-goals for Phase 4

- HTTPS/TLS mock server, WebSockets, proxy recording or response scripting.
- Matching on query strings, request bodies or headers; wildcards, globs or regex paths.
- Watching `.ferroapi/mocks/` or the settings file for external edits.
- Auto-starting the mock server; per-workspace mock server settings.
- Distributed load tests, saved reports, charts or binary/multipart file bodies.
- Installer signing, auto-updates or crash reporting.
