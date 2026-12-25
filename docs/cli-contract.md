# FerroAPI CLI Contract

This document defines the public contract of the `ferro` binary. It shares the workspace,
request and environment formats from the Phase 2 and Phase 3 contracts; changing command
names, flags, exit codes, report fields or limits requires updating this document, the
implementation and the integration tests together.

## Goal

`ferro run` executes one request file or a folder of request files from a workspace and
prints a report. `ferro import` previews or applies imports from Postman, Insomnia, Bruno,
OpenAPI/Swagger, cURL and Ferro export folders. `ferro export` writes a canonical
plain-text mirror of the workspace outside the workspace, and `ferro schema` prints a
deterministic command and report schema document. The CLI is designed for scripts, CI and
coding agents: deterministic ordering, bounded output, machine-readable JSON and
predictable exit codes.

`ferro run`, `ferro import` preview and `ferro export` are read-only toward the workspace;
only an explicit `ferro import --apply` writes into it.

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
ferro import <SOURCE> [--workspace <DIR>] [--destination <DIR>]
                      [--policy skip|overwrite|rename] [--apply]
                      [--include-environments] [--json]
ferro export --destination <DIR> [--workspace <DIR>] [--json]
ferro schema [--json]
ferro mcp [--workspace <DIR>] [--read-only]
```

| Flag / argument          | Meaning                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `TARGET`                 | Request file or folder to run. `.` or the workspace root runs every request in the workspace                        |
| `SOURCE`                 | (`import`) Import file or folder. Relative paths resolve from the current folder                                    |
| `--workspace <DIR>`      | Explicit workspace folder. Overrides marker discovery                                                               |
| `--env <NAME>`           | Environment to use. Overrides the tracked default                                                                   |
| `--var <KEY=VALUE>`      | Variable override; repeatable. The first `=` splits key and value; empty values are allowed                         |
| `--destination <DIR>`    | (`import`) Existing workspace-relative destination folder. (`export`) Absolute folder outside the workspace         |
| `--policy <POLICY>`      | (`import`) Conflict policy for existing requests and environments: `skip`, `overwrite` or `rename` (default `skip`) |
| `--apply`                | (`import`) Write the plan into the workspace. Without it the import is a read-only preview                          |
| `--include-environments` | (`import`) Also create or update environments from the source                                                       |
| `--json`                 | Print one pretty JSON report to stdout; never emits ANSI or stderr text for setup errors                            |
| `--fail-fast`            | (`run`) Stop scheduling requests after the first failed item                                                        |
| `--read-only`            | (`mcp` only) expose inspection tools only; hide and reject `request_run`                                            |

`--help` and `--version` print to stdout and exit `0`. Missing or unknown arguments and
other clap usage errors print usage text to stderr and exit `2`.

## Workspace discovery

Resolution order:

1. An explicit `--workspace <DIR>` wins. The folder is canonicalized and must exist.
2. Otherwise walk from the current folder up to the nearest ancestor containing a regular
   `.ferroapi/workspace.json` marker. Malformed or unsafe metadata found on the walk is a
   setup error (`PARSE` or `PATH_NOT_ALLOWED`), not a fallback.
3. `ferro run`, `ferro import` and `ferro export`: without a marker, the current folder is
   used as a workspace (`CwdFallback`). `ferro mcp` does not fall back; without an explicit
   folder or marker it exits `2` with `NO_WORKSPACE` on stderr and writes nothing to
   stdout. `ferro schema` needs no workspace and reads none.

Opening or discovering a workspace is read-only. It never creates `.ferroapi/`, never
writes `workspace.json` or environment files and never starts a file watcher. The display
name is `workspace.json.name` (trimmed) when present, otherwise the folder name. The
desktop app's remembered active environment is never consulted.

When discovery used a marker, relative `run` targets resolve from the current folder
inside the workspace (for example, `req.ferro.json` from `<root>/api/v1` is
`api/v1/req.ferro.json`). With an explicit `--workspace`, relative `run` targets resolve
from the workspace root. `ferro import` always resolves a relative `SOURCE` from the
current folder; its `--destination` is always workspace-relative. `ferro export` requires
an absolute `--destination` outside the workspace.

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

## Import command

`ferro import <SOURCE>` parses an import source into a plan. **It previews by default and
writes nothing** to the workspace; it never creates `.ferroapi/`, metadata or environment
files. `--apply` is required to write the plan.

Supported sources:

- Postman collections and environments;
- Insomnia v4 JSON or YAML exports;
- Bruno `.bru` requests and collection folders;
- OpenAPI 3 and Swagger 2 JSON or YAML documents;
- cURL command files or text;
- Ferro export directories produced by `ferro export`. A directory with `.ferroapi/` or
  at least one `.ferro.json` request is parsed as a Ferro export and reported with
  `format: "ferro"`; other directories use the Bruno collection parser.

Import fidelity:

- OpenAPI 3 splits the first server URL into an origin `baseUrl` environment value and a
  request URL that keeps the server path prefix (for example
  `{{baseUrl}}/v1/users/{{id}}` with `baseUrl = https://api.example.test`).
