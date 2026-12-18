# FerroAPI

FerroAPI is a fast, fully offline, Git-friendly desktop API client — an open-source
alternative to Postman and Yaak.

Requests, environments and mock routes are plain JSON files inside your repository, so
you can review, branch and merge them like any other code. There is no database and no
cloud account.

> **Status:** v0.1.0. Requests, environments, mock routes and settings are plain files:
> tracked JSON stays in your repository, secrets and machine-local settings stay on your
> machine. FerroAPI serves mock routes from a local HTTP server, runs bounded load tests,
> streams live WebSocket and SSE connections, sends GraphQL requests, imports Postman,
> Insomnia, Bruno, OpenAPI/Swagger and cURL sources into workspace files, ships eight
> interface themes with Material-style file icons, provides the `ferro` command-line
> runner and an MCP stdio server for agents, and ships as a Windows desktop build.

## Features

- HTTP methods: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`
- Query params, headers, Bearer/Basic/API-key auth, JSON / GraphQL / form / multipart / raw
  bodies
- GraphQL requests with a query, JSON variables object and optional operation name, sent as
  a compact `application/json` payload with stable key order; empty queries and invalid or
  non-object variables fail with `INVALID_INPUT` before any network request and never echo
  variable contents
- Binary and multipart file bodies that reference workspace-relative files, streamed from
  disk (1 GiB per file cap) through the workspace path guard
- Response viewer with status, timing, size, pretty JSON and headers; each tab keeps its
  own response, and evicted large previews reload on demand
- Live WebSocket and Server-Sent Events connections with a message log, text/binary
  WebSocket frames, SSE `Last-Event-ID` resume, automatic reconnect for SSE (on by
  default, toggleable live, bounded to 10 attempts) and manual reconnect for WebSockets
- Git-native workspaces: open a folder, browse its request tree (with an optional empty
  folders toggle), edit multiple requests in tabs, save with `Ctrl+S`, resolve on-disk
  conflicts, rename, duplicate, move into another folder or delete to the Recycle Bin
- Importers: Postman collections and environments (including GraphQL bodies), Insomnia v4
  JSON or YAML exports, Bruno `.bru` request files and collection folders (inherited
  collection/folder headers and auth, environments with `extends`, secret placeholder lists
  and multipart file warnings), OpenAPI/Swagger (JSON or YAML) and cURL commands, with a
  preview before anything is written, destination choice and skip/overwrite/rename conflict
  handling
- Live file watching with debounced tree refresh and external-change banners
- Environments with `{{variable}}` interpolation across URLs, headers, auth and bodies
  including GraphQL query, variables and operation name, secret values outside Git, a
  per-machine active environment and an optional tracked default
- Read-only resolved request preview with masked secrets, plus cURL, Python and JavaScript
  snippet generation with syntax highlighting and secret redaction; GraphQL snippets emit
  the executable compact JSON payload with `Content-Type: application/json`
- Local HTTP mock server: Git-tracked `.ferro-mock.json` routes, exact and `:param` paths,
  delays, custom headers, hot reload on save, a request log and one-click start/stop
- Load tester: bounded concurrency, live progress, cancellation, latency percentiles,
  status-code counts and transport-error grouping
- Eight built-in themes (Ferro Dark default, Ferro Light, Dracula, Nord, Tokyo Night,
  GitHub Dark, GitHub Light and Catppuccin Mocha) with live preview in Settings and a
  persisted selection; surfaces, HTTP method/status colors, CodeMirror syntax highlighting
  and Sonner toasts all follow the active theme
- Material Icon Theme-inspired file and data-type icons across the workspace tree, tabs,
  import preview, body editor and response viewer
- Machine-local settings for the theme, mock bind address and load-test defaults
- `ferro run` command-line runner: runs one request file or a folder in deterministic tree
  order, supports environment selection, `--var` overrides, `--fail-fast`, plain or JSON
  reports, stable exit codes and secret redaction, executes GraphQL bodies with the same
  validation as the app, and never modifies the workspace
- `ferro mcp` Model Context Protocol server over stdio: legacy and modern (`2026-07-28`)
  protocol eras, four tools (`workspace_tree`, `request_get`, `environments_list`,
  `request_run`), sanitized read-only inspection views (GraphQL bodies return metadata
  only) and a `--read-only` mode that disables request execution
- 100% offline, no telemetry, no auto-update checks

Not yet included: installer signing, auto-updates, HTTPS mock serving and distributed
load tests (see the mock/load contract non-goals).

## Requirements

- Windows 10/11 (WebView2 is included in Windows 11)
- Node.js 22 or newer and pnpm 12 (`corepack enable` works too)
- Rust stable with the MSVC host (`x86_64-pc-windows-msvc`)
- Visual Studio Build Tools with the "Desktop development with C++" workload
- CMake is not required for this project

If you just installed Rust, open a new terminal so `cargo` is on `PATH`.

## Install

```powershell
pnpm install
```

## Run the desktop app

```powershell
pnpm tauri dev
```

The first Rust build takes several minutes.

## Run from the command line

Build the `ferro` binary once:

```powershell
cargo build --manifest-path src-tauri/Cargo.toml --bin ferro
```

Run a request file or a whole folder from a workspace:

```powershell
.\src-tauri\target\debug\ferro.exe run requests\list.ferro.json --env dev --json
.\src-tauri\target\debug\ferro.exe run . --workspace C:\Dev\api --fail-fast
```

- Workspace discovery uses `--workspace <DIR>`, otherwise the nearest ancestor with a
  `.ferroapi/workspace.json` marker, otherwise the current folder.
- `--var KEY=VALUE` overrides variables after environment values and may be repeated.
- Exit codes: `0` all requests succeeded, `1` at least one request failed (including HTTP
  status `>= 400`), `2` setup or usage error, `3` internal or output failure.
- `--json` prints one plain JSON report to stdout. Without `--json`, a readable report is
  printed with colors only on a terminal and only when `NO_COLOR` is not set.
- Limits: 10 MiB response body cap, 256 KiB body preview, HTTP-only transports. GraphQL
  request files run like other HTTP requests; invalid variables or an empty query fail the
  item with `INVALID_INPUT` before any network request. See the
  [CLI contract](docs/cli-contract.md) for the full report schema, redaction rules and
  error classification.

### MCP server

Serve the workspace to an MCP host over stdio (newline-delimited JSON-RPC 2.0):

```powershell
.\src-tauri\target\debug\ferro.exe mcp --workspace C:\Dev\api
.\src-tauri\target\debug\ferro.exe mcp --read-only
```

`ferro mcp` requires an explicit `--workspace` or a workspace marker and never falls back
to the current folder. `request_get` returns only metadata for GraphQL bodies (query and
variables byte lengths and whether an operation name is set), never the query, variables or
operation name text. `request_run` sends real network traffic and executes GraphQL requests
with the same validation and redaction as the app and `ferro run`; `--read-only` hides it
and rejects calls. See the [MCP contract](docs/mcp-contract.md) for protocol versions, tools,
schemas and limits.

## Build

```powershell
pnpm build
pnpm tauri build
```

`pnpm tauri build` produces installers under `src-tauri/target/release/bundle/`
(NSIS and MSI on Windows).

The source mark lives at `src-tauri/icons/app-icon.svg` (copied to `public/favicon.svg`
for the in-app header and favicon). Regenerate every platform icon after editing it:

```powershell
pnpm tauri icon src-tauri/icons/app-icon.svg
```

## Test and quality checks

```powershell
pnpm test:run
pnpm typecheck
pnpm lint
pnpm format:check

