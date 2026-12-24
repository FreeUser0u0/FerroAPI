# FerroAPI 30-Repository Benchmark Plan

- **Status:** Plan and frozen specification for the next benchmark iteration. The 30-repository
  run has **not** been executed yet, and Postman has **not** been evaluated. No numbers in
  this document are measured results.
- **Current measured benchmark:** `docs/benchmark-report.md` (12 pinned repositories,
  25 import artifacts, 146-check rubric v1). Those results and baseline evidence stay
  unchanged until a new, fully fresh 30-repository run exists.
- **Goal:** Compare FerroAPI, Yaak and, where permitted and technically supported, Postman
  on one pinned 30-repository corpus with fair, reproducible, headless-first methods.

## 1. Scope and rules

- Third-party files and run evidence stay outside the repository, for example under
  `..\FerroAPI-30-Repo-Bench\` (default suggestion) or `%TEMP%\ferroapi-30-repo-<run-id>`.
  Only metadata manifests, harness code and reports written by the maintainers belong in
  Git.
- Downloading corpus files is the only public-network step. Request execution, streams,
  mock/load tests and mutating calls use loopback fixtures only. Never send a real
  credential; use deterministic fake secrets that are checked for leaks.
- Never execute downloaded repository code, Postman pre-request/test scripts, Bruno
  scripts, Insomnia scripts or any imported collection logic. Importers treat source
  files as data only.
- A tool result is recorded as `pass`, `fail`, `unverified`, `na` or `blocked` with an
  evidence reference. Missing evidence earns zero points under the rubric; it is never
  filled in by estimate, proxy measurement or another tool's behavior.
- Do not edit measured scores by hand and do not mix scores from different rubric
  versions or corpus manifests in one comparison table.

## 2. 30-repository corpus specification

The corpus keeps the 12 repositories from the current manifest and adds 18 new
repositories, for 30 repositories total. The new corpus lives in a separate manifest
(`scripts/realworld/corpus/manifest-30.json` planned) so the current 25-artifact
manifest and its digest remain stable.

### 2.1 Repository selection criteria

Include a repository only when all of these are true:

1. It is a public GitHub repository pinned to one full commit SHA, with a stable raw URL
   for every selected file.
2. Its license permits use for testing and metadata citation (for example MIT,
   Apache-2.0, BSD-2-Clause/3-Clause or CC0-1.0). Record the SPDX identifier and the
   license file path from the pinned commit.
3. It contains at least one API definition, collection or schema that fits the strata
   below and is no larger than the existing 20 MiB per-file import cap.
4. The selected files can be read without login, API keys, scraping, submodules or
   executing repository code.
5. The effective content (by SHA-256) is not a duplicate of an already selected artifact,
   and the repository does not fill more than a reasonable share of a stratum.

Exclude repositories with unclear or missing licenses, real embedded credentials or
secrets, binaries-only API definitions, generated duplicate dumps, streaming downloads
that cannot be hashed reliably, or content whose use would require special terms review.
If a repository looks useful but fails a criterion, record it as a rejected candidate
with the reason; do not silently substitute a weaker file.

### 2.2 Strata for the 18 new repositories

| Stratum                     | New repos | Required coverage in the stratum                                                                                                                                                        |
| --------------------------- | --------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAPI 3.x (including 3.1) |         6 | one large >5 MiB spec, one 3.1/webhooks spec, one split `$ref` or multi-file layout, one YAML-anchor-heavy spec, one complex auth (OAuth2/OIDC/apiKey/cookie), one small clean baseline |
| Swagger 2.0                 |         2 | `basePath`, body/formData parameters, API-key or basic auth                                                                                                                             |
| Postman collection          |         4 | v2.0/v2.1, nested folders, path variables, scripts present but **never executed**, variables/environments                                                                               |
| Insomnia export             |         2 | v4 JSON export with environments and at least one nested folder                                                                                                                         |
| Bruno collection            |         2 | one `.bru` folder collection and one YAML/YML collection, with folder environments                                                                                                      |
| GraphQL schema              |         2 | one SDL schema and one schema with descriptions/directives and typed arguments                                                                                                          |
| **Total new**               |    **18** | plus the 12 existing repositories = **30**                                                                                                                                              |

Each new repository contributes one primary artifact; a second artifact is allowed only
when it adds a distinct format or edge case and the selection log names it before any
tool run. Keep artifact paths relative, `SHA-256`-hashed and byte-counted in the
manifest. The manifest stores no absolute machine paths.

### 2.3 Freeze and review process

1. Fill a candidate table with repository, commit SHA, SPDX license, file paths, sizes,
   SHA-256, strata and edge-case tags.
2. Check public raw URLs and verify every digest before a tool sees the files.
3. Run the parser-independent manifest validator: unique digests, allowed strata, file
   size and total corpus budget (target at most 150 MiB), no absolute or traversal paths.
4. Commit the metadata manifest and record its canonical SHA-256 as the corpus digest.
   Change the digest only by starting a new run with a new manifest revision; never edit
   files after one tool has been measured.

## 3. Fair harness rules

### 3.1 Pinned versions and host metadata

Record in every evidence document:

- exact product name and version, commit SHA where available, and SHA-256 of the
  executable or installer used;
- host OS build, architecture, CPU/RAM summary, Node version and pnpm version;
- corpus manifest digest, rubric version, harness script commit and fake-secret run id;
- every command-line argument (secrets and tokens never appear in command records).

Pin all three tools before the first run: FerroAPI from the tested commit, Yaak from the
existing pinned `2026.9.1` assets unless a new pin is approved and re-verified, and
Postman only from an official distribution whose version and digest are recorded. Do
not auto-update any tool during the run.

### 3.2 Same surface, same task, same inputs

- Compare documented non-interactive surfaces: CLI subcommands, headless import/export,
  schema introspection, HTTP/GraphQL execution and MCP where the tool exposes them.
  GUI-only features are scored only in the separately labeled manual `U3`/`U4` checks,
  never mixed into headless checks.
- Every tool receives the same input artifact and the same task definition. Use each
  tool's own documented importer/exporter; do not pre-convert an input into a tool's
  native format for one tool only.
- If a tool lacks a documented headless path for a check, record `unverified` (or `na`
  when the rubric says so) with the reason. Do not simulate the step with GUI automation
  to make the score look better, and do not special-case expected mismatches after seeing
  results.
- Shared fixture servers, fake secrets, timeouts, response caps and request order are
  identical. Generated HTTP/GraphQL fixtures still use loopback placeholders.
- Each run uses a fresh isolated workspace/profile/data directory and a fresh port.
  Isolate tool configuration from the user's normal profile (FerroAPI uses temporary
  workspaces, Yaak uses `--data-dir`, Postman runs only in a disposable external root if
  approved).
- Disable update checks and telemetry where the tool allows it. Record when a tool
  cannot disable them; egress checks without OS-level capture remain `unverified`.

### 3.3 Measurement and scoring

- Performance checks use the existing rubric definitions: cold single request median of
  10 runs, repeated import timing for the agreed large spec, 100-request loopback batch,
  peak RSS and installed footprint. Record warm-up rules, process isolation and exact
  commands.
- Run the tools on the same host in one measurement window. To reduce drift, interleave
  repeated performance runs in a fixed alternating order and record the order.
- Repeat the full functional collection twice from clean workspaces. Report both runs,
  resolve discrepancies by inspecting raw evidence, and never overwrite a failed run with
  a later passing one without keeping both.
- Score only with the frozen rubric implementation and tests. `unverified` and `failed`
  checks earn zero points; ranges use verified weight as defined in
  `docs/benchmark-rubric.md`.

### 3.4 Tool-specific execution notes

**FerroAPI**

- Build from the tested commit using the project commands; hash `ferro.exe`,
  `FerroAPI.exe` and installers.
- Use `ferro` CLI/MCP against disposable workspaces. Installer lifecycle uses the
  existing smoke harness; MSI requires an elevated shell and stays `blocked` without it.
- GUI manual checks use the documented QA harness and inspected screenshots, labeled
  `manual-observed` with timestamps and paths outside Git.

**Yaak**

- Reuse the pinned assets and isolated install/CLI layout under the external benchmark
  root, with `YAAK_CLI_NO_UPDATE_CHECK=1` and a fresh `--data-dir` per run.
- MCP checks require the pinned GUI plus verified MCP plugin on loopback. Do not
  automate the Yaak GUI for headless checks; manual GUI checks are separate.
- Do not install Yaak globally or reuse the user's real profile. The installer smoke test
  refuses to run while real Yaak profiles exist; move profiles aside only with the
  documented backup/restore procedure.

**Postman**

- **Do not run Postman yet.** Postman desktop and its cloud services are proprietary and
  governed by Postman's terms. This plan does not authorize GUI automation, account
  creation, private API use, scraping, license circumvention or bypassing rate limits.
- First complete a terms and support review. Only an official, documented, permitted
  headless interface may be used. If the official CLI requires an account, API key,
  cloud upload or terms acceptance that the benchmark cannot satisfy safely, record
  Postman as `blocked` with the exact reason and leave its scores blank.
- `newman` is the open-source Postman collection runner, not the full Postman desktop
  product. If it is used, label the row explicitly as "Postman ecosystem via Newman
  `<version>`", pin it with a digest, and score only the collection-runner checks it can
  actually perform. Do not credit desktop-only features or present Newman numbers as
  Postman desktop numbers.
- Never evaluate imported Postman scripts. Fake secrets only; no cloud workspace sync or
  real API calls.

## 4. Rubric mapping for 30 repositories

Rubric v1 (`docs/benchmark-rubric.md`, 146 checks) stays frozen for the existing
12-repository report. Because the number of import artifacts grows beyond the v1
one-check-per-artifact mapping, the 30-repository run needs a versioned rubric update
before any measurement starts:

- Proposed `rubric-v2-30`: keep the five 20-point areas, 100-point total, binary/metric
  scoring formulas and critical-failure zeroing from v1.
- Keep area B at 20 points but re-balance its criteria: `I1` parse coverage by stratum
  (all artifacts in each stratum must parse or match the documented negative outcome),
  `I2` structural fidelity on the frozen 15-request sample per field with stratified
  coverage, `I3` invalid/oversized-input handling, and `I4` environment apply, re-import
  idempotency and sentinel preservation.
- Update `scripts/benchmark/lib/rubric.mjs` and its tests first; publish a crosswalk from
  v1 check ids to v2 check ids. Any change discovered during a tool run requires a new
  rubric version and a rerun from the start, not a post-hoc tweak.
- Report v1 and v2 scores in separate tables. Do not compare a v2 score against the
  existing v1 `86.64` / `76.26` results as if they used the same scale.

## 5. Evidence layout and runbook

All run artifacts stay outside the repository:

```text
<benchmark-root>/
  corpus/30-repos/                 verified third-party files (never committed)
  assets/                          pinned installers and manifests
  install/                         isolated tool installations/data dirs
  evidence/
    ferroapi-30.json               validated ToolEvidence
    yaak-30.json                   validated ToolEvidence
    postman-30.json                only if the terms review allows a run
    manual-evidence-30.json        U3/U4 observations plus screenshot paths
    report-30.json / summary-30.md
  logs/
  runs/<run-id>/                   temp workspaces owned by the harness
