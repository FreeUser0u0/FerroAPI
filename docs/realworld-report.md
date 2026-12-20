# Real-World Validation Report

- **Date:** 2026-12-19
- **Base commit:** `1298b47` (`feat: add Windows packaging and installer verification`)
- **Scope:** Step 2 real-world validation of import, workspace, HTTP, GraphQL, CLI and MCP behavior
- **Status:** Complete. Two findings were confirmed and fixed (F1, F2). No P0 or P1 issues were found.

## 1. Summary

| Area                                 | Result                                                  |
| ------------------------------------ | ------------------------------------------------------- |
| Pinned GitHub repositories           | 12                                                      |
| Verified repository files / bytes    | 64 / 32,552,577                                         |
| Import artifacts parsed              | 25 / 25                                                 |
| Import formats                       | 5 (OpenAPI, Swagger, Postman, Insomnia, Bruno)          |
| Planned requests                     | 3,102                                                   |
| Environment files                    | 13 total, 12 parsed, 10 applied                         |
| GraphQL schemas / generated payloads | 2 / 12                                                  |
| Generated HTTP / GraphQL requests    | 16 / 12                                                 |
| Import apply operations              | 3,118 created, 6 skipped, 0 overwritten, 0 apply errors |
| 20 MiB rejection probe               | Rejected with `INVALID_INPUT` in 0.03 ms                |
| HTTP / GraphQL checks                | 404 / 404 passed (pre-fix baseline)                     |
| Post-fix imported HTTP run           | 109 / 109 requests succeeded, 0 empty URLs              |
| CLI stress checks                    | 76 / 76 passed                                          |
| MCP stress checks                    | 39 / 39 passed                                          |
| New findings                         | F1 (P2) and F2 (P3), both fixed                         |
| P0 / P1 findings                     | None                                                    |

## 2. Safety and Methodology

- Third-party files live outside the repository at the Desktop corpus folder
  (`<corpus-root>`, resolved from `defaultCorpusRoot: "../FerroAPI-RealWorld-Corpus"`).
  The committed manifest contains
  repository names, pinned commit SHAs, licenses, relative paths, sizes and SHA-256
  digests, but no third-party file contents.
- Every corpus file was downloaded from a pinned `raw.githubusercontent.com` commit and
  verified against the manifest before use. No repository was cloned and no downloaded
  repository code was executed.
- All import, workspace and HTTP runs used fresh copies under
  `%TEMP%\ferroapi-realworld-<run-id>`. No real user workspace was modified. Sentinel
  files were hashed before and after import/apply and CLI/MCP runs.
- POST, PUT, PATCH and DELETE traffic went only to local loopback servers. The generated
  and imported HTTP suites rewrote remote hosts to `{{base_url}}` loopback placeholders.
  The only public network traffic was pinned GET downloads of corpus files.
- Fake secrets were generated per HTTP/stress run. Captured stdout, stderr, logs, reports
  and server memory were scanned for them. No secret value was printed or committed.
- The import harness only reads corpus files as data. It never evaluates Postman scripts,
  Bruno scripts, Insomnia scripts or any other downloaded code.
- Temp cleanup is limited to direct children of the OS temp folder whose names start with
  `ferroapi-realworld-`. The Desktop corpus is never removed by the harness.

## 3. Corpus

### 3.1 Repositories

| Repository                       | Commit         |    License | Files |      Bytes |
| -------------------------------- | -------------- | ---------: | ----: | ---------: |
| `swagger-api/swagger-petstore`   | `5cb909fc7780` | Apache-2.0 |     2 |     34,522 |
| `readmeio/oas-examples`          | `060d4ffbbe63` |        MIT |     7 |    634,020 |
| `APIs-guru/openapi-directory`    | `f04b8d0bcd39` |    CC0-1.0 |     3 |  8,888,842 |
| `github/rest-api-description`    | `35c4e8c04250` |        MIT |     2 | 14,691,942 |
| `OAI/OpenAPI-Specification`      | `4f86429f134f` | Apache-2.0 |     4 |     27,339 |
| `postmanlabs/newman`             | `8fbb2eb43860` | Apache-2.0 |    14 |     33,593 |
| `Kong/insomnia`                  | `ab9dd5e3c389` | Apache-2.0 |     2 |     39,467 |
| `usebruno/bruno`                 | `091c4634fb38` |        MIT |    20 |      3,295 |
| `trevorblades/countries`         | `5a150acb0ef9` |        MIT |     2 |     10,448 |
| `octokit/graphql-schema`         | `35101cbbe5e9` |        MIT |     2 |  1,520,628 |
| `postmanlabs/postman-collection` | `42072b6c56ea` | Apache-2.0 |     4 |     37,262 |
| `stripe/openapi`                 | `6354f2762cfe` |        MIT |     2 |  6,631,219 |

