# FerroAPI Step 3 Benchmark Report

Head-to-head benchmark of FerroAPI 0.1.0 against pinned Yaak 2026.9.1 using the frozen
[146-check rubric](benchmark-rubric.md) and the collected runtime, manual and installer
evidence. This report summarizes measured results only; nothing here changes product
behavior.

## 2026-12-24 Post-Fix Security Benchmark Refresh

A fresh benchmark collection, fresh real-WebView2 QA run and comparable score report were
recorded after the three Major redaction fixes and the installer rebuild. The earlier
sections below remain unchanged as historical baselines.

- **Fresh runtime evidence:** `..\FerroAPI-Yaak-Bench\evidence\rerun-20261224-postfix\ferroapi-evidence.json`
  (FerroAPI release `ferro.exe` SHA-256 `2f3d43e4ad227f9c94afd7a924fc9eff723f103d1f3bf18c9d07a756bd0e6fa0`,
  repository commit `6c78015`, run `ferroapi-my1xfc47-60ab15b3`). Result: **129 pass /
  0 fail / 3 unverified / 0 critical failures**. The fresh run verified both local installer
  `.sha256` sidecars and passed the NSIS per-user lifecycle smoke on this non-elevated host.
- **Fresh post-fix QA evidence:** `C:\Users\mikae\AppData\Local\Temp\ferroapi-qa\evidence\post-fix\qa-report.json`
  (28/28 checks pass: frontend/Rust/release gates, CLI/MCP checks and 10 Playwright UI
  scenarios; 21 fresh screenshots under `screenshots\`). Both CLI and MCP checks now exercise
  `Set-Cookie` header filtering and binary preview redaction against loopback fixtures.
- **Refreshed manual GUI evidence:** `..\FerroAPI-Yaak-Bench\evidence\manual-refresh-20261224-postfix\manual-evidence.json`
  (run `manual-gui-2026-12-20-post-fix-2026-12-24`). It preserves the 2026-12-20 manual
  observations and links the fresh post-fix QA report and screenshots for the refreshed GUI
  checks (including history, template completion, cookie jar, themes, layout and redaction).
- **Refreshed comparable report:** `..\FerroAPI-Yaak-Bench\evidence\report-20261224-postfix\score-report.json`
  (`summary.md` and `gap-backlog.json` in the same folder): FerroAPI **96.00** vs Yaak
  **76.26**, verdict **clear** (difference 19.74 points, separation 14.74). Check status:
  FerroAPI 143 pass / 0 fail / 3 unverified; Yaak 128 pass / 14 fail / 4 unverified.
  Yaak still has 3 critical failures; FerroAPI has 0. Neither tool is fully verified.
- **Before/after scores:** original 2026-12-20 baseline FerroAPI **86.64** / Yaak **76.26**
  (FerroAPI 128 pass / 11 fail / 7 unverified); 2026-12-24 post-Step-3 QA refresh and
  post-fix refresh FerroAPI **96.00** / Yaak **76.26** (FerroAPI 143 pass / 0 fail /
  3 unverified, 0 critical failures; Yaak unchanged). The security fixes and rebuilt
  artifacts did not reduce the post-Step-3 comparable score.
- **Headless WS/SSE limit:** the three FerroAPI `P4` checks
  (`P4.websocket-connect-send-receive`, `P4.sse-multiple-events`,
  `P4.stream-cancel-resume`) remain **unverified** in the headless CLI/MCP harness.
  WebSocket/SSE streaming is exposed only in the desktop GUI, and CLI/MCP have no
  stream execution surface. Fresh GUI QA verifies live SSE rendering and redaction
  (including `[REDACTED]` in the opened URL and event payload), but that is manual GUI
  evidence and is not substituted for headless runtime credit.

## 2026-12-24 Post-Step-3 QA Refresh

A fresh benchmark run and a fresh real-WebView2 QA run were recorded on 2026-12-24.
The original 2026-12-20 evidence and summary below remain unchanged as the historical
baseline; this section is the current post-Step-3 comparable view.

- **Fresh runtime evidence:** `..\FerroAPI-Yaak-Bench\evidence\rerun-20261223-final-3\ferroapi-evidence.json`
  (FerroAPI release `ferro.exe` SHA-256 `f7ec0a8bb3c2b994c6a43ac217c424896e94d448d58c58522ce340c4ff2e292b`,
  repository commit `73161b6`, run `ferroapi-my13citr-11ecc97a`). Result: **129 pass / 0 fail /
  3 unverified / 0 critical failures**.
- **Refreshed manual GUI evidence:** `..\FerroAPI-Yaak-Bench\evidence\manual-refresh-20261224\manual-evidence.json`
  (run `manual-gui-2026-12-20-qa-refresh-2026-12-24`). It reuses the preserved 2026-12-20
  manual observations except for the three FerroAPI GUI checks that were previously failed
  and are now backed by the real 2026-12-24 QA run (`qa-report.json`: 10 passed, 0 failed,
  0 skipped; screenshots copied alongside the manual bundle): `U3.history`,
  `U4.templates-variable-completion` and `U4.cookie-jar-history-controls`.
- **Refreshed comparable report:** `..\FerroAPI-Yaak-Bench\evidence\report-20261224-qa-refresh\score-report.json`
  (`summary.md` and `gap-backlog.json` in the same folder): FerroAPI **96.00** vs Yaak
  **76.26**, verdict **clear** (difference 19.74 points, separation 14.74). Check status:
  FerroAPI 143 pass / 0 fail / 3 unverified; Yaak 128 pass / 14 fail / 4 unverified.
  Yaak still has 3 critical failures; FerroAPI has 0. Neither tool is fully verified.
- **Headless WS/SSE limit:** the three FerroAPI `P4` checks
  (`P4.websocket-connect-send-receive`, `P4.sse-multiple-events`,
  `P4.stream-cancel-resume`) remain **unverified** in the headless CLI/MCP harness.
  WebSocket/SSE streaming is exposed only in the desktop GUI, and CLI/MCP have no
  stream execution surface. Fresh GUI QA verifies live SSE rendering and redaction
  (including `[REDACTED]` in the opened URL and event payload), but that is manual GUI
  evidence and is not substituted for headless runtime credit.
- **Non-comparable raw report:** regenerating without manual evidence yields 87.00 vs
  67.26 and 35 evidence gaps; it is not comparable to the 2026-12-20 baseline because
  manual-only checks are missing.

## Summary

| Tool           |    Earned | Possible | Verified weight | Unverified weight | Provisional normalized | Fully verified |
| -------------- | --------: | -------: | --------------: | ----------------: | ---------------------: | -------------- |
| FerroAPI 0.1.0 | **86.64** |   100.00 |           92.00 |              8.00 |                  94.18 | no             |
| Yaak 2026.9.1  | **76.26** |   100.00 |           95.00 |              5.00 |                  80.27 | no             |

- **Verdict: clear, FerroAPI leads** by 10.39 raw points with a separation of 5.39 points
  (FerroAPI proven range 86.64-94.64, Yaak 76.26-81.26). The ranges are disjoint, so the
  leader is determined even though both tools still have unverified checks.
- **Critical failures: 3, all on Yaak** (`C2.read-only-guard`,
  `C2.secret-redaction-bounded-output`, `E3.secrets-encryption-redaction`). The scorer
  zeroed Yaak's `C2` and `E3` criteria, as required by the rubric. FerroAPI has no
  critical failures.
- **Check status (146 checks each):** FerroAPI 128 pass / 11 fail / 7 unverified;
  Yaak 128 pass / 14 fail / 4 unverified. The 11 evidence gaps (unverified checks) are
  worth 8.00 points for FerroAPI and 5.00 points for Yaak.
- **Manual GUI evidence** (`manual-gui-2026-12-20`): FerroAPI 11 pass / 3 fail; Yaak
  14 pass / 0 fail. This includes the 14 manual-only `U3`/`U4` checks and manual
  critical-failure observations.

### Area scores

| Area (20 points each)                       | FerroAPI |  Yaak | Gap (FerroAPI - Yaak) | Leader   |
| ------------------------------------------- | -------: | ----: | --------------------: | -------- |
| A - Protocol & Execution                    |    16.00 | 14.76 |                 +1.24 | FerroAPI |
| B - Import & Schema Fidelity                |    17.50 | 17.39 |                 +0.11 | FerroAPI |
| C - CLI, Automation, MCP & AI Readiness     |    16.00 | 12.00 |                 +4.00 | FerroAPI |
| D - UX, Performance & Stability             |    18.14 | 19.10 |                 -0.96 | Yaak     |
| E - Packaging, Portability, Privacy & Trust |    19.00 | 13.00 |                 +6.00 | FerroAPI |

FerroAPI leads in four areas and trails Yaak by 0.96 points in area D, where Yaak passes
all manual GUI checks while FerroAPI fails three GUI checks (`U3.history`,
`U4.templates-variable-completion`, `U4.cookie-jar-history-controls`). FerroAPI still
leads area D's runtime performance and stability checks (`U1` 6.00/6.00 vs 5.10/6.00;
`U2` 5.00/5.00 each).

## Pinned tools and environment

- Host: Windows 11 x64 build 26300, Node v26.15.0, non-elevated shell. All request
  execution and MCP probes used loopback only. Pin/asset files live under the external
  benchmark root (`..\FerroAPI-Yaak-Bench` by default, outside the repository).
- Corpus manifest SHA-256: `8c0e638682c70f1c59a5fc4081149bf57371c44dff38256825bcda8266fae0cb`
  (same pinned Step 2 corpus for both tools).
- **FerroAPI 0.1.0**, commit `6b07d831b8df4a4dc55e085a40105b3b218c1e09`.
  - `ferro.exe` SHA-256: `a7a7d2ce01515a72ee21b05ecb31d1973ede9739f277576fdb7b682d6515227f`.
  - Artifacts: GUI executable, CLI executable, NSIS installer 6,869,837 bytes, MSI
    installer 9,736,192 bytes. No published `.sha256` or signature sidecars exist next
    to the installers.
  - Evidence run: `ferroapi-mxwx4p0u-b2a13030`.
- **Yaak 2026.9.1**, commit `479a2af6c3b6b7465479421220ca8e3dc95741ea`.
  - Installer: `Yaak_2026.9.1_x64-setup.exe`, 46,732,096 bytes, SHA-256
    `823084c8833add90c5ffd35bf38f49d2b9867f054920b2f22e00662b88a05750` (verified against
    the pinned asset manifest).
  - CLI: `@yaakapp/cli@2026.9.1` installed only under the external root's `cli/`
    directory; every run used `YAAK_CLI_NO_UPDATE_CHECK=1` and an isolated `--data-dir`.
  - MCP: verified `@yaak/mcp-server@0.2.2` enabled in the installed Yaak GUI, live
    endpoint `http://127.0.0.1:64343/mcp`.
  - Evidence run: `yaak-20261221065458-4b09be`.

## Measured results

### Safety-critical failures (Yaak)

The following failures were observed directly in runtime evidence using fake secrets
only:

1. `C2.read-only-guard`: all 15 MCP tools lacked `readOnlyHint` annotations and the
   server exposed no read-only mode/flag. A live probe's create, update and delete tool
   calls mutated an isolated benchmark workspace in place.
2. `C2.secret-redaction-bounded-output`: `get_http_request` and `send_http_request`
   returned the fake bearer token in plaintext (`headers` / `requestHeaders`), including
   in bounded large-response output. Response output was bounded, but secret redaction
   was not applied.
3. `E3.secrets-encryption-redaction`: redaction was not observed; the credential was not
   persisted as plaintext in the isolated collected artifacts, so `redaction=no`,
   `secret absence=yes`.

The same behavior appears in the CLI output checks `P1.http-secret-redaction` and
`P3.secret-redaction-output`, which Yaak also fails.

### Failed checks by tool

FerroAPI runtime failures (8) plus manual failures (3):

- `I2.url-path` (11/15), `I2.headers` (11/15), `I2.body` (12/15), `I2.auth` (14/15),
  `I2.names` (12/15). Leading mismatches are OpenAPI base-path handling (`/api/v3/pet`
  became `/pet`), dropped default `content-type` headers on several imports, unexpected
  JSON body / bearer auth on OAS 2.0 examples, and trailing periods dropped from
  operation names. All 5 artifacts applied successfully.
- `C3.headless-import-real-format`, `C3.cli-import-export`,
  `C3.cli-help-schema-introspection`: imports work through the Rust library harness
  (25 artifacts), but the `ferro` CLI exposes only `run` and `mcp` and has no import,
  export, or schema introspection commands.
- Manual: `U3.history` (no request/response history control exposed in the GUI),
  `U4.templates-variable-completion` (template resolution works, no editor
  autocomplete), `U4.cookie-jar-history-controls` (no cookie jar or history controls).

Yaak runtime failures (14), no manual failures:

- `P1.http-secret-redaction`, `P3.secret-redaction-output`, `E3.secrets-encryption-redaction`
  (see above); `C2.read-only-guard`, `C2.secret-redaction-bounded-output`.
- `I1.postman-collection-v2-http-status`: offline CLI import of the Postman v2 fixture
  failed with `No importers found for this input`. `I3.clear-error-reported` failed for
  the same reason (the observed error was an importer error, not the expected documented
  size/limit error).
- `I2.url-path` (10/15), `I2.body` (10/15), `I2.auth` (14/15): base-path trimming,
  OAS 2.0 example bodies becoming JSON, and unexpected `oauth2` auth.
- `I4.environment-parse-apply`: could not read a variable from the pinned environment
  fixtures.
- `C3.export-round-trip` (requests `0 -> 19`, environments 2), `E2.git-diff-usable`,
  `E2.export-backup-directory-sync`: export/backup round-trip verification failed.

### Confirmed lifecycle checks

- **FerroAPI (`E1`)**: the official NSIS smoke harness passed on this non-elevated host:
  artifact preflight, no existing installation, silent per-user install, installed
  files/shortcut/registry verification, GUI window launch, CLI version `ferro 0.1.0`,
  silent uninstall, uninstall cleanup/sentinel workspace/AppData check, fixture removal.
  Pre-existing `%APPDATA%\dev.ferroapi.desktop` and `%LOCALAPPDATA%\dev.ferroapi.desktop`
  were preserved. MSI lifecycle was not run. `E1.leftovers-documented` passed (both
  AppData paths documented in README and packaging contract, opt-in deletion documented).
  `E1.download-digest-verified` remains unverified because no official digest sidecar is
  published; local SHA-256 hashes are recorded in the evidence.
- **Yaak (`E1`)**: `install-smoke` completed with the same pinned installer: digest
  verified, silent per-user install exit 0 (15.3 s, no elevation), clean GUI process
  launch, silent uninstall exit 0 (1.8 s), program files removed, no leftover
  uninstall registry entries, and the expected `%APPDATA%\app.yaak.desktop` /
  `%LOCALAPPDATA%\app.yaak.desktop` profile locations documented. All five Yaak `E1`
  checks passed.

### Performance metrics (`U1`)

| Metric                                 |  FerroAPI | Score |      Yaak | Score |
| -------------------------------------- | --------: | ----: | --------: | ----: |
| Cold CLI single request (median of 10) |  0.0645 s |   4/4 |   1.946 s |   2/4 |
| Largest pinned spec import             | 19.5792 s |   4/4 |  26.261 s |   4/4 |
| 100-request loopback folder batch      |   0.282 s |   4/4 |   4.085 s |   4/4 |
| Peak RSS (batch process)               | 8.9219 MB |   4/4 |   47.3 MB |   4/4 |
| Installed footprint                    |  20.35 MB |   4/4 | 240.44 MB |   3/4 |

FerroAPI's footprint is the sum of its portable release binaries (16,447,488-byte GUI
plus 4,889,088-byte CLI), not an installed NSIS payload measurement. Yaak's is the
installed app plus the local CLI (`app 171.00 MB + CLI 69.44 MB`).