- Swagger 2 keeps `{scheme}://{host}{basePath}` in `baseUrl` and does not repeat `basePath`
  in the request URL.
- Explicit `Content-Type` headers are preserved for OpenAPI, Postman, Insomnia and Bruno
  requests.

Behavior of `--apply`:

- `--destination` must be an existing workspace-relative folder; the default empty value
  is the workspace root. Traversal, absolute paths, symlinks and non-folders are rejected
  with `PATH_NOT_ALLOWED` before any write.
- Request files are written as canonical `.ferro.json` (UTF-8 without BOM, LF, 2-space
  JSON, trailing newline) using `Name (2)`, `Name (3)`, ... for `rename` conflicts.
- `--policy skip` (default) leaves existing requests and environments untouched;
  `overwrite` replaces them; `rename` creates a numbered copy.
- `--include-environments` creates or updates environments from the source using the same
  conflict policy. Public values go to `.ferroapi/environments/<name>.json`; secret values
  go to `<name>.secrets.json` only when non-empty. Without this flag, environments are
  listed in the report but not written.
- `--apply` writes only the imported requests, folders and (when requested) environments.
  It never creates `.ferroapi/workspace.json`, never starts a watcher and preserves
  existing unrelated files. Importing a Ferro export writes public environments and
  creates no secrets file.
- Per-item failures (for example an invalid environment key or an existing malformed
  environment file that cannot be overwritten) leave that item untouched, append an entry
  to `result.errors`, set `ok: false` and exit `1`. Setup errors stop before any write and
  exit `2`.

JSON preview report (`--json`, default without `--apply`):

```json
{
  "schemaVersion": 1,
  "ok": true,
  "applied": false,
  "format": "postman",
  "sourceName": "Demo API",
  "requestCount": 2,
  "folderCount": 1,
  "folders": ["Users"],
  "environments": ["Demo API"],
  "warnings": []
}
```

- `format` is one of `postman`, `postmanenvironment`, `openapi`, `swagger`, `curl`,
  `insomnia`, `bruno` or the CLI-only `ferro`.
- `folders` contains source folder paths using `/` separators; `environments` contains
  names only. `warnings` entries are `{ "path": "...", "message": "..." }`.
- Preview reports have no `result` or `destination` field and never contain environment
  values or secrets.

With `--apply`, the report adds the applied fields:

```json
{
  "schemaVersion": 1,
  "ok": true,
  "applied": true,
  "format": "postman",
  "sourceName": "Demo API",
  "requestCount": 2,
  "folderCount": 1,
  "folders": ["Users"],
  "environments": ["Demo API"],
  "warnings": [],
  "policy": "skip",
  "includeEnvironments": true,
  "result": {
    "created": 3,
    "overwritten": 0,
    "skipped": 0,
    "environments": ["Demo API"],
    "errors": [],
    "firstRequest": "Users/Ping.ferro.json"
  }
}
```

`result` is camelCase `ImportResult`; `created`/`overwritten`/`skipped` count requests and
environments, `firstRequest` is omitted when no request was written, and `errors` entries
are `{ "path": "...", "message": "..." }`.

Human mode prints source, format, counts, folders, environment names and warnings. A
preview ends with `Preview only`; an apply report shows `Created:`, `Overwritten:`,
`Skipped:`, optional environment names and first request, per-item errors and
`Result: OK` or `Result: Failed`.

## Export command

`ferro export --workspace <WS> --destination <ABS_DIR>` reads the workspace through the
read-only workspace context and writes a canonical plain-text mirror:

- every request `.ferro.json` at its workspace-relative path;
- every public environment file at `.ferroapi/environments/<name>.json`.