The checked-in manifest is `scripts/realworld/corpus/manifest.json`. Its default corpus
root is `../FerroAPI-RealWorld-Corpus`, resolved relative to the repository root, so the
committed manifest contains no machine-specific absolute path. Use `--corpus <dir>` to
override it.

### 3.2 Import Artifacts

| Artifact                                | Format      | Requests | Folders | Environments | Warnings |
| --------------------------------------- | ----------- | -------: | ------: | -----------: | -------: |
| `swagger-petstore-openapi`              | OpenAPI 3   |       19 |       3 |            1 |        8 |
| `oas-examples-2.0-petstore`             | Swagger 2   |       20 |       3 |            1 |        8 |
| `oas-examples-2.0-petstore-expanded`    | Swagger 2   |        4 |       1 |            1 |        0 |
| `oas-examples-3.0-petstore`             | OpenAPI 3   |       20 |       3 |            1 |        8 |
| `oas-examples-3.0-star-trek`            | OpenAPI 3   |      120 |      40 |            1 |        0 |
| `oas-examples-3.0-request-examples`     | OpenAPI 3   |       11 |       4 |            1 |        0 |
| `oas-examples-3.1-train-travel`         | OpenAPI 3.1 |        7 |       4 |            1 |        7 |
| `openapi-directory-github-1.1.4`        | OpenAPI 3   |      845 |      32 |            1 |        2 |
| `openapi-directory-adafruit-2.0.0`      | Swagger 2   |       71 |      11 |            1 |        0 |
| `rest-api-description-github`           | OpenAPI 3   |    1,307 |      46 |            1 |        2 |
| `oai-v3.0-pass-petstore`                | OpenAPI 3   |        3 |       1 |            1 |        0 |
| `oai-v3.0-pass-petstore-expanded`       | OpenAPI 3   |        4 |       1 |            1 |        0 |
| `oai-v3.0-pass-uspto`                   | OpenAPI 3   |        3 |       2 |            1 |        0 |
| `newman-sample-collection`              | Postman     |        3 |       0 |            0 |        0 |
| `newman-overrides-collection`           | Postman     |        1 |       0 |            0 |        0 |
| `newman-multi-level-folders-v2`         | Postman     |        6 |       4 |            0 |        0 |
| `newman-redirect-with-body`             | Postman     |        4 |       0 |            0 |        0 |
| `newman-globals-env-data-files`         | Postman     |        2 |       0 |            1 |        0 |
| `insomnia-v4-export`                    | Insomnia v4 |       13 |       1 |            2 |        0 |
| `bruno-migrate-to-yml-collection`       | Bruno       |        3 |       1 |            2 |        0 |
| `bruno-generate-docs-collection`        | Bruno       |        5 |       2 |            3 |        0 |
| `postman-collection-v2-http-status`     | Postman     |        7 |       4 |            0 |        1 |
| `postman-collection-nested-v2`          | Postman     |        6 |       4 |            0 |        0 |
| `postman-collection-nested-v2-no-names` | Postman     |        6 |       2 |            0 |        0 |
| `stripe-openapi3`                       | OpenAPI 3   |      612 |       1 |            1 |        1 |

Formats: OpenAPI 3 (10), OpenAPI 3.1 (1), Swagger 2 (3), Postman (8), Insomnia (1),
Bruno (2).

### 3.3 Environment Files

Thirteen Postman/Bruno environment files were pinned:

- Ten applied successfully (Newman overrides, data-file, disabled/duplicates,
  escaped-formdata, globals+env+data, and five Bruno environments).
- Two parsed but contained invalid variable keys (slashes):
  `newman-env-bom-slash` and `newman-env-slashed-names`. These are the F2 reproduction.
