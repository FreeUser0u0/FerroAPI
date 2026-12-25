<div align="center">
  <a href="https://github.com/FreeUser0u0/FerroAPI/releases/tag/v0.1.0">
    <picture>
      <source media="(max-width: 600px)" srcset="assets/hero-mobile.svg" />
      <img width="100%" src="assets/hero.svg" alt="FerroAPI v0.1.0 — fast, local-first API workbench for Windows desktop, terminal, and AI agents. Desktop GUI, headless CLI, and read-only MCP server, built with Rust, Tauri 2, and TypeScript." />
    </picture>
  </a>
</div>

<p align="center">
  <a href="https://github.com/FreeUser0u0/FerroAPI/releases/tag/v0.1.0"><img src="assets/badge-release.svg" alt="FerroAPI release: v0.1.0" /></a>&nbsp;&nbsp;<a href="docs/windows-packaging-contract.md"><img src="assets/badge-platform.svg" alt="Platform: Windows x64" /></a>&nbsp;&nbsp;<a href="LICENSE"><img src="assets/badge-license.svg" alt="License: MIT" /></a>&nbsp;&nbsp;<a href="docs/benchmark-report.md"><img src="assets/badge-benchmark.svg" alt="Benchmark: 96.00 / 100" /></a>
</p>

## Why FerroAPI

FerroAPI is a fast, local-first API workbench for Windows. Send HTTP and GraphQL requests, build mock routes, run load tests, inspect live streams, and drive the same workspace from a desktop GUI, headless CLI, or read-only MCP server. Requests, environments, and mock routes are plain, Git-friendly JSON files — no database, no cloud account, no telemetry.

- **Local-first desktop GUI** — Send HTTP and GraphQL requests, mock routes, run load tests, and inspect responses in a native Tauri app backed by plain files in your repository.
- **Headless CLI (`ferro run`)** — Execute one request or a whole folder in deterministic order with `--env`, repeatable `--var`, `--json`, `--fail-fast`, and stable exit codes.
- **Read-only MCP server** — Let coding agents inspect workspaces, requests, and environments over stdio while `request_run` stays hidden and rejected under `--read-only`.
- **OpenCode plugin and skill** — Add the self-contained agent package in [`plugins/ferroapi/`](plugins/ferroapi/README.md) with read-only-by-default MCP config, a reusable skill, and safe loopback examples.

## Three surfaces, one core

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="assets/architecture-mobile.svg" />
    <img width="100%" src="assets/architecture.svg" alt="FerroAPI architecture: the desktop GUI, headless ferro CLI, and stdio MCP server all share one Rust core that owns network, filesystem, templates, GraphQL, codegen, mocks, load tests, streams, importers, and redaction. Your Git repository of plain JSON files is the source of truth." />
  </picture>
</p>

FerroAPI keeps network access, filesystem access, template resolution, import/export, and headless execution in the Rust core. The React webview is view state only, and the CLI and MCP paths share the same core logic without access to GUI state. Your Git repository is the source of truth. See the [architecture](docs/architecture.md) and [workspace contract](docs/workspace-contract.md) for the layer boundaries and file formats.

## Features

- **Desktop UX** — Tabs, request/response history, `{{variable}}` completion, Cookie Jar controls, eight built-in themes, live WebSocket/SSE panels, mock server, bounded load tester, GraphQL requests, file watching, and Material-style icons.
- **Headless CLI** — `ferro run`, `ferro import` (preview by default; `--apply` to write), `ferro export`, `ferro schema`, and `ferro mcp`. Deterministic tree order, bounded output, and `0`/`1`/`2`/`3` exit codes.
- **MCP and AI agents** — Newline-delimited JSON-RPC 2.0 over stdio; legacy (`2024-11-05`–`2025-11-25`) and modern (`2026-07-28`) protocol eras; closed schemas; sanitized inspection views and guarded execution.
- **Codegen** — cURL, Python, and JavaScript snippets with syntax highlighting. GraphQL snippets emit the compact `application/json` payload, and sensitive literal values are redacted when `redactSecrets` is enabled.
- **Formats and interop** — Plain `.ferro.json` requests, Git-tracked `.ferro-mock.json` routes, and imports from OpenAPI/Swagger, Insomnia, Bruno, cURL, and Ferro exports.
- **Security and redaction (`SA-07`–`SA-09`)** — `SA-07` strips `Set-Cookie`/`Set-Cookie2` from headless reports; `SA-08` redacts raw bytes before binary previews; `SA-09` redacts literal credentials in generated snippets and reports actual redaction status.

## Quick Start

### 1. Download `v0.1.0` for Windows x64