The export never includes `workspace.json`, `.secrets.json` files, secret values or
unrelated workspace files; public environments are read directly so secret files are
never opened. Output files are canonical UTF-8 without BOM, LF, 2-space JSON with a
trailing newline, with no generated IDs or timestamps. The same workspace produces
byte-identical exports. Files are written atomically; existing target files under the
destination are replaced and unrelated destination files are not deleted.

`--destination` must be an absolute path outside the workspace. Relative paths, `..`
segments, symlinks, non-folders, the workspace root and any path inside the workspace
(including `.ferroapi/...`) are rejected with `PATH_NOT_ALLOWED` and exit `2`; destination
validation happens before any write. Missing destination folders are created under an
existing parent. The workspace is never modified.

JSON report (`--json`):

```json
{
  "schemaVersion": 1,
  "ok": true,
  "workspace": "Example API",
  "requestCount": 2,
  "folderCount": 1,
  "environments": ["dev"],
  "secretsIncluded": false,
  "files": [".ferroapi/environments/dev.json", "Create.ferro.json", "Users/List.ferro.json"]
}
```

- `files` lists exported files as sorted destination-relative `/` paths.
- `environments` lists public environment names; `secretsIncluded` is always `false`.
- Human mode prints `Workspace:`, `Destination:`, `Requests:`, `Folders:`,
  `Environments:`, `Secrets: not included` and `Files:`.

An exported directory can be imported back with
`ferro import <export-dir> --apply --include-environments`. Requests and public
environments round-trip canonically and no secrets file is created; a second import with
the default `skip` policy reports all items skipped and changes no bytes.

## Schema command

`ferro schema` and `ferro schema --json` print the same deterministic pretty JSON document
to stdout (2-space indent, one trailing newline, no ANSI, empty stderr) and exit `0`.
Writing the document is the only work; no workspace is opened.

```json
{
  "schemaVersion": 1,
  "tool": "ferro",
  "version": "0.1.0",
  "commands": [
    {
      "name": "run",
      "usage": "ferro run <TARGET> [--workspace DIR] [--env NAME] [--var KEY=VALUE]... [--json] [--fail-fast]",
      "description": "Run one request file or a folder of requests"
    }
  ],
  "schemas": [{ "name": "runReport", "schemaVersion": 1 }]
}
```

- `version` matches the binary package version.
- `commands` is in fixed order: `run`, `import`, `export`, `schema`, `mcp`, each with
  `name`, `usage` and `description`.
- `schemas` is in fixed order and uses `{ "name", "schemaVersion" }` entries:
  `runReport`, `importPreview`, `importApplyReport`, `exportReport`, `errorReport`.

## Exit codes

| Code | Meaning                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------- |
| `0`  | The command completed successfully (`run`: every item succeeded; `import`: preview or clean apply)   |
| `1`  | The command completed with item failures (`run` request failure or `import --apply` `result.errors`) |
| `2`  | Setup or usage error before work could complete (arguments, workspace, target, source, destination)  |
| `3`  | Internal failure or failure to write output                                                          |

## Setup errors versus item failures

**Setup errors** stop before any request runs or any import/export write and exit `2`:

- clap usage errors (always plain stderr text with usage);
- malformed `--var` entries (`INVALID_INPUT`);
- workspace open/discovery/metadata problems (`NOT_FOUND`, `PARSE`, `PATH_NOT_ALLOWED`,
  `NO_WORKSPACE`, `IO`);
- invalid, missing, escaping or non-request targets, or a folder with no requests;
- a missing explicit environment (`NOT_FOUND`);
- an invalid response size limit;
- `import`: a missing source (`NOT_FOUND`), a malformed, unsupported or oversized source
  (`PARSE`, `INVALID_INPUT`), or an invalid, missing, absolute or escaping destination
  (`PATH_NOT_ALLOWED`, `NOT_FOUND`);
- `export`: a relative, escaping, symlinked, non-folder or in-workspace destination
  (`PATH_NOT_ALLOWED`), or an unreadable workspace request/environment.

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

**Item failures** are recorded inside the report and the process exits `1`:

- `ferro run` continues with the next item unless `--fail-fast` is set:
  - request load or JSON parse failures (`PARSE`, `IO`, `PATH_NOT_ALLOWED`);
  - missing environment variables (`INVALID_INPUT`, message `Missing environment variables`,
    sorted names in `detail`);
  - WebSocket and SSE transports (`INVALID_INPUT`; headless runs are HTTP-only);
  - request building, URL, auth, attachment and network failures (`INVALID_URL`, `CONNECT`,
    `DNS`, `TLS`, `TIMEOUT`, `REDIRECT`, `DECODE`, `REQUEST`, ...);
  - response bodies larger than the 10 MiB cap (`RESPONSE_TOO_LARGE`);
  - HTTP responses with status `>= 400`. These are item failures but still include the
    full `response` object and have no `error` field.
