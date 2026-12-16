# FerroAPI

FerroAPI is a fast, fully offline, Git-friendly desktop API client — an open-source
alternative to Postman and Yaak.

Requests, environments and mock routes are plain JSON files inside your repository, so
you can review, branch and merge them like any other code. There is no database and no
cloud account.

> **Status:** v0.1.0. Requests, environments, mock routes and settings are plain files:
> tracked JSON stays in your repository, secrets and machine-local settings stay on your
> machine. FerroAPI serves mock routes from a local HTTP server, runs bounded load tests,
> streams live WebSocket and SSE connections, imports Postman, OpenAPI and cURL sources
> into workspace files, ships eight interface themes with Material-style file icons, and
> ships as a Windows desktop build.

## Features

- HTTP methods: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`
- Query params, headers, Bearer/Basic/API-key auth, JSON / form / multipart / raw bodies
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
- Importers: Postman collections and environments, OpenAPI/Swagger (JSON or YAML) and
  cURL commands, with a preview before anything is written, destination choice and
  skip/overwrite/rename conflict handling
- Live file watching with debounced tree refresh and external-change banners
- Environments with `{{variable}}` interpolation, secret values outside Git, a per-machine
  active environment and an optional tracked default
- Read-only resolved request preview with masked secrets, plus cURL, Python and JavaScript
  snippet generation with syntax highlighting and secret redaction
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
│  └─ src/               commands, http, storage, template, codegen, mock, loadtest,
│                        stream, import
├─ docs/                 architecture, contracts and QA reports
└─ public/               static web assets
```

## Environment variables

None. FerroAPI reads no environment variables and needs no `.env` file. User settings
are stored in the OS app-config directory, never in the repository.

## Security notes

- Search each response for the usual issues; secrets belong in `*.secrets.json`, which
  is ignored by the generated `.ferroapi/.gitignore`.
- All filesystem access goes through a Rust path guard; the webview has no filesystem
  plugin.
- The resolved-request preview masks environment secrets as `********`; snippets redact
  secrets and literal credentials as `<REDACTED>` by default.
- Imports parse in memory and write nothing until the preview is applied through the
  workspace path guard. Imported Postman environment secrets go to `*.secrets.json`.
- Live WebSocket and SSE connections resolve environment variables in Rust; stream events
  carry bounded previews and never log credentials.
- The mock server binds `127.0.0.1` by default. Binding `0.0.0.0` exposes the mock routes
  to your local network and is an explicit opt-in in Settings.
- Settings are machine-local and never contain environment secrets.

## Documentation

- [Architecture](docs/architecture.md)
- [IPC contract](docs/ipc-contract.md)
- [Workspace contract](docs/workspace-contract.md)
- [Environment, template and snippet contract](docs/environment-contract.md)
- [Mock server, load test and settings contract](docs/mock-load-contract.md)
- [Phase 1 QA report](docs/qa-phase1.md)
- [Phase 2 QA report](docs/qa-phase2.md)
- [Phase 3 QA report](docs/qa-phase3.md)
- [Phase 4 QA report](docs/qa-phase4.md)

## License

MIT
