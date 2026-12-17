# FerroAPI CLI Contract (Stage 4)

This document defines the public contract of the `ferro` binary. It shares the workspace,
request and environment formats from the Phase 2 and Phase 3 contracts; changing command
names, flags, exit codes, report fields or limits requires updating this document, the
implementation and the integration tests together.

## Goal

`ferro run` executes one request file or a folder of request files from a workspace and
prints a report. It is designed for scripts, CI and coding agents: deterministic ordering,
bounded output, machine-readable JSON and predictable exit codes. It is strictly
read-only with respect to the workspace.

`ferro mcp` serves the Model Context Protocol over stdio; see
[the MCP contract](mcp-contract.md).

## Binary

```powershell
cargo build --manifest-path src-tauri/Cargo.toml --bin ferro
.\src-tauri\target\debug\ferro.exe --help
```

The binary entry point is `src-tauri/src/bin/ferro.rs`; it calls
`ferro_api_lib::cli::run_from_env()` and exits with the returned code.

## Commands

```
ferro run <TARGET> [--workspace <DIR>] [--env <NAME>] [--var <KEY=VALUE>]...
                   [--json] [--fail-fast]
ferro mcp [--workspace <DIR>] [--read-only]
```

| Flag / argument     | Meaning                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `TARGET`            | Request file or folder to run. `.` or the workspace root runs every request in the workspace |
| `--workspace <DIR>` | Explicit workspace folder. Overrides marker discovery                                        |
| `--env <NAME>`      | Environment to use. Overrides the tracked default                                            |
| `--var <KEY=VALUE>` | Variable override; repeatable. The first `=` splits key and value; empty values are allowed  |
| `--json`            | Print one pretty JSON report to stdout; never emits ANSI or stderr text for setup errors     |
| `--fail-fast`       | Stop scheduling requests after the first failed item                                         |
| `--read-only`       | (`mcp` only) expose inspection tools only; hide and reject `request_run`                     |

`--help` and `--version` print to stdout and exit `0`. Missing or unknown arguments and
other clap usage errors print usage text to stderr and exit `2`.

## Workspace discovery

Resolution order:

1. An explicit `--workspace <DIR>` wins. The folder is canonicalized and must exist.
2. Otherwise walk from the current folder up to the nearest ancestor containing a regular
   `.ferroapi/workspace.json` marker. Malformed or unsafe metadata found on the walk is a
   setup error (`PARSE` or `PATH_NOT_ALLOWED`), not a fallback.
3. `ferro run` only: without a marker, the current folder is used as a workspace
   (`CwdFallback`). `ferro mcp` does not fall back; without an explicit folder or marker it
   exits `2` with `NO_WORKSPACE` on stderr and writes nothing to stdout.

Opening or discovering a workspace is read-only. It never creates `.ferroapi/`, never
writes `workspace.json` or environment files and never starts a file watcher. The display
name is `workspace.json.name` (trimmed) when present, otherwise the folder name. The
desktop app's remembered active environment is never consulted.

When discovery used a marker, relative targets resolve from the current folder inside the
workspace (for example, `req.ferro.json` from `<root>/api/v1` is
`api/v1/req.ferro.json`). With an explicit `--workspace`, relative targets resolve from
the workspace root.

## Target resolution

- Paths use workspace-relative `/` segments or an absolute path inside the workspace.
- `..` is normalized for relative targets and rejected if it escapes the workspace;
  absolute targets must not contain `..`, symlinks, or paths outside the root.
- Hidden entries such as `.ferroapi/` and non-request files are rejected with
  `PATH_NOT_ALLOWED`. Only files ending in `.ferro.json` are requests.
- A folder target runs every request under it in workspace-tree order: folders before
  requests at each level, each sorted case-insensitively by display name. Hidden entries,
  `.git`, `node_modules`, `target` and `dist` are skipped.
- An empty folder or a folder with no requests is a setup error (`NOT_FOUND`).

## Environments and overrides

- `--env <NAME>` selects an environment. A missing explicit environment is a setup error
  (`NOT_FOUND`). Matching is case-insensitive; the report uses the canonical file name.
