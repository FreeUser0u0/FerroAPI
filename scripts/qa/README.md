# FerroAPI QA harness

Repeatable verification for FerroAPI. Everything this harness creates stays outside
the repository (temp workspaces and `%TEMP%\ferroapi-qa` reports).

## Run

From the repository root:

```powershell
node scripts/qa/run.mjs                 # gates + CLI/MCP + browser UI
node scripts/qa/run.mjs --skip-browser  # gates + CLI/MCP only
node scripts/qa/run.mjs --only gates    # quality gates and release verification
node scripts/qa/run.mjs --only cli      # real ferro.exe + MCP on loopback
node scripts/qa/run.mjs --only ui       # real Tauri debug app via WebView2 CDP
```

Package scripts: `pnpm qa:all`, `pnpm qa:gates`, `pnpm qa:cli`, `pnpm qa:ui`.

Options:

- `--only gates,cli,ui` / `--skip gates` - select suites.
- `--skip-browser` - alias for `--skip ui`.
- `--out-dir <folder>` - report and screenshot folder (default `%TEMP%\ferroapi-qa`).

Exit codes: `0` every step passed, `1` at least one step failed, `2` usage or setup error.

## What is checked

- **gates**: `pnpm test:run`, `typecheck`, `lint`, `format:check`, `build`; `cargo fmt --check`,
  `clippy --all-targets -- -D warnings`, `test`, `build --bin ferro`; release package and
  checksum verification when the Windows release artifacts are present. Installer lifecycle
  checks (`smoke:installer`) are never run here.
- **cli**: help/schema and usage errors, Postman import/export round-trip, malformed OpenAPI
  and Swagger 2 rejection, re-import conflicts with sentinel SHA-256 checks, `ferro run`
  read-only + redaction + bounded preview, MCP `--read-only` guard and sanitized output,
  stream capability honesty and corrupted workspace handling.
- **ui** (requires `cargo build --manifest-path src-tauri/Cargo.toml --bin ferro-api` and a
  free port 1420): launches the debug app through Vite with WebView2 remote debugging,
  attaches the local `@playwright/cli`, and drives it at 1400x900 and 900x600. The app
  config folder `%APPDATA%\dev.ferroapi.desktop` is backed up before the run and restored
  afterwards. Failed scenarios are retried once and marked flaky when the retry passes.

## Reports

`qa-report.json` and `qa-report.md` contain the overall exit code, per-step status, command,
exit code, duration, attempts/flaky flags, errors, evidence and the repository
`git status`/`diff --stat` before and after the run. UI screenshots go to
`<out-dir>/screenshots/`. Installer lifecycle checks (`smoke:installer`) are never run and
are listed as skipped/not-run in the report notes.

## Notes

- Fake secrets only; the harness never reads real credentials.
- The UI suite needs the debug app built from the current tree. It fails fast when the
  binary is missing or port 1420 is already in use.
- The harness does not commit, push or install anything globally.