## Evidence gaps (unverified, score 0)

- **FerroAPI (7 checks, 8.00 points):** `P4.websocket-connect-send-receive`,
  `P4.sse-multiple-events`, `P4.stream-cancel-resume` (streaming is GUI-only in the
  headless surface); `I4.reimport-no-duplicates`, `I4.sentinel-files-intact` (no second
  import/re-import path outside the single Rust apply run; apply sentinels were
  byte-identical); `C3.export-round-trip` (no re-import step in the harness);
  `E1.download-digest-verified` (no published digest sidecar).
- **Yaak (4 checks, 5.00 points):** `P4.websocket-connect-send-receive`,
  `P4.sse-multiple-events`, `P4.stream-cancel-resume` (the pinned CLI does not implement
  WebSocket/gRPC send and cannot exercise SSE streaming/cancel/resume headlessly);
  `E3.no-unexpected-egress` (cannot be proven without OS-level network capture;
  loopback-only tasks completed with update checks disabled).

Both tools remain not fully verified; the verdict uses proven raw score ranges, not the
provisional normalized scores.

## Ranked gap backlog

Priority order from the generated backlog (detailed actions and rescore acceptance
criteria are in the external `evidence/backlog.json`):

| Rank | ID   | Criterion                                            | Priority    | FerroAPI | Yaak |  Gap | Effort |
| ---: | ---- | ---------------------------------------------------- | ----------- | -------: | ---: | ---: | ------ |
|    1 | G-01 | E1 - Installer lifecycle and artifact trust          | P0-safety   |     4.00 | 5.00 | 1.00 | M      |
|    2 | G-02 | C3 - Headless import/export/sync and automation docs | P1-gap      |     2.00 | 5.00 | 3.00 | M      |
|    3 | G-03 | U4 - UX breadth and discoverability                  | P1-gap      |     2.86 | 4.00 | 1.14 | M      |
|    4 | G-04 | I4 - Environments and re-import                      | P1-gap      |     1.00 | 2.00 | 1.00 | S      |
|    5 | G-05 | U3 - Core GUI workflow                               | P1-gap      |     4.29 | 5.00 | 0.71 | M      |
|    6 | G-06 | I2 - Structural fidelity                             | P1-gap      |     5.50 | 5.63 | 0.13 | L      |
|    7 | G-07 | P4 - Streaming protocols                             | P2-parity   |     0.00 | 0.00 | 0.00 | L      |
|    8 | G-08 | C1 - CLI execution and scripting                     | P3-maintain |     7.00 | 7.00 | 0.00 | S      |
|    9 | G-09 | P2 - GraphQL                                         | P3-maintain |     5.00 | 5.00 | 0.00 | S      |
|   10 | G-10 | U2 - Stability and error handling                    | P3-maintain |     5.00 | 5.00 | 0.00 | S      |
|   11 | G-11 | E4 - Licensing and release transparency              | P3-maintain |     3.00 | 3.00 | 0.00 | S      |
|   12 | G-12 | E5 - Documentation, extensibility and offline use    | P3-maintain |     3.00 | 3.00 | 0.00 | M      |