- Without `--env`, the tracked `workspace.json.defaultEnvironment` is used only when that
  environment exists; otherwise no environment is selected.
- Enabled public and secret values are merged using the Phase 3 rules (secrets after
  public values, last enabled value wins). Secret values are never printed.
- `--var KEY=VALUE` overrides apply after environment values, in argument order, so the
  last value for a key wins. Names must match the template variable grammar. Overriding an
  existing secret keeps it secret; a new override is public.

## Exit codes

| Code | Meaning                                                                                    |
| ---- | ------------------------------------------------------------------------------------------ |
| `0`  | The run completed and every request item succeeded (`ok: true`)                            |
| `1`  | The run completed and at least one request item failed, including HTTP status `>= 400`     |
| `2`  | Setup or usage error before a report could be produced (arguments, workspace, target, env) |
| `3`  | Internal failure or failure to write output                                                |

## Setup errors versus item failures

**Setup errors** stop before any request runs and exit `2`:

- clap usage errors (always plain stderr text with usage);
- malformed `--var` entries (`INVALID_INPUT`);
- workspace open/discovery/metadata problems (`NOT_FOUND`, `PARSE`, `PATH_NOT_ALLOWED`,
  `NO_WORKSPACE`, `IO`);
- invalid, missing, escaping or non-request targets, or a folder with no requests;
- a missing explicit environment (`NOT_FOUND`);
- an invalid response size limit.

With `--json`, a setup error prints one pretty `ErrorReport` document to stdout (plain,
ANSI-free, trailing newline) and nothing to stderr:

```json
{
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "NOT_FOUND",
    "message": "Workspace entry was not found"
  }
}
```

Without `--json`, setup errors print to stderr as `error [CODE]: message`, followed by
optional `  detail: ...` and `  path: ...` lines.

**Item failures** are recorded inside the report. Execution continues with the next item
unless `--fail-fast` is set, and the process exits `1`:

- request load or JSON parse failures (`PARSE`, `IO`, `PATH_NOT_ALLOWED`);
- missing environment variables (`INVALID_INPUT`, message `Missing environment variables`,
  sorted names in `detail`);
- WebSocket and SSE transports (`INVALID_INPUT`; headless runs are HTTP-only);
- request building, URL, auth, attachment and network failures (`INVALID_URL`, `CONNECT`,
  `DNS`, `TLS`, `TIMEOUT`, `REDIRECT`, `DECODE`, `REQUEST`, ...);
- response bodies larger than the 10 MiB cap (`RESPONSE_TOO_LARGE`);
- HTTP responses with status `>= 400`. These are item failures but still include the full
  `response` object and have no `error` field.

With `--fail-fast`, the report contains only the items executed up to and including the
first failure, and `summary` counts only those items.

## JSON report (`--json`)

`ferro run --json` prints exactly one pretty-printed JSON document (2-space indent, one
trailing newline) to stdout. stdout never contains ANSI escapes or log lines. On success
or item failure stderr is empty. Field names are camelCase.

```json
{
  "schemaVersion": 1,
  "ok": true,
  "workspace": "Example API",
  "environment": "dev",
  "summary": { "total": 1, "succeeded": 1, "failed": 0 },
  "results": [
    {
      "path": "requests/list.ferro.json",
      "name": "list",
      "ok": true,
      "request": { "method": "GET", "url": "https://api.example.com/items" },
      "response": {
        "status": 200,
        "statusText": "OK",
        "httpVersion": "HTTP/1.1",
        "headers": [{ "name": "content-type", "value": "application/json" }],
        "finalUrl": "https://api.example.com/items",
        "redirected": false,
        "timing": { "ttfbMs": 4, "totalMs": 6 },
        "size": { "bodyBytes": 11, "headersBytes": 42 },
        "contentType": "application/json",
        "body": {
          "kind": "text",
          "encoding": "utf8",
          "preview": "{\"ok\":true}",
          "previewTruncated": false,
          "totalBytes": 11
        },
        "redacted": false
      }
    }
  ]
}
```