- One negative fixture (`newman-env-inherited-entities`) was expected to fail parsing and
  was correctly rejected with `PARSE` / `The document is not a supported import format`.

### 3.4 GraphQL and Generated Fixtures

- Schemas: `trevorblades/countries` (`src/schema.ts`) and
  `octokit/graphql-schema` (`schema.graphql`).
- Payloads: 12 generated `.ferro.json` requests, split between the Countries and GitHub
  schemas, with variables and operation names.
- Generated HTTP fixtures: 16 requests covering GET, POST, PUT, PATCH, DELETE, HEAD,
  redirects, gzip, chunked responses, binary bodies, multipart uploads, large responses,
  timeouts, HTTP 404/500, and secret redaction.
- A 20 MiB + 1 byte import probe is generated at run time, not committed.

## 4. Harness

Checked-in harness files:

```text
scripts/realworld/
  run-imports.mjs
  run-http.mjs
  lib/
    exec.mjs
    fetch-corpus.mjs
    fs-util.mjs
    http-server.mjs
    manifest.mjs
    workspace.mjs
  corpus/
    manifest.json
    generated/
      fixtures/upload.txt
      graphql/  (12 payloads)
      http/     (16 requests)
  stress/
    run-cli.mjs
    run-mcp.mjs
    lib/
      cli.mjs
      fixtures.mjs
      mcp.mjs
      report.mjs
src-tauri/tests/realworld_corpus.rs
```

Package scripts:

```powershell
pnpm realworld:fetch          # verify or download the pinned corpus
pnpm realworld:imports        # ignored Rust corpus test, 3 runs by default
pnpm realworld:http           # loopback HTTP/GraphQL matrix, 3 runs by default
pnpm realworld:stress:cli     # CLI stress suite
pnpm realworld:stress:mcp     # MCP stress suite
```

The Rust integration test is ignored by default, so `cargo test` never requires the
Desktop corpus. The Node runners build a runtime manifest with absolute paths and invoke
it with `-- --ignored`. Runtime environment variables are
`FERRO_REALWORLD_RUNTIME_MANIFEST`, `FERRO_REALWORLD_RESULTS`,
`FERRO_REALWORLD_RUN_ROOT` and `FERRO_REALWORLD_APPLY`.

## 5. Results

### 5.1 Import and Apply

- All 25 artifacts parsed with the expected format and produced 3,102 planned requests.
- 3,118 request files were created, 6 were skipped, 0 were overwritten, and there were no
  apply errors.
- 37 import warnings were recorded. They were expected feature warnings (for example,
  OAuth2 imported as a bearer placeholder, unsupported binary bodies, or unsupported
  methods).
- The 20 MiB + 1 byte probe was rejected with `INVALID_INPUT`,
  `The import file is too large`, detail `Limit: 20 MiB`.
- Generated and imported sentinel files were unchanged after apply.

Performance medians (3 runs, debug test build):

| Stage                  |        Median |
| ---------------------- | ------------: |
| Corpus verification    |  2,057.011 ms |
| Parse all artifacts    |  2,263.360 ms |
| Apply all plans        | 41,710.546 ms |
| 20 MiB rejection probe |      0.027 ms |
| Full ignored test      | 46,854.122 ms |

Apply time is dominated by creating 3,118 files in a debug build. The three largest
artifacts account for about 41.2 s of the 41.7 s apply total:
`rest-api-description-github` (17,091 ms, 1,307 files),
`openapi-directory-github-1.1.4` (11,275 ms, 846 files) and
`stripe-openapi3` (8,112 ms, 613 files).

### 5.2 HTTP and GraphQL

Pre-fix baseline (Agent 1):

- 28 generated requests per pass, 3 passes, 25 succeeded and 3 failed as expected
  (timeout, HTTP 404, HTTP 500).
- Imported workspace: 109 request files, 107 responses, 2 failures. Both failures were
  the F1 empty-URL Postman requests.
- 404 checks, 0 failed.
- 198 loopback server log entries, 36 GraphQL calls, 3 multipart uploads.
- 15 of 25 imported artifacts were exported for the HTTP suite; all 25 were parsed and
  applied.
