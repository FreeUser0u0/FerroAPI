# FerroAPI MCP Contract

This document defines the public contract of `ferro mcp`, the stdio Model Context Protocol
server. It reuses the workspace, request and environment formats from the
[IPC contract](ipc-contract.md), [workspace contract](workspace-contract.md) and
[environment contract](environment-contract.md) and the report schema from the
[CLI contract](cli-contract.md). Changing methods, tool schemas, error codes, limits or
protocol revisions requires updating this document, the implementation and the integration
tests together.

## Goal

`ferro mcp` lets an MCP host inspect a FerroAPI workspace and optionally run one saved
request file. It is designed for coding agents and desktop MCP hosts: deterministic tool
order, closed schemas, sanitized inspection views, bounded outputs and explicit
annotations for the one tool that sends real network traffic.

`ferro mcp` never modifies the workspace: it does not create `.ferroapi/`, write files or
start a watcher. With `--read-only`, `request_run` is hidden and rejected, so the session
cannot send network traffic at all.

## Command

```
ferro mcp [--workspace <DIR>] [--read-only]
```

| Flag / argument     | Meaning                                                     |
| ------------------- | ----------------------------------------------------------- |
| `--workspace <DIR>` | Explicit workspace folder. Overrides marker discovery       |
| `--read-only`       | Expose inspection tools only; hide and reject `request_run` |

`--help` and `--version` print to stdout and exit `0`. Missing or unknown arguments print
usage to stderr and exit `2`.

### Workspace discovery

1. An explicit `--workspace <DIR>` wins. The folder is canonicalized and must exist.
2. Otherwise walk from the current folder up to the nearest ancestor containing a regular
   `.ferroapi/workspace.json` marker. Malformed or unsafe metadata on the walk is a setup
   error (`PARSE` or `PATH_NOT_ALLOWED`), not a fallback.
3. There is no current-folder fallback. Without an explicit folder or marker, `ferro mcp`
   writes nothing to stdout, prints `error [NO_WORKSPACE]: ...` to stderr and exits `2`.

The workspace is reopened at its root for the session, so every tool path is resolved from
the workspace root regardless of the folder where `ferro mcp` was started. The workspace
display name is `workspace.json.name` (trimmed) when present, otherwise the folder name.
The desktop app's remembered active environment is never consulted.

Setup errors before the server loop starts (discovery or workspace open failures) exit
`2` with human-readable text on stderr. Failures while serving (stdin/stdout I/O or
runtime startup) exit `3`.

## Transport and framing

- Messages are newline-delimited JSON-RPC 2.0 objects on stdin and stdout.
- Every response is one compact JSON object (no pretty printing, no embedded newlines),
  encoded as UTF-8, followed by a single `\n` and flushed immediately.
- stdout carries protocol messages only. Diagnostics never go to stdout.
- Blank and whitespace-only lines are ignored. Both `\n` and `\r\n` line endings are
  accepted.
- End of input exits `0` after all earlier messages have been answered.
- The maximum input line size is 1 MiB (`1048576` bytes, excluding the line ending). An
  oversized line is discarded in full and answered with a `-32600` error (`id: null`,
  message `Request exceeds the maximum message size`); the server then continues reading.
- Invalid UTF-8 is answered with `-32700` (`id: null`, message `Message is not valid UTF-8`).
- Invalid JSON is answered with `-32700` (`id: null`, message `Invalid JSON`).
- Invalid JSON-RPC shapes (non-object message, `jsonrpc` not `"2.0"`, missing or non-string
  `method`, `id` that is not a string or integer) are answered with `-32600`. The id is
  echoed when it is a valid id, otherwise `null`.
- A message without `id` is a notification. Notifications are never answered, including
  `notifications/initialized` and unknown notification methods.
- `params`, when present, must be a JSON object; otherwise the response is `-32602`.

## Protocol eras

The server supports both the legacy initialization-based revisions and the modern stateless
revision. Era selection is per request.

### Legacy era

- Supported revisions: `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`.
- `initialize` requires a string `protocolVersion`. A supported value is mirrored in the
  result; any other value (including `2026-07-28`) falls back to `2025-11-25`.
