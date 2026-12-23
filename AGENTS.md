# FerroAPI Project Rules

This file adds FerroAPI-specific commands, boundaries and invariants to the global rules in
`~/.config/opencode/AGENTS.md`. Read `docs/architecture.md` and the relevant contract in
`docs/` before changing a layer.

## Stack and commands

Windows 11, PowerShell 5.1, pnpm 12, Node 22+, Rust stable MSVC, Tauri 2. Do not use
`&&` or `||`; run commands separately or join with `;`. Third-party corpora, Yaak installs,
screenshots and benchmark evidence stay outside the repository.

| Scope                | Command (from repository root)                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Install              | `pnpm install`                                                                                                                    |
| Frontend tests       | `pnpm test:run`                                                                                                                   |
| Frontend typecheck   | `pnpm typecheck`                                                                                                                  |
| Frontend lint        | `pnpm lint`                                                                                                                       |
| Format check         | `pnpm format:check` (fix with `pnpm format`)                                                                                      |
| Frontend build       | `pnpm build`                                                                                                                      |
| Rust format          | `cargo fmt --manifest-path src-tauri/Cargo.toml --check`                                                                          |
| Rust lint            | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`                                                  |
| Rust tests           | `cargo test --manifest-path src-tauri/Cargo.toml`                                                                                 |
| CLI binary           | `cargo build --manifest-path src-tauri/Cargo.toml --bin ferro`                                                                    |
| CLI smoke            | `.\src-tauri\target\debug\ferro.exe --help`                                                                                       |
| Desktop dev          | `pnpm tauri dev`                                                                                                                  |
| Windows installers   | `pnpm build:windows`                                                                                                              |
| Package verification | `pnpm verify:package`                                                                                                             |
| NSIS lifecycle       | `pnpm smoke:installer --installer nsis`                                                                                           |
| MSI lifecycle        | `pnpm smoke:installer --installer msi` (needs elevated PowerShell)                                                                |
| Benchmark collector  | `pnpm benchmark:ferro --out ..\FerroAPI-Yaak-Bench\evidence\ferroapi-evidence.json` (and similar; see `docs/benchmark-report.md`) |

Run the checks for every layer you touched. Never claim a check passed without the real
exit code and fresh output. If a check cannot run (for example MSI without elevation),
report the reason and do not mark it passed. Do not install global npm packages for this
repository; add project-local dev dependencies only when necessary.

## Layer boundaries

```
React UI (src/)                    ferro CLI / MCP host (stdio)
    | typed invoke(), Channels         | CLI args, JSON-RPC 2.0
    v                                  v
Rust core (src-tauri/src/)
    |