- Targeted runs: default environment exit 0, `--var` override exit 0, missing variables
  exit 1 with `INVALID_INPUT` / `Missing environment variables`.

Post-fix verification:

- `importedRequestFiles: 109`, `importedResponses: 109`, `importedErrors: 0`,
  `importedEmptyUrlFiles: 0`.
- 148 checks, 0 failed.
- 12 GraphQL calls and 1 multipart upload in the single post-fix pass.

Performance medians:

| Measurement                      |   Median |
| -------------------------------- | -------: |
| Generated HTTP/GraphQL pass      |   277 ms |
| Imported workspace run           |   558 ms |
| Export 15 imported artifacts     | 6,526 ms |
| Targeted default-environment run |    61 ms |
| Targeted `--var` override run    |    38 ms |
| Targeted missing-variables run   |    29 ms |

### 5.3 CLI Stress

- 76 / 76 checks passed.
- 25 CLI invocations, 25 masked logs.
- Covered single request, folder and whole workspace; default and explicit environments;
  repeated `--var` (last value wins); secret override redaction; missing variables;
  setup errors; `--fail-fast`; HTTP 404/500; timeout/connect errors; invalid GraphQL;
  large response preview/cap; and the JSON report schema.
- Imported workspace baseline was 109 requests, 107 succeeded and 2 expected F1 failures.
  After the fix, the post-fix HTTP run is 109 / 109.

Latency medians (3 samples, one complete CLI process per sample):

| Scenario           | Median |
| ------------------ | -----: |
| One request        |  34 ms |
| Folder             |  43 ms |
| Large response     |  68 ms |
| Imported workspace | 149 ms |

### 5.4 MCP Stress

- 39 / 39 checks passed.
- Four clients: legacy read/write, modern `2026-07-28`, `--read-only`, and framing.
- Covered legacy initialize/pre-init gating, ping, notifications, unknown methods,
  fixed tool order and closed schemas, `workspace_tree`, `request_get`,
  `environments_list`, `request_run`, modern discovery/metadata, unsupported versions,
  invalid params, blank/CRLF lines, malformed JSON, invalid shapes, oversized lines,
  EOF exit 0, and read-only behavior.
- `request_get` and `environments_list` exposed no auth, header, body, GraphQL query,
  variables, operation-name or environment values. Absolute workspace roots were
  replaced with `<workspace>`.
- Workspace tree SHA-256 was identical before and after
  (`c3342a2360346db83e7ffa51baaa9f8e3e86792286f3595e0e4a781730d07593`), with 12 files and
  an unchanged `.ferroapi` tree. Both sentinel files were unchanged.
- 10 loopback requests were observed, exactly the expected count; one carried the
  overridden fake secret and all others made no network requests.

Latency medians (4 samples, sequential JSON-RPC exchange):

| Method              |    Median |
| ------------------- | --------: |
| `tools/list`        | 0.1365 ms |
| `workspace_tree`    | 0.3929 ms |
| `request_get`       | 0.5045 ms |
| `environments_list` | 0.9647 ms |
| `request_run`       | 4.0892 ms |

## 6. Findings and Fixes

### F1 — Postman string-form `request` imported with an empty URL

- **ID / severity / area:** F1 / P2 / Postman import
- **Status:** Fixed
- **Reproduction:** Import the pinned
  `postmanlabs/postman-collection@42072b6c56ea` file
  `examples/collection-v2.json` (`postman-collection-v2-http-status`). Its `200 ok` and
  `400 bad request` items use the Postman v2.0 shorthand `"request": "https://..."`.
- **Expected:** The string-form request imports with its URL, or is rejected with a clear
  warning.
- **Actual before fix:** Import/export reported success, but both request files had empty
  URLs. The imported workspace ran 109 requests with 107 responses and 2 `INVALID_URL`
  failures.
- **Root cause:** `parse_items` accepted `item.request` only when it was a JSON object.
  A string URL failed `is_object()`, so the parser fell back to the outer item and lost
  the URL.
- **Fix:** `src-tauri/src/import/postman.rs` now parses a string-form `request` as a GET
  request through `parse_url_request`, preserving query parameters, placeholders, the
  outer item name, description and auth. Object-form requests and folder inheritance are
  unchanged.