```

Target command sequence once the 30-repository manifest and runner flags exist (verify
each command's `--help` before using it; these flags are planned, not yet implemented):

```powershell
node scripts\realworld\lib\fetch-corpus.mjs --manifest scripts\realworld\corpus\manifest-30.json --corpus ..\FerroAPI-30-Repo-Bench\corpus\30-repos
node scripts\benchmark\run-ferro.mjs --corpus ..\FerroAPI-30-Repo-Bench\corpus\30-repos --out ..\FerroAPI-30-Repo-Bench\evidence\ferroapi-30.json
node scripts\benchmark\run-yaak.mjs collect --corpus ..\FerroAPI-30-Repo-Bench\corpus\30-repos --out ..\FerroAPI-30-Repo-Bench\evidence\yaak-30.json
node scripts\benchmark\run-report.mjs --ferro ..\FerroAPI-30-Repo-Bench\evidence\ferroapi-30.json --yaak ..\FerroAPI-30-Repo-Bench\evidence\yaak-30.json --manual ..\FerroAPI-30-Repo-Bench\evidence\manual-evidence-30.json --out ..\FerroAPI-30-Repo-Bench\evidence\report-30.json --markdown ..\FerroAPI-30-Repo-Bench\evidence\summary-30.md
```

Pre-flight checklist before an official run:

- [ ] 30 repositories selected, all licenses checked, manifest validator passes.
- [ ] All corpus digests verified; corpus digest recorded.
- [ ] Rubric v2 implementation, tests and crosswalk committed.
- [ ] Tool pins and Postman terms decision recorded.
- [ ] Host and shell metadata captured; loopback fixture ports free.
- [ ] Existing user profiles backed up; external roots empty.
- [ ] Two clean runs completed for every allowed tool; raw evidence validated.
- [ ] Fresh manual GUI evidence captured and screenshots inspected.
- [ ] Report generated outside Git; only the reviewed summary and methodology are added
      to docs/README, with no fabricated or placeholder numbers.

## 6. README-ready comparison table template

Use this block in `README.md` or a linked benchmark summary only after fresh evidence is
available. Replace every placeholder with measured values and the exact evidence path.
Keep the status line honest while the run is pending.

```markdown
## 30-repository benchmark (rubric v2, [measured / pending])