- `initialize` result: `protocolVersion`, `capabilities` (`{"tools": {}}`), `serverInfo`
  (`{name: "ferro", version}`), and `instructions`. Legacy results never contain
  `resultType` or `_meta`.
- Before a successful `initialize`, every request except `initialize` and `ping` fails
  with `-32002` (`Server not initialized`), including unknown methods.
- `ping` is allowed before initialization and returns `{}`.
- `notifications/initialized` is accepted silently.
- After initialization: `tools/list` and `tools/call` are served; unknown methods return
  `-32601`.
- `tools/list` accepts an optional `params` object with an optional string `cursor`
  (ignored; the full list is returned) and an optional `_meta` object. Unexpected
  parameters return `-32602`.
- `tools/call` requires a `params` object with `name` and optional `arguments`/`_meta`.
  Unexpected parameters return `-32602`.

### Modern era (`2026-07-28`)

A request is modern when `params._meta` contains the key
`io.modelcontextprotocol/protocolVersion`. The request is stateless: it does not establish
a legacy session, and a modern request before legacy `initialize` does not allow later
legacy requests to skip initialization.

- `params._meta` must also contain `io.modelcontextprotocol/clientCapabilities`, and it
  must be an object. Missing or wrong-typed metadata returns `-32602`.
- A `protocolVersion` other than `2026-07-28` returns `-32022` with message
  `Unsupported protocol version` and data
  `{"supported": ["2026-07-28"], "requested": "<requested>"}`.
- Supported modern methods: `server/discover`, `ping`, `tools/list`, `tools/call`. Unknown
  methods return `-32601`.
- `server/discover` requires `params` containing only `_meta`. Its result contains
  `supportedVersions: ["2026-07-28"]`, `capabilities: {"tools": {}}`, `instructions`,
  `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`.
- Every modern result carries `resultType: "complete"` and
  `_meta["io.modelcontextprotocol/serverInfo"] = {"name": "ferro", "version": "<version>"}`.
- Modern `ping` returns a complete result containing only `resultType` and `_meta`.
- Modern `tools/list` and `tools/call` require `params` with `_meta` and reject unexpected
  parameters; `server/discover` rejects parameters other than `_meta`.

## Tools

`tools/list` always returns the same deterministic order:

| Order | Name                | Read-only annotations                                                                          |
| ----- | ------------------- | ---------------------------------------------------------------------------------------------- |
| 1     | `workspace_tree`    | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` |
| 2     | `request_get`       | same as `workspace_tree`                                                                       |
| 3     | `environments_list` | same as `workspace_tree`                                                                       |
| 4     | `request_run`       | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: true` |

Every tool has a non-empty `title` and `description`, and a closed `inputSchema`:
`type: "object"`, `additionalProperties: false`, no `$schema`. `request_run` is omitted
from `tools/list` under `--read-only`, and calling it returns `-32602` with message
`Unknown tool: request_run`.

### Tool result envelope

Every successful tool call returns:

```json
{
  "content": [{ "type": "text", "text": "<compact JSON of structuredContent>" }],
  "structuredContent": { "...": "..." },
  "isError": false
}
```

- `content[0].text` is the compact JSON encoding of `structuredContent`; parsing it yields
  a value equal to `structuredContent`.
- `isError` is `true` for tool failures and for `request_run` reports with `ok: false`.
- Legacy tool results have no `resultType` or `_meta`; modern tool results carry both as
  described above.

**Shape errors** are JSON-RPC `-32602` responses (no tool result): unknown tool names,
missing required arguments, extra arguments, wrong argument types, unexpected `tools/list`
or `tools/call` parameters, and `request_run` under `--read-only`.

