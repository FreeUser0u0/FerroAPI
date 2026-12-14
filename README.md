# FerroAPI

FerroAPI is a fast, fully offline, Git-friendly desktop API client — an open-source
alternative to Postman and Yaak.

Requests, environments and mock routes are plain JSON files inside your repository, so
you can review, branch and merge them like any other code. There is no database and no
cloud account.

> **Status:** Phase 2 (Git-native workspaces). The desktop app restores the last opened
> workspace, scans plain `*.ferro.json` request files, edits them in tabs, saves with
> conflict detection and reacts to external file changes. Environments, snippets, mock
> servers and load testing arrive in later phases.

## Features

- HTTP methods: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`
- Query params, headers, Bearer/Basic auth, JSON / form / multipart / raw bodies
- Response viewer with status, timing, size, pretty JSON and headers
- Git-native workspaces: open a folder, browse its request tree, edit multiple requests
  in tabs, save with `Ctrl+S`, resolve on-disk conflicts, delete to the Recycle Bin
- Live file watching with debounced tree refresh and external-change banners
- 100% offline, no telemetry, no auto-update checks

Coming in later phases: environments with `{{variable}}` interpolation and ignored
secret files, code snippets for cURL/Python/JavaScript, the local mock server and the
Rust-powered load tester.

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
│  └─ src/               commands, http, storage, template, mock_server, load_tester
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

## Documentation

- [Architecture](docs/architecture.md)
- [IPC contract](docs/ipc-contract.md)
- [Workspace contract](docs/workspace-contract.md)
- [Phase 1 QA report](docs/qa-phase1.md)
- [Phase 2 QA report](docs/qa-phase2.md)

## License

MIT