Status: [pending - not yet run / measured on YYYY-MM-DD from `<external-evidence-path>`].
Corpus: 30 pinned GitHub repositories ([N] import artifacts, manifest SHA-256 `...`).
Method: same external frozen corpus, headless CLI/MCP surfaces, loopback fixtures with
fake secrets, duplicated clean runs, and the frozen `rubric-v2-30` scorer. GUI-only
checks are reported separately as manual observations.

| Tool (version, executable SHA-256)      | Surface tested                              | Repositories / artifacts parsed | I2 fidelity (subchecks) | Critical failures | Earned score (verified weight, range) | Verdict                                       |
| --------------------------------------- | ------------------------------------------- | ------------------------------- | ----------------------- | ----------------- | ------------------------------------- | --------------------------------------------- |
| FerroAPI [version] ([hash])             | CLI / MCP / manual GUI                      | [N]/30 repos, [M]/[T] artifacts | [passed]/[total]        | [N]               | [score] ([verified]%, [low]-[high])   | [pending / lead / trail / tie / insufficient] |
| Yaak [version] ([hash])                 | CLI / MCP / manual GUI                      | [N]/30 repos, [M]/[T] artifacts | [passed]/[total]        | [N]               | [score] ([verified]%, [low]-[high])   | [pending / lead / trail / tie / insufficient] |
| Postman [version or "blocked"] ([hash]) | [official headless surface / not evaluated] | [N]/30 or not evaluated         | [passed]/[total] or n/a | [N] or n/a        | [score] or not scored                 | [blocked / ...]                               |

