# FerroAPI

FerroAPI is a fast, fully offline, Git-friendly desktop API client — an open-source
alternative to Postman and Yaak.

Requests, environments and mock routes are plain JSON files inside your repository, so
you can review, branch and merge them like any other code. There is no database and no
cloud account.

> **Status:** Phase 1 (HTTP engine and request/response UI). Requests are executed by the
> Rust core and the desktop app builds and runs. Git-native workspaces, environments and
> mock servers arrive in later phases.

## Planned features

- HTTP methods: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`
- Query params, headers, Bearer/Basic auth, JSON / form / multipart / raw bodies
- Response viewer with status, timing, size, pretty JSON and headers
- Workspaces and collections stored as normal files, watched live on disk
- Environments with `{{variable}}` interpolation and secret files excluded from Git
- Code snippets for cURL, Python and JavaScript
- Built-in local mock server (axum) and a Rust-powered load tester
- 100% offline, no telemetry, no auto-update checks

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
├─ docs/                 architecture and file-format notes
├─ public/               static web assets
└─ examples/             demo workspace (added in Phase 2)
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

## License

MIT
