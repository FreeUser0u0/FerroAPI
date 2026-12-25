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

Not yet included: signed installers, auto-updates, release publishing, HTTPS mock serving
and distributed load tests (see the mock/load contract non-goals).

## Requirements

- Windows 10/11
- WebView2 Runtime on machines that run the GUI (included in Windows 11; the installers
  embed the bootstrapper for other machines)
- Node.js 22 or newer and pnpm 12 (`corepack enable` works too)
- Rust stable with the MSVC host (`x86_64-pc-windows-msvc`)
- Visual Studio Build Tools with the "Desktop development with C++" workload
- An elevated PowerShell for the MSI installer and its smoke test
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

### Agent plugin

`plugins/ferroapi/` is a self-contained plugin package with a read-only-by-default stdio
MCP configuration (`mcp.json`), a reusable agent skill (`skills/ferroapi/SKILL.md`) and
inspection/loopback examples. See [plugins/ferroapi/README.md](plugins/ferroapi/README.md)
for setup and safety notes.

```powershell
pnpm plugin:validate
pnpm plugin:smoke
```

`plugin:validate` checks the manifest, MCP config, skill structure, examples and secret
patterns without network access. `plugin:smoke` starts the local `ferro` binary against a
disposable temp workspace, confirms the read-only tool list, and verifies `request_run`
is hidden and rejected.

## Real-world validation

The reusable Step 2 harness lives in `scripts/realworld` and validates imports,
workspace apply, HTTP/GraphQL, CLI and MCP behavior against 12 pinned GitHub
repositories. Third-party files are downloaded outside the repository (default
`..\FerroAPI-RealWorld-Corpus`) and are never committed.

```powershell
pnpm realworld:fetch --check
pnpm realworld:imports
pnpm realworld:http
pnpm realworld:stress:cli
pnpm realworld:stress:mcp
```

The corpus, methodology, performance numbers, findings and fixes are documented in the
[real-world validation report](docs/realworld-report.md).

## Benchmark against Yaak

Step 3 measures FerroAPI against pinned Yaak 2026.9.1 on the frozen 146-check
[benchmark rubric](docs/benchmark-rubric.md). The harness executes requests only over
loopback and keeps all Yaak downloads, installs and evidence outside the repository
(default root `..\FerroAPI-Yaak-Bench`).

```powershell
pnpm benchmark:ferro --out ..\FerroAPI-Yaak-Bench\evidence\ferroapi-evidence.json
pnpm benchmark:yaak fetch
pnpm benchmark:yaak install-smoke
pnpm benchmark:yaak collect --mcp-ready
pnpm benchmark:report --ferro ..\FerroAPI-Yaak-Bench\evidence\ferroapi-evidence.json --yaak ..\FerroAPI-Yaak-Bench\evidence\yaak-evidence.json --manual ..\FerroAPI-Yaak-Bench\evidence\manual-evidence.json --out ..\FerroAPI-Yaak-Bench\evidence\report.json --backlog ..\FerroAPI-Yaak-Bench\evidence\backlog.json --markdown ..\FerroAPI-Yaak-Bench\evidence\summary.md
```

`install-smoke` requires no existing Yaak profile or install and runs the pinned
uninstaller afterward. `collect --mcp-ready` expects the installed Yaak GUI with the
MCP plugin enabled to be running on its default profile. Results, evidence gaps and
the ranked gap backlog are in the [benchmark report](docs/benchmark-report.md).

## Build

```powershell
pnpm build
pnpm tauri build
```

`pnpm tauri build` produces installers under `src-tauri/target/release/bundle/`
(NSIS and MSI on Windows). The packaging section below has the exact commands and
artifact names.

The source mark lives at `src-tauri/icons/app-icon.svg` (copied to `public/favicon.svg`
for the in-app header and favicon). Regenerate every platform icon after editing it:

```powershell
pnpm tauri icon src-tauri/icons/app-icon.svg
```

## Windows packaging

The authoritative details are in the
[Windows packaging contract](docs/windows-packaging-contract.md). The
[architecture](docs/architecture.md) describes how the GUI, CLI and packaging fit together.

### Packaging requirements

- Windows 10/11.
- Node.js 22 or newer, pnpm 12 and the Rust MSVC toolchain.
- Visual Studio Build Tools with the "Desktop development with C++" workload.
- WebView2 Runtime on machines that run the GUI. Windows 11 includes it; the installers
  embed the bootstrapper for machines that do not.
- An elevated PowerShell for the MSI installer and its smoke test.

### Build the installers

```powershell
pnpm install
pnpm build:windows
```

`pnpm build:windows` builds the frontend, then runs Tauri with `--bundles nsis,msi`.
Artifacts:

- `src-tauri\target\release\FerroAPI.exe` - portable desktop GUI
- `src-tauri\target\release\ferro.exe` - portable CLI runner and MCP server
- `src-tauri\target\release\bundle\nsis\FerroAPI_0.1.0_x64-setup.exe` - per-user installer
- `src-tauri\target\release\bundle\msi\FerroAPI_0.1.0_x64_en-US.msi` - per-machine installer

The GUI needs the WebView2 Runtime; the CLI does not. Both executables are portable, so you
can run them from the release folder without installing:

```powershell
.\src-tauri\target\release\FerroAPI.exe
.\src-tauri\target\release\ferro.exe run requests\list.ferro.json --workspace C:\Dev\api
```

### Installer behavior

- **NSIS** installs per user in `%LOCALAPPDATA%\FerroAPI` and does not need elevation. It
  writes Add/Remove Programs data under `HKCU` and adds a Start Menu folder named FerroAPI.