Download the installers and their SHA-256 sidecars from the [v0.1.0 GitHub Release](https://github.com/FreeUser0u0/FerroAPI/releases/tag/v0.1.0):

- **NSIS** — per-user install (`%LOCALAPPDATA%\FerroAPI`), no elevation, `FerroAPI_0.1.0_x64-setup.exe` + `.sha256`.
- **MSI** — per-machine install (`%ProgramFiles%\FerroAPI`), elevated PowerShell required, `FerroAPI_0.1.0_x64_en-US.msi` + `.sha256`.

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

`plugin:smoke` needs a local `ferro` binary; build the CLI first, or point `FERRO_BIN` at a release binary.

### 4. Build from source

Requirements: Windows 10/11 x64, Node.js 22+, pnpm 12, stable Rust with the MSVC toolchain, Visual Studio Build Tools with the "Desktop development with C++" workload, and WebView2 Runtime for the GUI.

```powershell
pnpm install
pnpm tauri dev        # run the desktop app
pnpm build            # build the React frontend
pnpm build:windows    # build NSIS + MSI installers
pnpm verify:package   # verify package metadata and sidecars
```

## Benchmark snapshot

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="assets/benchmark-mobile.svg" />
    <img width="100%" src="assets/benchmark.svg" alt="Benchmark snapshot measured 2026-12-24 on a 12-repository corpus with the frozen 146-check rubric: FerroAPI 0.1.0 scores 96.00 / 100 with 143 pass, 0 fail, 3 unverified, and 0 critical failures; Yaak 2026.9.1 scores 76.26 / 100 with 128 pass, 14 fail, 4 unverified, and 3 critical failures. Verdict: clear for FerroAPI by 19.74 points. Both tools still have unverified checks." />
  </picture>
</p>

**Verdict: clear for FerroAPI** by 19.74 points — **96.00 / 100** vs **76.26 / 100**, with 0 critical failures versus 3. Both tools still have unverified checks; see the [benchmark report](docs/benchmark-report.md) for methodology, evidence, and limitations.

> **Streaming honesty note:** FerroAPI's live WebSocket/SSE streaming is available in the desktop GUI only. The three headless CLI/MCP `P4` streaming checks (`P4.websocket-connect-send-receive`, `P4.sse-multiple-events`, `P4.stream-cancel-resume`) remain unverified and earn no runtime credit; GUI QA evidence is not substituted for headless runtime credit.

## Security and architecture

FerroAPI keeps network access, filesystem access, template resolution, import/export, and headless execution in the Rust core. The React webview is view state only, and the CLI and MCP paths share the same core logic without access to GUI state.

- **Secrets stay out of Git:** environment secrets live in `*.secrets.json`, ignored by the generated `.ferroapi/.gitignore`. Tracked workspace files contain only public values and metadata.
- **Redaction across surfaces:** known environment secrets, auth values, and URL userinfo are redacted in desktop IPC, stream events, `ferro run` reports, MCP views, and code snippets. Redaction is key-name/known-value based and not a blanket sanitizer; review generated snippets before sharing.
- **Cookie isolation:** the cookie jar captures raw cookies only from the final response; host-only cookies match the exact host, public-suffix `Domain` attributes are rejected, and cookie headers are stripped from response metadata and stream state.
- **Guard rails:** a Rust workspace path guard constrains every workspace path, the webview has no filesystem plugin, GraphQL validation runs before any network request, MCP inspection omits auth/header/body/environment values and GraphQL payload text, and bounded input/output limits apply across IPC, CLI, MCP, and streams.

See [`SECURITY.md`](SECURITY.md) for supported versions, private vulnerability reporting, and documented limitations.

### Documentation

- **Product:** [Architecture](docs/architecture.md) · [Security policy](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Design system](DESIGN.md)
- **Contracts:** [CLI](docs/cli-contract.md) · [MCP](docs/mcp-contract.md) · [Workspace](docs/workspace-contract.md) · [Environment](docs/environment-contract.md) · [IPC](docs/ipc-contract.md) · [Mock/load](docs/mock-load-contract.md) · [Windows packaging](docs/windows-packaging-contract.md)
- **Benchmarks:** [Benchmark report](docs/benchmark-report.md) · [Benchmark rubric](docs/benchmark-rubric.md)
- **For agents:** [Agent plugin guide](plugins/ferroapi/README.md)

## Contributing and license

Contributions are welcome. Open an issue or pull request in [FreeUser0u0/FerroAPI](https://github.com/FreeUser0u0/FerroAPI), keep changes focused, and run the relevant frontend and Rust checks before submitting. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup and checks, and [`docs/architecture.md`](docs/architecture.md) for layer boundaries.

Released under the [MIT License](LICENSE).

<div align="center">

---

<sub><strong>FerroAPI</strong> · Rust · Tauri 2 · TypeScript · <a href="LICENSE">MIT License</a></sub>

</div>