Plain Git-friendly files in the user's workspace
```

- **Rust core** (`src-tauri/src/{http,storage,template,graphql,codegen,mock,loadtest,stream,import,headless,cli,mcp,models,error,state}`):
  owns network access, filesystem access, template resolution, import/export, streaming,
  headless execution and MCP. Core modules must not depend on Tauri window or webview
  state. Keep parsing, validation and apply logic in the core so the GUI, CLI and MCP paths
  share one implementation.
- **Tauri IPC** (`src-tauri/src/commands/*`, `src-tauri/src/lib.rs`): thin adapters only.
  Validate input, call core modules, return `Result<T, FerroError>`. No business logic,
  network calls or direct filesystem writes in command handlers. Cross IPC as bounded
  metadata plus previews/chunks; never serialize an unbounded body or log.
- **CLI** (`src-tauri/src/bin/ferro.rs`, `src-tauri/src/cli/*`, `src-tauri/src/headless/*`):
  no GUI state or `AppState`. Uses a read-only `WorkspaceContext`; `run`, `import`, `export`
  and schema/help commands must not create `.ferroapi/` or mutate files other than the
  explicitly requested export destination/import apply. Preserve stdout/stderr separation,
  JSON output purity and exit codes `0` success, `1` item failure, `2` setup/usage error,
  `3` internal/output failure.
- **MCP** (`src-tauri/src/mcp/*`): newline-delimited JSON-RPC 2.0 on stdio. Closed tool
  schemas, read-only/destructive annotations, sanitized inspection views, bounded outputs
  and a real `--read-only` mode that hides and rejects execution. Do not expose raw file
  contents, secrets, header/auth values, environment values or GraphQL payload text through
  inspection tools.
- **React UI** (`src/`): view state only (Zustand for tabs/selection/dialogs, typed bridge
  calls for data). Never add `tauri-plugin-fs` or call `fetch` from the webview for user
  requests; Rust owns network and filesystem. The UI calls `template_resolve` for previews
  and never re-implements `{{variable}}` resolution. Keep theme values in semantic tokens
  and follow `DESIGN.md`.

## Extensibility rules

- **Importer**: parse in memory under the existing size/count/time limits, return
  warnings for unsupported constructs, feed the preview/apply pipeline in
  `src-tauri/src/import/`, and route every write through workspace apply. Add fixtures and
  a round-trip/re-import test. Never write during preview.
- **Exporter**: reuse the canonical file models and serializers; exports must be
  deterministic, plain-text and reviewable in Git, with no generated IDs or timestamps.
  Importing an export must round-trip requests, folders and environments.
- **CLI command**: declare it with clap in `src-tauri/src/cli/mod.rs`, keep JSON output
  schema documented in `docs/cli-contract.md`, add exit-code coverage and a help/schema
  test. Do not fork behavior already implemented in `headless`/`import`.
- **MCP tool**: add a closed JSON schema, correct annotations, bounded output and
  sanitization through `mcp::inspect`; update `docs/mcp-contract.md` and tests for
  `--read-only` and invalid input. New mutating tools require explicit user approval and
  are out of scope by default.
- **Theme**: update TypeScript ids and swatches (`src/types/settings.ts`,
  `src/lib/themes.ts`), the CSS token block (`src/index.css`) and the Rust allowlist
  together; verify contrast in light and dark themes.
- **Template tokens**: only Rust parses/resolves templates. UI completion is a helper that
  inserts text; it must not become a second resolver.

## Simplicity and code quality

- Small, focused changes that match the surrounding style. No unrelated refactors, new
  frameworks, broad abstractions or duplicate source of truth.
- Prefer the standard library and existing crates/packages. A new dependency needs a clear
  reason, active maintenance and a size/security check; avoid it for small helpers.
- Validate all external input (files, HTTP data, CLI/MCP arguments, IPC) and reject
  invalid input with typed errors. No `unwrap`/`expect` on runtime paths; no panic on
  malformed OpenAPI, env files, cookies or user paths.
- Remove dead code and debug output. Keep comments short and explain invariants, not line
  noise. Keep Windows paths and PowerShell syntax in mind in scripts and docs.

## Safety and correctness invariants

- **Errors propagate.** Use `FerroError` with stable codes; never swallow or downgrade
  errors. Setup errors stop before work; per-item failures stay in reports. Never hide a
  failure, fake a pass or mark a gap fixed without fresh evidence.
- **Secrets stay secret.** Environment secrets live in `*.secrets.json` (ignored by the
  generated `.ferroapi/.gitignore`) and never enter tracked files, logs, toasts, errors or
  Git diffs. Redaction is longest-first, one pass, no rescanning of replacements. CLI
  reports, MCP inspection/execution, stream events, snippets, GraphQL errors and diagnostics
  must apply redaction/omission. Only fake credentials in tests, docs and fixtures.
- **Bounded output.** Enforce existing caps on response bodies, previews, streams, import
  input, MCP lines/results and IPC payloads. Do not add an unbounded read, list, log or
  channel. Huge input returns a clear bounded error, never a hang or crash.
- **Workspace safety.** Every user path goes through `WorkspaceGuard` (relative `/` paths,
  no traversal/absolute/drive/reserved/NUL/symlink components). Writes are canonical
  (UTF-8 no BOM, LF, 2-space indent, trailing newline), atomic and conflict-aware. Re-import
  honors skip/overwrite/rename, reports counts and never duplicates environments or destroys
  unrelated sentinel files. `ferro run` and `ferro mcp` are read-only toward the workspace.
- **Existing guarantees do not regress.** Preserve explicit save/conflict detection,
  read-only inspection, `--read-only` guards, MCP sanitization, GraphQL pre-network
  validation, mock loopback default, package version parity and installer behavior.

## Skill-to-role isolation (Phase 2)

Sub-agents must only load/use the skills allowed for their role and must not use, edit or
copy another role's skills or packages. Skill instructions never override the repository
contracts, safety invariants or scope of the task.

| Role                      | Allowed skills                                                                                                                                                                                                                                                                                                                                                       | Forbidden skills                                                                                                                     | Ownership                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| 1. Core & CLI             | Superpowers pack (15 IDs, e.g. `brainstorming`, `writing-plans`, `executing-plans`, `test-driven-development`, `systematic-debugging`, `verification-before-completion`, `requesting-code-review`), `karpathy-guidelines`, Matt Pocock pack (39 IDs, e.g. `diagnosing-bugs`, `codebase-design`, `implement`, `tdd`, `code-review`, `research`, `writing-for-agents`) | All design skills (`impeccable`, `ui-ux-pro-max`, `taste-*`, `awesome-design-md`), `logo-design`, `playwright-cli`, `security-audit` | `src-tauri/src/{cli,headless,import,stream,mcp,http}`, related Rust tests, CLI docs                     |
| 2. Desktop UI/UX          | `impeccable`, `ui-ux-pro-max`, `taste-skill` (with `taste-copywriting`), `awesome-design-md`                                                                                                                                                                                                                                                                         | Superpowers, Karpathy, Matt Pocock packs, `logo-design`, `playwright-cli`, `security-audit`                                          | `src/` UI/stores/hooks/tests, minimal cookie IPC/core files if required, UI docs                        |
| 3. Brand & Logo (one-off) | `logo-design` only                                                                                                                                                                                                                                                                                                                                                   | Everything else                                                                                                                      | Only `src-tauri/icons/**` and `public/favicon.svg` if a real need exists; otherwise report no change    |
| 4. QA & Verification      | `playwright-cli` only                                                                                                                                                                                                                                                                                                                                                | All design skills, `logo-design`, `security-audit`                                                                                   | `scripts/qa/**` and Playwright test harness/runner; report only, do not hide failures                   |
| 5. Security & Release     | `security-audit` only                                                                                                                                                                                                                                                                                                                                                | All design skills, `logo-design`, `playwright-cli`                                                                                   | Targeted audit notes, release checksum scripts/verification, relevant release docs; no product redesign |

## Mandatory verification by change type

- **Rust core/CLI/MCP/stream/import:** `cargo fmt --check`, `cargo clippy --all-targets -- -D
warnings`, `cargo test`, `cargo build --bin ferro`, plus CLI `--help` and a runnable CLI or
  MCP smoke for the changed surface. Import/export changes also need round-trip,
  re-import and sentinel tests; negative OpenAPI/OAS 2.0 inputs must fail clearly.
- **React/TypeScript/UI:** `pnpm test:run`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`
  and `pnpm build`. UI behavior changes need focused component tests and browser evidence
  (via the QA harness when `playwright-cli` is assigned) at 1400x900 and 900x600, including
  keyboard/focus, empty/loading/error states and all affected themes.
- **Tauri IPC:** run both the frontend and Rust suites; test the invoke contract at the
  command boundary and keep payloads bounded.
- **Packaging/release:** `pnpm build:windows` when artifacts change, `pnpm verify:package`,
  `pnpm smoke:installer --installer nsis` (and MSI when elevated), checksum verification and
  documentation updates. Never invent installer evidence.
- **Before finishing any task:** run `git status`, review `git diff --stat`, and report
  exact checks, exit codes, skipped checks and remaining manual/external steps. Do not
  commit or push unless asked; show a Conventional Commit message suggestion.