- **MSI** installs per machine in `%ProgramFiles%\FerroAPI` and needs an elevated
  PowerShell. The WiX upgrade code is pinned, so a newer MSI upgrades the existing install.
- The installers are unsigned. Windows may show an unknown-publisher warning or a
  SmartScreen prompt; choose "More info" then "Run anyway" only when you trust the build.
- Uninstall preserves app data in `%APPDATA%\dev.ferroapi.desktop` and
  `%LOCALAPPDATA%\dev.ferroapi.desktop`. Workspaces and secrets are never touched by the
  installer. The NSIS uninstaller has an opt-in **Delete the application data** option if
  you really want to remove those folders.

### Verify a package

```powershell
pnpm verify:package
pnpm smoke:installer --installer nsis
```

`pnpm verify:package` checks the pinned config values, version parity, all four artifacts,
the `ferro.exe --version` output, and that no updater dependency or `.sig` file exists.

`pnpm smoke:installer --installer nsis` installs and uninstalls the NSIS package and checks
the binaries, shortcut, Add/Remove Programs metadata, GUI window, CLI version and a
sentinel workspace. It refuses to run when an existing FerroAPI install or process is
found.

The MSI lifecycle test needs an elevated PowerShell:

```powershell
pnpm smoke:installer --installer msi
```

MSI install and uninstall are not run by the normal checks. Exit codes for the smoke
harness are `0` passed, `1` failed or a precondition was not met, `2` bad arguments and `3`
skipped (for example, MSI without elevation).

Add `--delete-app-data` to the NSIS command to exercise the opt-in app data deletion. The
harness skips it with exit code `3` when either app data directory already exists.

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

`pnpm test:run` also runs the Windows packaging unit tests: version parity, artifact names,
smoke argument parsing, path and registry comparisons, and temporary fixtures, plus the
agent plugin manifest/config/skill validation tests.

The plugin package has two standalone checks:

```powershell
pnpm plugin:validate
pnpm plugin:smoke
```

## Project structure

```
FerroAPI/
├─ src/                  React UI (components, stores, hooks, lib, types)
├─ src-tauri/            Rust core and Tauri configuration
│  └─ src/               commands, http, storage, template, graphql, codegen, mock, loadtest,
│                        stream, import, cli, headless, mcp, bin
├─ scripts/windows/      packaging verification and installer smoke harness
├─ scripts/realworld/    Step 2 pinned real-world validation harness
├─ scripts/benchmark/    Step 3 FerroAPI vs Yaak evidence collectors and scoring
├─ scripts/qa/           QA harness (release gates, CLI/MCP and browser UI checks)
├─ scripts/plugins/      agent plugin validator and read-only MCP smoke
├─ plugins/ferroapi/     agent plugin package (MCP config, skill, examples)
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
  inserted into GraphQL query, variables and operation name; snippets redact resolved
  environment secrets and credential-like literal values as `<REDACTED>` by default.
  Literal detection uses key names (authorization, cookie, token, secret, password and
  similar) for headers, query params, URL userinfo, JSON/GraphQL/form/multipart/text/XML
  fields; arbitrary non-sensitive keys and malformed payloads are not inspected, so store
  real secrets in environment secret values or auth fields and review snippets before
  sharing.
- GraphQL payload validation runs before any network request: empty queries, invalid JSON
  variables and non-object variables return `INVALID_INPUT`. Error messages never echo the
  query, variables or operation name, so secret variable values cannot leak through errors.
- Imports parse in memory and write nothing until the preview is applied through the
  workspace path guard. Imported Postman environment secrets and Bruno `vars:secret` entries
  go to `*.secrets.json`; Bruno secret entries are imported with empty values and must be
  filled in before use.
- Live WebSocket and SSE connections resolve environment variables in Rust; stream events
  carry bounded previews and never log credentials. Opened stream metadata, URLs, headers,
  errors and close reasons are redacted before IPC, and `Set-Cookie`/`Set-Cookie2` headers
  are omitted from stream and response header views.
- Desktop response metadata, headers, URLs, status text and body previews/cached bytes are
  redacted for known environment secrets and literal request credentials before crossing
  IPC, and cookie headers are stripped from `HttpResponseMeta`. The cookie jar captures raw
  cookies internally only from the final response; host-only cookies match the exact host and
  public-suffix `Domain` attributes are rejected.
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
  URL view while keeping query strings, fragments and descriptions verbatim, so never
  store literal secrets there. `--read-only` removes `request_run` entirely.
- `ferro run` and `ferro mcp` are read-only toward the workspace: they never create or
  modify files, metadata or `.ferroapi/`.

## Documentation

- [Architecture](docs/architecture.md)
- [Windows packaging contract](docs/windows-packaging-contract.md)
- [IPC contract](docs/ipc-contract.md)
- [Workspace contract](docs/workspace-contract.md)
- [Environment, template and snippet contract](docs/environment-contract.md)
- [Mock server, load test and settings contract](docs/mock-load-contract.md)
- [CLI contract](docs/cli-contract.md)
- [MCP contract](docs/mcp-contract.md)
- [Agent plugin](plugins/ferroapi/README.md)
- [Phase 1 QA report](docs/qa-phase1.md)
- [Phase 2 QA report](docs/qa-phase2.md)
- [Phase 3 QA report](docs/qa-phase3.md)
- [Phase 4 QA report](docs/qa-phase4.md)
- [Benchmark rubric](docs/benchmark-rubric.md)
- [Benchmark report](docs/benchmark-report.md)

## License

MIT
