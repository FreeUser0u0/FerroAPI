<div align="center">

<img src="src-tauri/icons/icon.png" width="112" alt="FerroAPI app icon" />

# FerroAPI

**A fast, local-first API workbench for Windows desktop, terminal, and AI agents.**

Requests, environments, mock routes, and settings are plain Git-friendly JSON files. No database, no cloud account, no telemetry — just your workspace and the tools you already use.

[![Rust](https://img.shields.io/badge/Rust-000000?style=for-the-badge&logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![Tauri 2](https://img.shields.io/badge/Tauri_2-24C8DB?style=for-the-badge&logo=tauri&logoColor=white)](https://tauri.app/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge)](LICENSE)
[![Release v0.1.0](https://img.shields.io/badge/Release-v0.1.0-2ea44f?style=for-the-badge)](https://github.com/FreeUser0u0/FerroAPI/releases/tag/v0.1.0)
[![Platform: Windows x64](https://img.shields.io/badge/Platform-Windows_x64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](docs/windows-packaging-contract.md)

</div>

## Why FerroAPI?

- **Local-first desktop GUI** — Send HTTP and GraphQL requests, mock routes, run load tests, and inspect responses in a native Tauri app backed by plain files in your repository.
- **Headless CLI (`ferro run`)** — Execute one request or a whole folder in deterministic order with `--env`, repeatable `--var`, `--json`, `--fail-fast`, and stable exit codes.
- **Read-only MCP server** — Let coding agents inspect workspaces, requests, and environments over stdio while `request_run` stays hidden and rejected under `--read-only`.
- **OpenCode plugin and skill** — Add the self-contained agent package in [`plugins/ferroapi/`](plugins/ferroapi/README.md) with read-only-by-default MCP config, a reusable skill, and safe loopback examples.

## Feature Highlights

| Area                                         | What you get                                                                                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Desktop UX**                               | Tabs, request/response history, `{{variable}}` completion, Cookie Jar controls, eight built-in themes, live WebSocket/SSE panels, mock server, bounded load tester, GraphQL requests, file watching, and Material-style icons. |
| **Headless CLI**                             | `ferro run`, `ferro import` (preview by default; `--apply` to write), `ferro export`, `ferro schema`, and `ferro mcp`. Deterministic tree order, bounded output, and `0`/`1`/`2`/`3` exit codes.                               |
| **MCP and AI agents**                        | Newline-delimited JSON-RPC 2.0 over stdio; legacy (`2024-11-05`–`2025-11-25`) and modern (`2026-07-28`) protocol eras; closed schemas; sanitized inspection views and guarded execution.                                       |
| **Codegen**                                  | cURL, Python, and JavaScript snippets with syntax highlighting. GraphQL snippets emit the compact `application/json` payload, and sensitive literal values are redacted when `redactSecrets` is enabled.                       |
| **Formats and interop**                      | Plain `.ferro.json` requests, Git-tracked `.ferro-mock.json` routes, and imports from OpenAPI/Swagger, Insomnia, Bruno, cURL, and Ferro exports.                                                                               |
| **Security and redaction (`SA-07`–`SA-09`)** | `SA-07` strips `Set-Cookie`/`Set-Cookie2` from headless reports; `SA-08` redacts raw bytes before binary previews; `SA-09` redacts literal credentials in generated snippets and reports actual redaction status.              |

## Quick Start

### 1. Download `v0.1.0` for Windows x64

Download the installers and their SHA-256 sidecars from the [v0.1.0 GitHub Release](https://github.com/FreeUser0u0/FerroAPI/releases/tag/v0.1.0):

| Installer | Install scope                                                         | Files                                      |
| --------- | --------------------------------------------------------------------- | ------------------------------------------ |
| **NSIS**  | Per-user (`%LOCALAPPDATA%\FerroAPI`), no elevation                    | `FerroAPI_0.1.0_x64-setup.exe` + `.sha256` |
| **MSI**   | Per-machine (`%ProgramFiles%\FerroAPI`), elevated PowerShell required | `FerroAPI_0.1.0_x64_en-US.msi` + `.sha256` |

```powershell
gh release download v0.1.0 --repo FreeUser0u0/FerroAPI
```

Verify the installer before running it:

```powershell
# Run in the folder containing the downloaded installer and its .sha256 sidecar
$asset = 'FerroAPI_0.1.0_x64-setup.exe' # or 'FerroAPI_0.1.0_x64_en-US.msi'
$sidecar = "${asset}.sha256"
$expected = ((Get-Content $sidecar -Raw).Trim() -split '\s+')[0].ToLowerInvariant()
$actual = (Get-FileHash $asset -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 mismatch for $asset" }
"Verified $asset : $actual"
```

<details>
<summary>Published SHA-256 hashes</summary>

| Artifact                       | SHA-256                                                            |
| ------------------------------ | ------------------------------------------------------------------ |
| `FerroAPI_0.1.0_x64-setup.exe` | `83851e2cda07d8d9e82d58f4068042db033d7d8ed33e503429f3fd32048b331c` |
| `FerroAPI_0.1.0_x64_en-US.msi` | `160c4c7111519396e09c1ff753668265f66fb1cf8a22e9ec78832affe636aded` |

</details>

> **Unsigned builds / SmartScreen notice:** No Authenticode code-signing certificate is available for `v0.1.0`, so both installers are **unsigned**. Windows SmartScreen may warn about an unknown publisher, and SmartScreen reputation is not yet established. SHA-256 sidecars verify file integrity and match the published assets, not publisher identity. Verify the digest before running, and only bypass a warning when you trust the build. See [`SECURITY.md`](SECURITY.md) for the security policy and limitations.

### 2. Run requests from the CLI

```powershell
# Installed via NSIS (per-user):
& "$env:LOCALAPPDATA\FerroAPI\ferro.exe" run requests\list.ferro.json --workspace C:\Dev\api --json

# Installed via MSI (per-machine):
& "$env:ProgramFiles\FerroAPI\ferro.exe" run . --workspace C:\Dev\api --env dev --fail-fast

# Or build the CLI binary from source:
cargo build --manifest-path src-tauri/Cargo.toml --bin ferro
.\src-tauri\target\debug\ferro.exe run requests\list.ferro.json --workspace C:\Dev\api --json
```

`ferro run` exit codes: `0` all requests succeeded, `1` at least one request failed, `2` setup or usage error, `3` internal or output failure. `ferro run` and `ferro mcp` never modify the workspace. See the [CLI contract](docs/cli-contract.md) for targets, reports, and limits.

### 3. Connect an MCP host or OpenCode (`--read-only`)

Generic stdio MCP configuration (adapted from [`plugins/ferroapi/mcp.json`](plugins/ferroapi/mcp.json)):

```json
{
  "mcpServers": {
    "ferroapi": {
      "transport": "stdio",
      "command": "C:\\Path\\To\\ferro.exe",
      "args": ["mcp", "--read-only", "--workspace", "C:\\Path\\To\\Workspace"],
      "env": {}
    }
  }
}
```

`ferro mcp` requires an explicit `--workspace` or a discoverable `.ferroapi/workspace.json` marker; there is no current-folder fallback. With `--read-only`, only `workspace_tree`, `request_get`, and `environments_list` are exposed; `request_run` is hidden and rejected. Keep `env` empty, and review the [MCP contract](docs/mcp-contract.md) before pointing the server at a workspace containing real secrets.

OpenCode users can add the same stdio command to their local MCP configuration and copy [`plugins/ferroapi/`](plugins/ferroapi/README.md) for the bundled skill and examples. Validate the plugin package with:

```powershell
pnpm plugin:validate
pnpm plugin:smoke
```

### 4. Build from source

Requirements: Windows 10/11 x64, Node.js 22+, pnpm 12, stable Rust with the MSVC toolchain, Visual Studio Build Tools with the "Desktop development with C++" workload, and WebView2 Runtime for the GUI.

```powershell
pnpm install
pnpm tauri dev        # run the desktop app
pnpm build            # build the React frontend
pnpm build:windows    # build NSIS + MSI installers
pnpm verify:package   # verify package metadata and sidecars
```

## Benchmark Snapshot

Measured on **2026-12-24** against pinned **Yaak 2026.9.1** over the same **12-repository corpus** using the frozen **146-check rubric** and loopback-only execution.

| Tool               |           Score | Critical failures | Check status                      |
| ------------------ | --------------: | ----------------: | --------------------------------- |
| **FerroAPI 0.1.0** | **96.00 / 100** |             **0** | 143 pass / 0 fail / 3 unverified  |
| Yaak 2026.9.1      |     76.26 / 100 |                 3 | 128 pass / 14 fail / 4 unverified |

**Verdict: clear for FerroAPI** by 19.74 points. Both tools still have unverified checks.

> **Streaming honesty note:** FerroAPI's live WebSocket/SSE streaming is available in the desktop GUI only. The three headless CLI/MCP `P4` streaming checks (`P4.websocket-connect-send-receive`, `P4.sse-multiple-events`, `P4.stream-cancel-resume`) remain unverified and earn no runtime credit; GUI QA evidence is not substituted for headless runtime credit. See the [benchmark report](docs/benchmark-report.md) for methodology, evidence, and limitations.

## Security & Architecture

FerroAPI keeps network access, filesystem access, template resolution, import/export, and headless execution in the Rust core. The React webview is view state only, and the CLI and MCP paths share the same core logic without access to GUI state.

- **Secrets stay out of Git:** environment secrets live in `*.secrets.json`, ignored by the generated `.ferroapi/.gitignore`. Tracked workspace files contain only public values and metadata.
- **Redaction across surfaces:** known environment secrets, auth values, and URL userinfo are redacted in desktop IPC, stream events, `ferro run` reports, MCP views, and code snippets. Redaction is key-name/known-value based and not a blanket sanitizer; review generated snippets before sharing.
- **Cookie isolation:** the cookie jar captures raw cookies only from the final response; host-only cookies match the exact host, public-suffix `Domain` attributes are rejected, and cookie headers are stripped from response metadata and stream state.
- **Guard rails:** a Rust workspace path guard constrains every workspace path, the webview has no filesystem plugin, GraphQL validation runs before any network request, MCP inspection omits auth/header/body/environment values and GraphQL payload text, and bounded input/output limits apply across IPC, CLI, MCP, and streams.

See [`SECURITY.md`](SECURITY.md) for supported versions, private vulnerability reporting, and documented limitations.

### Documentation

- [Architecture](docs/architecture.md) · [Security policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Design system](DESIGN.md)
- [CLI contract](docs/cli-contract.md) · [MCP contract](docs/mcp-contract.md)
- [Workspace contract](docs/workspace-contract.md) · [Environment contract](docs/environment-contract.md) · [IPC contract](docs/ipc-contract.md) · [Mock/load contract](docs/mock-load-contract.md)
- [Windows packaging contract](docs/windows-packaging-contract.md)
- [Benchmark report](docs/benchmark-report.md) · [Benchmark rubric](docs/benchmark-rubric.md)
- [Agent plugin guide](plugins/ferroapi/README.md)

## Contributing & License

Contributions are welcome. Open an issue or pull request in [FreeUser0u0/FerroAPI](https://github.com/FreeUser0u0/FerroAPI), keep changes focused, and run the relevant frontend and Rust checks before submitting. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup and checks, and [`docs/architecture.md`](docs/architecture.md) for layer boundaries.

Released under the [MIT License](LICENSE).

<div align="center">

**FerroAPI** · Built with Rust, Tauri, and TypeScript · [MIT License](LICENSE)

</div>