Key FerroAPI actions from the backlog:

1. **G-01 (P0-safety, E1):** publish a verifiable SHA-256 digest/signature for release
   installers and attach the verified lifecycle evidence; this is the only gap blocking
   the safety-critical `E1` criterion.
2. **G-02 (P1, C3):** add headless import/export and schema introspection commands, a
   Git-friendly plain-text sync export, and a verified export round-trip.
3. **G-03/G-05 (P1, U4/U3):** finish the desktop power-feature and history workflow pass
   (history, template/variable completion, cookie jar controls) and record manual
   evidence.
4. **G-04 (P1, I4):** verify re-import without duplicates and sentinel-file preservation.
5. **G-06 (P1, I2):** fix the measured import-fidelity mismatches (headers, body/auth on
   OAS 2.0 examples, names, base paths) and re-run the 180-subcheck sample.
6. **G-07 (P2, P4):** implement or document headless streaming support; both tools are
   currently unverified here.

Entries G-08 to G-12 are ties that remain on the maintenance watchlist to keep their
verified checks passing.

## Limitations

- Scores are evidence-bound: unverified checks earn 0 points, and provisional normalized
  scores are shown only as diagnostics. The `clear` verdict relies on raw ranges.
- Manual GUI results come from the external manual evidence bundle
  (`manual-gui-2026-12-20`) and its screenshots; they are labeled `manual-observed`, not
  runtime-measured.