cargo test --manifest-path src-tauri/Cargo.toml
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

## Project structure

```
FerroAPI/
├─ src/                  React UI (components, stores, hooks, lib, types)
├─ src-tauri/            Rust core and Tauri configuration
│  └─ src/               commands, http, storage, template, graphql, codegen, mock, loadtest,
│                        stream, import, cli, headless, mcp, bin
├─ docs/                 architecture, contracts and QA reports
└─ public/               static web assets
```

## Environment variables

FerroAPI needs no `.env` file. User settings are stored in the OS app-config directory,
never in the repository.

| Variable   | Used by     | Meaning                                                       |
| ---------- | ----------- | ------------------------------------------------------------- |
| `NO_COLOR` | `ferro` CLI | When set (to any value), disables ANSI colors in human output |

## Security notes

- Search each response for the usual issues; secrets belong in `*.secrets.json`, which
  is ignored by the generated `.ferroapi/.gitignore`.
- All filesystem access goes through a Rust path guard; the webview has no filesystem
  plugin.
- The resolved-request preview masks environment secrets as `********`, including values
  inserted into GraphQL query, variables and operation name; snippets redact secrets and
  literal credentials as `<REDACTED>` by default.
- GraphQL payload validation runs before any network request: empty queries, invalid JSON
  variables and non-object variables return `INVALID_INPUT`. Error messages never echo the
  query, variables or operation name, so secret variable values cannot leak through errors.
- Imports parse in memory and write nothing until the preview is applied through the
  workspace path guard. Imported Postman environment secrets and Bruno `vars:secret` entries
  go to `*.secrets.json`; Bruno secret entries are imported with empty values and must be
  filled in before use.
- Live WebSocket and SSE connections resolve environment variables in Rust; stream events
  carry bounded previews and never log credentials.
- The mock server binds `127.0.0.1` by default. Binding `0.0.0.0` exposes the mock routes
  to your local network and is an explicit opt-in in Settings.
- Settings are machine-local and never contain environment secrets.
- `ferro run` reports redact known secret values (environment secrets, auth credentials,
  explicit `Authorization` header values and literal URL userinfo) as `[REDACTED]`; the
  JSON and human output never include request header values, auth values or full request
  bodies. Literal URL userinfo (`http://user:pass@host/`) is collected and redacted in
  reports in raw and percent-decoded username/password, `user:pass` and base64 forms.
- `ferro mcp` inspection tools never return auth values, header values, body content or
  environment values, scrub the absolute workspace root to `<workspace>` and reject paths
  outside the workspace. For GraphQL bodies, `request_get` returns only metadata
  (`byteLength`, `variablesByteLength`, `hasOperationName`); query, variables and operation
  name text are never returned. `request_get` strips literal URL userinfo from its returned
  URL view while keeping the rest verbatim. `--read-only` removes `request_run` entirely.
- `ferro run` and `ferro mcp` are read-only toward the workspace: they never create or
  modify files, metadata or `.ferroapi/`.

## Documentation

- [Architecture](docs/architecture.md)
- [IPC contract](docs/ipc-contract.md)
- [Workspace contract](docs/workspace-contract.md)
- [Environment, template and snippet contract](docs/environment-contract.md)
- [Mock server, load test and settings contract](docs/mock-load-contract.md)
- [CLI contract](docs/cli-contract.md)
- [MCP contract](docs/mcp-contract.md)
- [Phase 1 QA report](docs/qa-phase1.md)
- [Phase 2 QA report](docs/qa-phase2.md)
- [Phase 3 QA report](docs/qa-phase3.md)
- [Phase 4 QA report](docs/qa-phase4.md)

## License

MIT