- **Regression test:**
  `import::postman::tests::parses_string_form_requests_as_get_with_outer_auth`.
  It failed before the fix with `left: ""`, `right: "https://example.test/status/200"`.
- **After fix:** Post-fix HTTP run root
  `%TEMP%\ferroapi-realworld-http-mxuxqssz-4c631ed7` reports
  `importedEmptyUrlFiles: 0`, 109 request files, 109 responses, 0 errors and 148 / 148
  checks passed. An independent Agent 4 run
  (`%TEMP%\ferroapi-realworld-http-mxvecs09-1dc9c6f4`) repeated 109 / 109 responses,
  0 empty URLs and 148 / 148 checks passed.

### F2 — Invalid environment keys left empty environment files

- **ID / severity / area:** F2 / P3 / environment import apply
- **Status:** Fixed
- **Reproduction:** Import the pinned `postmanlabs/newman@8fbb2eb43860` environment files
  `newman-env-bom-slash` and `newman-env-slashed-names`, whose variable keys contain
  slashes.
- **Expected:** The invalid environments fail as per-item errors without creating
  workspace environment files. The documented per-item error contract is preserved.
- **Actual before fix:** Both applies recorded the key-grammar error in `result.errors`
  with `environments: []` and `created: 0`, but `store.create` had already written empty
  environment files. They remained on disk and appeared in the workspace environment
  list.
- **Root cause:** `apply_environments` called `store.create(&target)` before
  `store.save(...)` validated the variable keys. A failed save left the newly created
  empty file behind.
- **Fix:** `src-tauri/src/import/apply.rs` validates public values and secrets before
  loading or creating an environment, reusing the storage validator. If a newly created
  environment still fails a later save, its public and secret files are removed.
  `src-tauri/src/storage/environment.rs` exposes the existing validator crate-wide as the
  single source of truth. Per-item errors are still collected in `result.errors`.
- **Regression test:**
  `import::apply::tests::invalid_environment_keys_do_not_leave_empty_files`.
  It failed before the fix because `store.list()` returned both `Bad env` and `Good env`.
- **After fix:** The test passes, `Good env` is created, `Bad env` is absent, and no
  `Bad env.json` or `Bad env.secrets.json` remains. The final post-fix corpus run is
  recorded in the gate table below.

### Findings Summary

| ID  | Severity | Area                            | Status | Evidence                                                         |
| --- | -------- | ------------------------------- | ------ | ---------------------------------------------------------------- |
| F1  | P2       | Postman string-form request URL | Fixed  | 109/109 imported requests, 0 empty URLs, 148/148 checks          |
| F2  | P3       | Environment apply cleanup       | Fixed  | Regression test green; no leftover files; final corpus run green |

No P0 or P1 issues were found. Agent 2 found no new CLI or MCP defects; its known F1
baseline is the same issue fixed above.

### Non-blocking observations

- The F2 post-create cleanup is best-effort if the operating system refuses to remove a
  just-created file. The primary fix validates values before creating anything, so normal
  invalid-key imports never create a file.
- Pre-existing apply code can count a single plan with duplicate environment names twice;
  the pinned importers produce unique environment names per plan and the real-world corpus
  does not exercise that case. It is recorded here as a non-blocking observation.

## 7. Final Gates

The final gate commands and results are recorded here after the integration run.

| Command                                                                          | Result                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check`                         | Pass (exit 0)                                                                               |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` | Pass (exit 0, no warnings)                                                                  |
| `cargo test --manifest-path src-tauri/Cargo.toml`                                | Pass: 387 passed, 0 failed, 1 ignored                                                       |
| `pnpm typecheck`                                                                 | Pass (`tsc -b`)                                                                             |
| `pnpm lint`                                                                      | Pass (no warnings)                                                                          |
| `pnpm test:run`                                                                  | Pass: 36 files, 268 tests                                                                   |
| `pnpm format:check`                                                              | Pass                                                                                        |
| `pnpm build`                                                                     | Pass                                                                                        |
| `pnpm build:windows`                                                             | Pass (NSIS 6.55 MiB, MSI 9.29 MiB)                                                          |
| `pnpm verify:package`                                                            | Pass (version 0.1.0, GUI/CLI/NSIS/MSI verified)                                             |
| `pnpm smoke:installer --installer nsis`                                          | Pass (install, GUI launch, CLI, uninstall)                                                  |
| `pnpm smoke:installer --installer msi`                                           | Skipped (exit 3; requires elevated PowerShell)                                              |
| `node scripts/realworld/run-imports.mjs --runs 1` (post-fix)                     | Pass: 0 failures (`%TEMP%\ferroapi-realworld-imports-mxvej536-9ebe26c2`)                    |
| `node scripts/realworld/run-http.mjs --runs 1` (post-fix)                        | Pass: 148/148 checks, 109/109 requests (`%TEMP%\ferroapi-realworld-http-mxvekscb-7b0aaed0`) |