- `schemaVersion` is `1`; `ok` is true only when every executed item succeeded.
- `workspace` is the workspace display name. `environment` is the canonical environment
  name or `null`.
- `summary` always matches `results`: `total = succeeded + failed`.
- Each result has `path` (workspace-relative `/` path), optional `name`, `ok`, optional
  `request` (`method`, resolved `url` with redaction applied), optional `response`, and
  optional `error`.
- `response.body.kind` is `text`, `binary` or `empty`; `encoding` is `utf8` or `base64`.
  `preview` is bounded to the preview limit; `previewTruncated` and `totalBytes` describe
  the full body. `size.bodyBytes` equals `body.totalBytes`.
- `response.redacted` is true when at least one response field was redacted.
- `error` is `{ code, message, detail?, path? }`; `detail` and `path` are omitted when
  absent.

## Human output

Without `--json`, `ferro run` renders to stdout:

```
Workspace: Example API
Environment: dev

FAIL list (requests/list.ferro.json)
  Request: GET https://api.example.com/items
  Response: 500 Internal Server Error (HTTP/1.1)
  Redacted: yes
  Timing: 6 ms total (4 ms first byte)
  Size: 11 bytes body, 42 bytes headers
  Headers:
    content-type: text/plain
  Body: (text, 11 bytes total)
    boom

Summary: 0 succeeded, 1 failed, 1 total
Failed
```

- `PASS` or `FAIL` marks each item; `OK` or `Failed` closes the report.
- Redirected responses add `Final URL: ...`; redacted responses add `Redacted: yes`;
  truncated previews show `, truncated` in the body note and `... (preview truncated)`.
- Item errors render as `  Error [CODE]: message` with optional `Detail:` and `Path:`
  lines.
- Colors are used only when stdout/stderr is a terminal and `NO_COLOR` is not set. Piped
  output and `--json` output never contain ANSI escapes. Item failures still write to
  stdout and exit `1`; stderr stays empty.

## Limits

| Limit                   | CLI value                                               |
| ----------------------- | ------------------------------------------------------- |
| Response body           | 10 MiB (`10485760` bytes); larger fails the item        |
| Body preview            | 256 KiB (`262144` bytes); binary previews use base64    |
| Request duration        | No extra hard cap; request `settings.timeoutMs` applies |
| Default request timeout | 30 s when `settings.timeoutMs` is omitted               |
| Maximum request timeout | 600 s (`600000` ms)                                     |
| Attachments             | No headless cap; HTTP client guard is 1 GiB per file    |
| Request file size       | 4 MiB (Phase 2 storage limit)                           |
| Redirects               | Up to 10 when following is enabled                      |

## Secret redaction

Reports replace known secret values with `[REDACTED]` in one single pass, longest value
first, without rescanning replacement text:

- non-empty environment values marked secret (including overridden secrets);
- request auth credentials: Bearer token; Basic password, raw `user:pass` and its base64
  form; API-key value;
- enabled explicit `Authorization` headers: the trimmed header value, any value after the
  scheme, and for `Basic` the decoded password and decoded `user:pass`;
- literal URL userinfo (`http://user:password@host/...`): raw and percent-decoded username
  and password, `user:pass`, and the standard base64 form of the pair (raw and
  percent-decoded).

Redaction applies to the response `finalUrl`, header names and values, `contentType`, body
preview, and item error `message`/`detail`/`path`, as well as the request summary `url`.
The report never includes request header values, auth values or full request bodies.
Actual credentials are still sent to the target server. The integration test
`cli_url_userinfo_credentials_are_redacted` covers URL userinfo redaction.

## Read-only guarantee

`ferro run` and workspace discovery never create or modify workspace files, metadata,
environment files or `.ferroapi/`. The only external effect is the HTTP traffic the user
asked for.

## Non-goals

- Running WebSocket or SSE transports (they fail as item failures).
- Writing reports to files, load testing, mock serving, imports or interactive prompts.
- Parallel request execution; items run sequentially in deterministic order.
- Reading the desktop app's remembered active environment or app-local settings.