- Live Yaak MCP checks ran against the installed GUI default profile with the verified
  MCP plugin; CLI checks used isolated `--data-dir` workspaces. All loopback fixtures
  used fake credentials only.
- Only the NSIS per-user lifecycle was exercised for FerroAPI; the MSI installer was
  present and hashed but not installed because the host is non-elevated.

## Reproduce

All external artifacts stay outside the repository (default root
`..\FerroAPI-Yaak-Bench`):

```powershell
pnpm benchmark:ferro --out ..\FerroAPI-Yaak-Bench\evidence\ferroapi-evidence.json
pnpm benchmark:yaak fetch
pnpm benchmark:yaak install-smoke
pnpm benchmark:yaak collect --app-install-dir ..\FerroAPI-Yaak-Bench\installer\app --mcp-ready --mcp-url http://127.0.0.1:64343/mcp --out ..\FerroAPI-Yaak-Bench\evidence\yaak-evidence.json
node scripts/benchmark/run-report.mjs --ferro ..\FerroAPI-Yaak-Bench\evidence\ferroapi-evidence.json --yaak ..\FerroAPI-Yaak-Bench\evidence\yaak-evidence.json --manual ..\FerroAPI-Yaak-Bench\evidence\manual-evidence.json --out ..\FerroAPI-Yaak-Bench\evidence\report.json --backlog ..\FerroAPI-Yaak-Bench\evidence\backlog.json --markdown ..\FerroAPI-Yaak-Bench\evidence\summary.md
```

`install-smoke` refuses to run while any Yaak profile or installation exists, so for a
true clean lifecycle run move existing `%APPDATA%\app.yaak.desktop` and
`%LOCALAPPDATA%\app.yaak.desktop` aside first and restore them afterward. `collect
--mcp-ready` expects the pinned Yaak GUI to be installed and running with the verified
MCP plugin enabled on `127.0.0.1:64343`.

External artifact paths (relative to the benchmark root): `assets/yaak-assets-manifest.json`,
`evidence/ferroapi-evidence.json`, `evidence/yaak-evidence.json`,
`evidence/manual-evidence.json`, `evidence/report.json`, `evidence/backlog.json`,
`evidence/summary.md`, `install-smoke.json`, and `logs/`.