- `ferro import --apply` continues with the remaining items and records each failure in
  `result.errors`; the report has `ok: false` and exits `1`.

With `--fail-fast`, the `run` report contains only the items executed up to and including
the first failure, and `summary` counts only those items.

## Run JSON report (`--json`)

`ferro run --json` prints exactly one pretty-printed JSON document (2-space indent, one
trailing newline) to stdout. stdout never contains ANSI escapes or log lines. On success
or item failure stderr is empty. Field names are camelCase. Import and export have their
own JSON reports, documented above.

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
- `response.headers` omits `Set-Cookie` and `Set-Cookie2`; remaining header names and
  values are redacted. `response.size.headersBytes` is the sum of name and value byte
  lengths of those reported headers.
- `response.body.kind` is `text`, `binary` or `empty`; `encoding` is `utf8` or `base64`.
  `preview` is bounded to the preview limit; `previewTruncated` and `totalBytes` describe
  the body. `size.bodyBytes` equals `body.totalBytes`. For binary bodies, `preview` is
  base64 of the bounded raw bytes after known-secret redaction; `totalBytes` stays the
  full wire body length.
- `response.redacted` is true when at least one response field was redacted or a
  `Set-Cookie`/`Set-Cookie2` header was omitted.
- `error` is `{ code, message, detail?, path? }`; `detail` and `path` are omitted when
  absent.

## Run human output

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

| Limit                   | CLI value                                                            |
| ----------------------- | -------------------------------------------------------------------- |
| Response body           | 10 MiB (`10485760` bytes); larger fails the item                     |
| Body preview            | 256 KiB (`262144` bytes); binary previews use base64 after redaction |
| Request duration        | No extra hard cap; request `settings.timeoutMs` applies              |
| Default request timeout | 30 s when `settings.timeoutMs` is omitted                            |
| Maximum request timeout | 600 s (`600000` ms)                                                  |
| Attachments             | No headless cap; HTTP client guard is 1 GiB per file                 |
| Request file size       | 4 MiB (Phase 2 storage limit)                                        |
| Environment file size   | 1 MiB (Phase 3 storage limit)                                        |
| Redirects               | Up to 10 when following is enabled                                   |
| Import source file      | 20 MiB (`20971520` bytes)                                            |
| Import requests         | Up to 2000 requests per parsed source                                |
| Ferro export directory  | Up to 2000 requests and 1000 environments on import                  |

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
`Set-Cookie` and `Set-Cookie2` response headers are always removed before a report is
built (and set `response.redacted` to true). For binary response bodies, known secrets are
redacted in the raw bytes before the bounded preview is base64-encoded, so the encoded
preview never contains a known secret. `size.headersBytes` is calculated from the
reported headers after filtering and redaction.
The report never includes request header values, auth values or full request bodies.
Actual credentials are still sent to the target server. The integration tests
`cli_url_userinfo_credentials_are_redacted` and
`cli_strips_set_cookie_headers_and_redacts_binary_previews` cover URL userinfo, cookie
filtering and binary preview redaction.

Import preview/apply reports list environment names and item paths/messages only and never
include environment values or secrets. `ferro export` never opens `.secrets.json` files
and never writes secrets to its destination.

## Read-only guarantee

`ferro run`, `ferro import` preview (and any rejected or failed setup), `ferro export`,
`ferro schema` and workspace discovery never create or modify workspace files, metadata,
environment files or `.ferroapi/`. For `ferro run` the only external effect is the HTTP
traffic the user asked for. `ferro export` writes only to the explicitly requested
destination outside the workspace. `ferro import --apply` is the only CLI path that writes
inside the workspace, and only when explicitly requested; it writes imported items without
creating workspace metadata or a watcher.

## Non-goals

- Running WebSocket or SSE transports in the headless CLI (they fail as `INVALID_INPUT`
  item failures; P4 live connections remain GUI-only).
- Writing run reports to files, load testing, mock serving or interactive prompts.
- Parallel request execution; items run sequentially in deterministic order.
- Reading the desktop app's remembered active environment or app-local settings.
- Exporting secrets, archives, or files other than the canonical plain-text mirror; MCP
  mutation tools.
