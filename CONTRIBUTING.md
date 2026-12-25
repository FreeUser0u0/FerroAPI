# Contributing to FerroAPI

Thanks for helping improve FerroAPI. Keep changes focused, preserve the layer boundaries, and include tests for behavior changes.

## Requirements

- Windows 11 x64 and PowerShell 5.1
- Node.js 22+, pnpm 12
- Stable Rust with the MSVC toolchain
- Visual Studio Build Tools with the "Desktop development with C++" workload
- WebView2 Runtime for the desktop GUI

## Setup and checks

Run commands from the repository root. In PowerShell 5.1, use separate commands or `;`, not `&&` or `||`.

| Scope                | Command                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------- |
| Install              | `pnpm install`                                                                               |
| Desktop development  | `pnpm tauri dev`                                                                             |
| Frontend tests       | `pnpm test:run`                                                                              |
| Frontend typecheck   | `pnpm typecheck`                                                                             |
| Frontend lint        | `pnpm lint`                                                                                  |
| Format check         | `pnpm format:check` (fix with `pnpm format`)                                                 |
| Frontend build       | `pnpm build`                                                                                 |
| Rust format          | `cargo fmt --manifest-path src-tauri/Cargo.toml --check`                                     |
| Rust lint            | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`             |
| Rust tests           | `cargo test --manifest-path src-tauri/Cargo.toml`                                            |
| CLI binary           | `cargo build --manifest-path src-tauri/Cargo.toml --bin ferro`                               |
| Windows installers   | `pnpm build:windows`                                                                         |
| Package verification | `pnpm verify:package`                                                                        |
| Installer lifecycle  | `pnpm smoke:installer --installer nsis` or `pnpm smoke:installer --installer msi` (elevated) |

## Architecture and safety

Read [`docs/architecture.md`](docs/architecture.md) and the relevant contract in [`docs/`](docs/) before changing a layer.

- Network access, filesystem access, template resolution, import/export, streaming, headless execution, and MCP belong in the Rust core.
- Tauri command handlers are thin adapters. The React UI holds view state only and must not use a filesystem plugin or call `fetch` for user requests.
- Follow [`DESIGN.md`](DESIGN.md) for UI and theme work; keep theme values in semantic tokens.
- Use fake credentials only. Never commit real secrets, `.env` files, `*.secrets.json`, keys, certificates, or personal paths.
- Preserve workspace path validation, bounded input/output, MCP `--read-only`, secret redaction, and explicit save/conflict behavior.
- Run the checks for every layer you touched and report real results. If a check cannot run, explain why instead of marking it passed.

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