## 8. Manual GUI Smoke

These steps are for a human on Windows. They are not executed by the headless harness.
Here `<corpus-root>` is the Desktop corpus folder resolved by the harness.

1. Start the app with `pnpm tauri dev` (or run the release `FerroAPI.exe`).
2. Open a temporary workspace copy. Do not use a real user workspace.
3. Import `<corpus-root>\postmanlabs__postman-collection\examples\collection-v2.json`.
   Preview and apply it to a temporary folder.
4. Open `200 ok` and `400 bad request`. Confirm both have a populated URL, method `GET`,
   and the expected query/path values. Confirm no request has an empty URL.
5. Import
   `<corpus-root>\postmanlabs__newman\test\integration\slashed-variable-names\slashed-variable-names.postman_environment.json`.
   Confirm the UI reports the variable-key error and that no empty environment appears in
   the environment list. Check that no `Variable names with slashes*.json` file exists in
   the temporary workspace `.ferroapi\environments` folder.
6. Import a valid environment (for example
   `postmanlabs__newman\test\fixtures\overrides\env.json`) and confirm it appears and can
   be selected.
7. Run a small folder against a local loopback server. Confirm the response viewer,
   status, timing, size and redacted secret values render normally.
8. Open the MCP smoke workspace only if needed; GUI smoke does not require MCP.

## 9. Limitations

- The imported HTTP suite exercises 15 of the 25 artifacts to keep the suite fast. All 25
  are parsed and applied by the import harness.
- Generated HTTP failures for timeout, HTTP 404 and HTTP 500 are intentional and expected.
- Performance numbers come from debug builds and a local loopback server. They are useful
  for regression comparison, not release-benchmark claims.
- MCP framing checks cover documented line, UTF-8 and oversized-line boundaries, not
  arbitrary fuzzing.
- The MSI installer smoke test requires an elevated PowerShell. If the final shell is not
  elevated, MSI is reported as skipped rather than failed.
- GUI behavior is covered by the manual smoke steps above and the existing frontend test
  suite, not by an automated GUI driver.

## 10. Reproduction and Cleanup

From the repository root:

```powershell
pnpm install
pnpm realworld:fetch --check
pnpm realworld:imports
pnpm realworld:http
pnpm realworld:stress:cli
pnpm realworld:stress:mcp
```

To download or verify the corpus explicitly:

```powershell
node scripts\realworld\lib\fetch-corpus.mjs --check
node scripts\realworld\lib\fetch-corpus.mjs --force
node scripts\realworld\lib\fetch-corpus.mjs --corpus C:\path\to\corpus
```

Each runner prints its run root and summary path. Keep the run roots for inspection or
remove only harness-owned roots with the runner's `--cleanup` flag. Manual cleanup must
only target direct children of `%TEMP%` whose names start with
`ferroapi-realworld-`; never delete the Desktop corpus.

## 11. Commit Contents

The final commit contains:

- `scripts/realworld/**`: pinned manifest, generated fixtures, import/HTTP runners,
  shared helpers and CLI/MCP stress harness.
- `src-tauri/tests/realworld_corpus.rs`: ignored real-world integration test.
- `src-tauri/src/import/postman.rs`, `src-tauri/src/import/apply.rs`,
  `src-tauri/src/storage/environment.rs`: fixes and regression tests.
- `docs/realworld-report.md`: this report.
- `package.json` and `tsconfig.node.json`: real-world scripts and typecheck coverage.
- A short README section pointing to this report.

The commit does not include third-party corpus files, secrets, temp workspaces, installer
artifacts, tags or version bumps.