Limitations: scores are evidence-bound (unverified checks earn zero); manual GUI checks
come from inspected screenshots and are labeled manual-observed; streaming, egress and
Postman coverage remain limited as documented in `docs/benchmark-30-repos-plan.md` and
the generated report. Postman numbers are included only when an official permitted
headless path was run; otherwise the row is marked blocked with the reason.
```

Before publishing the block:

- Show `pending` instead of numbers if any tool run, manifest digest or manual review is
  missing.
- Never paste placeholder scores or partial Postman runs into README as results.
- Keep the detailed methodology, limitations, corpus manifest and reproducibility
  commands in the linked benchmark doc; the table is a summary, not the evidence.

## 7. Acceptance criteria for the 30-repository iteration

1. Exactly 30 verified repositories and the committed metadata manifest reproduce on a
   clean checkout (only raw pinned downloads needed).
2. All allowed tools run on the same corpus and tasks with pinned versions and isolated
   profiles; Postman is either measured through an approved documented surface or marked
   `blocked` with no score.
3. Two clean functional runs and the rubric performance runs complete; evidence JSON
   validates and every pass/fail has a raw evidence reference.
4. Any critical safety failure is reproduced and recorded, not waived.
5. The final report, any README snippet and the limitations are generated from fresh
   evidence; baseline 12-repository results remain untouched.