**Semantic and I/O failures** are tool results with `isError: true` whose
`structuredContent` is an error report:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "PATH_NOT_ALLOWED",
    "message": "...",
    "detail": "...",
    "path": "..."
  }
}
```

`detail` and `path` are omitted when absent. Error `message`, `detail` and `path` scrub
the absolute workspace root (native, canonical and forward-slash forms) to
`<workspace>` so responses never expose local absolute paths.

### `workspace_tree`

Arguments: none (`{}` or omitted). Returns:

```json
{
  "schemaVersion": 1,
  "workspace": "Example API",
  "requestCount": 2,
  "nodes": [
    {
      "path": "requests",
      "name": "requests",
      "kind": "folder",
      "children": [{ "path": "requests/list.ferro.json", "name": "list", "kind": "request" }]
    },
    { "path": "health.ferro.json", "name": "health", "kind": "request" }
  ],
  "truncated": false
}
```

- `nodes` uses the workspace tree order: folders before requests at each level, each sorted
  case-insensitively by display name. Request names drop the `.ferro.json` suffix.
- `children` is omitted for empty folders and requests.
- At most 2000 nodes are returned; `truncated` is `true` when nodes were dropped.
  `requestCount` is always the full workspace request count.
- No absolute root path is returned.

### `request_get`

Arguments: `{ "path": "<workspace-relative .ferro.json path>" }` (required; extra arguments
are `-32602`). Returns a sanitized view:

```json
{
  "schemaVersion": 1,
  "path": "requests/user.ferro.json",
  "name": "user",
  "method": "POST",
  "transport": "http",
  "url": "{{baseUrl}}/users/{{id}}",
  "description": "Fetch a user",
  "settings": { "timeoutMs": 2500, "followRedirects": false },
  "auth": { "type": "bearer" },
  "params": [{ "key": "expand", "enabled": true }],
  "headers": [{ "key": "X-Custom", "enabled": true }],
  "body": { "type": "json", "byteLength": 26 }
}
```

- `url` is the raw template, unresolved, with literal URL userinfo removed: scheme,
  host/templates, path, query and fragment are kept verbatim. `description`,
  `settings.timeoutMs` and `settings.followRedirects` are omitted when absent in the
  file. Because query strings, fragments and descriptions are returned verbatim, never
  store literal secrets there.
- `auth` is `{ "type": "none" | "bearer" | "basic" | "apiKey" }`; API-key auth adds
  `"in": "header" | "query"`. Credentials are never returned, including literal URL
  userinfo stripped from `url` above.
- `params` and `headers` contain only `key` and `enabled`; values are never returned.
- `body` is metadata only: `{ "type": "none" | "json" | "text" | "xml" | "graphql" | "formUrlEncoded" | "multipart" | "binary" }`
  plus type-specific fields: `byteLength` for text and GraphQL bodies, `variablesByteLength`
  and `hasOperationName` for GraphQL bodies, `fieldCount` and `enabledCount` for form and
  multipart bodies, `kinds: { "text": n, "file": n }` for multipart, and `hasFile` for
  binary bodies. Raw content and file paths are never returned. For GraphQL bodies,
  `byteLength` is the UTF-8 byte length of the query, `variablesByteLength` is the byte
  length of the variables string, and `hasOperationName` is `true` only when the operation
  name is non-blank; query, variables and operation name text are never returned.
- Paths must pass the workspace guard and name a regular `.ferro.json` file. `..`, absolute
  paths, hidden paths such as `.ferroapi/workspace.json`, folders and other files fail
  with `PATH_NOT_ALLOWED`; missing requests fail with `NOT_FOUND`.

### `environments_list`

Arguments: none (`{}` or omitted). Returns:

```json
{
  "schemaVersion": 1,
  "environments": [
    { "name": "dev", "valueCount": 2, "secretCount": 2 },
    { "name": "staging", "valueCount": 1, "secretCount": 1 }
  ],
  "defaultEnvironment": "dev"
}
```

- Environments are listed case-insensitively by name.
- `valueCount` and `secretCount` count all entries in the public and secret files,
  including disabled ones. `defaultEnvironment` is the tracked default or `null`.
- Environment values, keys and secret contents are never returned.

### `request_run`

Arguments:

```json
{
  "path": "requests/user.ferro.json",
  "environment": "dev",
  "variables": { "id": "42" }
}
```

- `path` (required string): workspace-relative `.ferro.json` request file. It is validated
  with the same guard and rules as `request_get`; failures are tool errors (`isError: true`)
  with `PATH_NOT_ALLOWED` or `NOT_FOUND`.
- `environment` (optional string or `null`): environment name. Omitted or `null` uses the
  tracked `workspace.json.defaultEnvironment` when it exists. An explicit missing
  environment is a tool error with `NOT_FOUND`.
- `variables` (optional object mapping strings to strings): variable overrides applied
  after environment values. At most 64 entries, each value at most 64 KiB (`65536` bytes),
  and each key must match the template variable grammar. Violations are tool errors with
  `INVALID_INPUT` and never reach the network.
- The description states that requests can perform external side effects and change
  remote state, and that host approval is expected. Arguments cannot define ad-hoc URLs,
  headers or raw requests; only a saved request file can be run.
- Runs exactly one request (folders are rejected by the path guard). Fail-fast is not
  applicable. The result is the shared run report schema (see the CLI contract):
  `schemaVersion: 1`, `ok`, `workspace`, `environment`, `summary` (`total: 1`), and
  `results[0]` with `path`, optional `name`, `ok`, optional `request` summary, optional
  `response` and optional `error`.
- `isError` equals `!report.ok`. An HTTP status `>= 400` yields `ok: false` and
  `isError: true` while still including the full `response` and no `error` field. Transport,
  parse, missing-variable, unsupported-transport and limit failures yield `ok: false`,
  `isError: true` and an item `error`.
- GraphQL bodies are resolved and executed the same way as the desktop app and CLI: the
  payload is validated before network access and sent as compact `application/json` with
  stable key order (`query`, optional `operationName`, `variables`). Invalid or non-object
  variables and empty queries are item errors with `INVALID_INPUT` and never echo variable
  values; no request is sent.
- Secret redaction, report fields and response previews follow the CLI contract:
  `Set-Cookie`/`Set-Cookie2` are omitted, binary previews are base64 after redaction,
  and `size.headersBytes` covers the reported headers. Reports never modify the workspace.

## Limits

| Limit                            | MCP value                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Response body                    | 5 MiB (`5242880` bytes); larger fails the item (`RESPONSE_TOO_LARGE`, detail `Limit: 5242880 bytes`) |
| Body preview                     | 32 KiB (`32768` bytes); binary previews use base64 after redaction                                   |
| Request hard duration            | 30 s per exchange (also capped by `settings.timeoutMs` / 30 s default)                               |
| Attachments                      | 25 MiB per enabled file attachment; validated before network access                                  |
| Input message line               | 1 MiB (`1048576` bytes); larger lines are discarded with `-32600`                                    |
| `workspace_tree` nodes           | 2000 nodes; `truncated` reports dropped nodes                                                        |
| `request_run` variable overrides | 64 entries, 64 KiB per value                                                                         |
| Request file size                | 4 MiB (storage limit)                                                                                |

## Read-only guarantee

`ferro mcp` opens the workspace read-only and never creates or modifies workspace files,
metadata, environment files or `.ferroapi/`. Inspection tools only read files.
`request_run` sends the saved request's HTTP traffic and writes nothing; with
`--read-only` it is not exposed at all.

## Non-goals

- MCP resources, prompts, sampling, roots, elicitation or subscriptions; the server
  advertises only the `tools` capability.
- Batch JSON-RPC arrays or server-to-client requests.
- Running folders, WebSocket/SSE requests or multiple requests in one tool call.
- Writing workspace files, environments, reports or logs.
- Network transports other than stdio.

## Agent plugin package

`plugins/ferroapi/` wraps this server with a default read-only stdio configuration, a
reusable agent skill and example transcripts. `pnpm plugin:validate` checks the package
structure without network access; `pnpm plugin:smoke` launches `ferro mcp --read-only`
against a disposable temp workspace, verifies the inspection-only tool list and confirms
`request_run` is hidden and rejected with `-32602`. The package uses the same workspace
boundary, redaction and GUI-only streaming limits documented above.
