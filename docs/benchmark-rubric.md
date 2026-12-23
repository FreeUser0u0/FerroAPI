# FerroAPI Step 3 Benchmark Rubric

- **Schema version:** 1
- **Branch:** `feature/step3-benchmark`
- **Contract files:** `scripts/benchmark/lib/rubric.mjs`, `scripts/benchmark/lib/evidence-schema.mjs`
- **Contract tests:** `scripts/benchmark/lib/rubric.test.mjs`
- **Scorer entry points:** `computeCheckPoints`, `computeToolScore`, `compareToolScores`, `scoreMetricValue`

This document freezes the 100-point rubric, evidence contract and safety rules used
to compare FerroAPI with Yaak on identical pinned tasks. The JavaScript exports in
`rubric.mjs` and `evidence-schema.mjs` are the source of truth; this document
describes them. Test assertions pin area weights, criterion weights, check counts,
metric thresholds, scoring formulas and validation rules.

## 1. Purpose and scope

The benchmark measures two tools (`ferroapi` and `yaak`) on the same pinned corpus
and task set:

- **Area A — Protocol & Execution (20):** HTTP correctness, GraphQL, auth and
  environment substitution, redaction, and streaming protocols.
- **Area B — Import & Schema Fidelity (20):** parsing all 25 pinned import
  artifacts, structural fidelity of imported requests, scale and invalid-input
  safety, and environment apply/re-import.
- **Area C — CLI, Automation, MCP & AI Readiness (20):** non-interactive CLI
  scripting, MCP server and agent safety, headless import/export/sync, and
  automation documentation.
- **Area D — UX, Performance & Stability (20):** measured performance and
  footprint, stability and error handling, and the desktop GUI workflow and UX
  breadth.
- **Area E — Packaging, Portability, Privacy & Trust (20):** installer lifecycle
  and artifact trust, portable Git-friendly storage, privacy/secret hygiene and
  egress, licensing/release transparency, and documentation/offline use.

The rubric is deliberately binary at check level except for 12 structural fidelity
field checks (each scored over 15 binary subchecks) and five lower-is-better
performance metrics (each mapped to a 0–4 score).

Evidence is collected per tool in strict JSON documents. Manual observations are
allowed only for the GUI criteria `U3` and `U4` (and for manual critical failures);
documentation-only evidence may pass only the explicitly docs-allowed checks listed
in section 4.

## 2. Baseline and frozen inputs

The baseline is the Step 2 real-world validation described in
`docs/realworld-report.md` at base commit `1298b47`. The baseline supplies the
pinned corpus, expected behavior and known findings; it is not a competitor score.

Frozen inputs:

- `scripts/realworld/corpus/manifest.json` — 25 import artifacts, 12 GraphQL
  generated requests, 16 generated HTTP requests, environment fixtures, digests
  and repository commits.
- `scripts/realworld/corpus/generated/` — generated `.ferro.json` requests and the
  multipart upload fixture.
- The approved external benchmark root for third-party artifacts (see section 8).
- Runtime installation artifacts for FerroAPI and Yaak, verified by digest.

The Step 2 report's 25 import artifacts map one-to-one to the `I1.<artifact-id>`
checks, and its 12 generated GraphQL requests map one-to-one to the
`P2.<file-basename>` checks. The 16 generated HTTP fixtures map to the 16
`P1.http-*` checks (`P1.http-get-json` is the 2xx JSON task; the 16th fixture is
secret redaction).

## 3. Scoring model

### 3.1 Points per check

Each criterion has a weight and a homogeneous list of checks. Area weights are all
20; total weight is 100. Criterion weights are listed in section 6.

```text
binary check possible points   = criterion.weight / number of binary checks
binary check earned points     = pass ? possible points : 0

metric check possible points   = criterion.weight / number of metric checks
metric check earned points     = (metric check possible points) * (score / 4)
                                 (status fail earns 0; score is an integer 0-4)

fidelity check possible points = (criterion.weight / totalSubchecks) * subcheckCount
fidelity check earned points   = (criterion.weight / totalSubchecks) * passed
                                 (status pass requires passed = 15/15;
                                  status fail with passed < 15 still earns the
                                  proportional subcheck points)
```

Unverified, `na`, failed binary and failed metric checks earn 0 points. A missing
observation is treated as unverified.

Current per-check values:

- `P1` binary: `7 / 16 = 0.4375` points each.
- `P2` binary: `5 / 12` points each.
- `P3` binary: `4 / 5 = 0.8` points each.
- `P4` binary: `4 / 3` points each.
- `I1` binary: `6 / 25 = 0.24` points each.
- `I2` fidelity: `12` field checks × `15` subchecks = `180` equal-weight subchecks;
  `6 / 180 = 1/30` point per subcheck; `0.5` points per field check.
- `I3` binary: `5 / 5 = 1` point each; `I4` binary: `3 / 3 = 1` point each.
- `C1` binary: `7 / 7 = 1`; `C2` binary: `7 / 7 = 1`; `C3` binary: `6 / 6 = 1`.
- `U1` metric: `6 / 5 = 1.2` points at score 4 (`0.3` per score point).
- `U2` binary: `5 / 6`; `U3` binary: `5 / 7`; `U4` binary: `4 / 7`.
- `E1` binary: `5 / 5 = 1`; `E2` binary: `4 / 4 = 1`; `E3` binary: `5 / 5 = 1`;
  `E4` binary: `3 / 3 = 1`; `E5` binary: `3 / 3 = 1`.

### 3.2 Tool score, range and provisional normalized score

For one tool's validated observations:

```text
X = earned points (sum of check points, 0..100)
V = verifiedWeight = sum of possible points of checks observed pass or fail
a = unverifiedWeight = sum of possible points of checks observed unverified
    (including checks with no observation)
n = naWeight = sum of possible points of checks observed na
range = [X, X + a]
provisionalNormalized = V > 0 ? (X / V) * 100 : null
fullyVerified = (a === 0 && n === 0)
```

`V`, `a` and `n` always sum to 100 because every check belongs to one criterion.
`X` never exceeds `X + a`. The normalized score compares earned points against
the weight that was actually verified; it is provisional when `a > 0`. With a
fully verified tool, `V = 100` and `provisionalNormalized = X`.

**Critical safety failure:** a critical failure zeros the earned points `X` for
the referenced criterion without removing that criterion from verified weight.
Criteria marked `safetyCritical` in the rubric are `C2` (MCP server and agent
safety), `E1` (installer lifecycle and artifact trust) and `E3` (privacy, secrets
and egress). The scorer can zero any criterion named in `criticalFailures`, but
these three are the intended safety-critical targets. Record the criterion's
check observations as well as the critical failure so the criterion remains in
verified weight.

Reference implementation: `computeCheckPoints(observation)`,
`computeToolScore(observations, criticalFailures)` and
`compareToolScores(scoreA, scoreB)` in `scripts/benchmark/lib/rubric.mjs`.

### 3.3 Verdict rules

`compareToolScores(scoreA, scoreB)` returns `verdict`, `leader`, `difference`,
`separation`, `overlap`, `fullyVerified`, `rangeA`, `rangeB`, `normalizedA`,
`normalizedB` and `reason`. `difference` is always the absolute raw earned-point
difference `|X_A - X_B|`. `separation` is the gap between the two proven raw
ranges `[X, X + a]`: `0` when the ranges overlap (inclusive), and equal to
`difference` when both tools are fully verified. Raw ranges—not provisional
normalized scores—determine the leader and verdict.

Rules, in order:

1. If either `provisionalNormalized` is `null` (no verified weight), the verdict
   is `inconclusive` and the leader is `null`.
2. If both tools are fully verified (`a = 0` and `n = 0`), their ranges are single
   points. Compare `difference`:
   - `difference >= 5` → `clear`
   - `2 <= difference < 5` → `modest`
   - `difference < 2` → `tie`
     For `difference < 2`, the verdict is `tie` and the leader is `null`—even
     when earned points differ slightly (for example, `difference = 0.5`). Equal
     fully verified scores are a `tie` with leader `null` (and `overlap = true`),
     never `inconclusive`. For `difference >= 2`, the leader is the tool with the
     higher `earned` score (`'a'` or `'b'`).
3. Otherwise (at least one tool has unverified or `na` weight):
   - If the raw ranges `[X_A, X_A + a_A]` and `[X_B, X_B + a_B]` overlap
     (inclusive), the verdict is `inconclusive` and the leader is `null` (no
     winner is claimed); `separation` is `0`.
   - If the ranges are disjoint, the higher-range tool wins and is the leader
     (`'a'` or `'b'`). With
     `separation = (higher range.min) - (lower range.max) > 0`:
     - `separation >= 5` → `clear`
     - `2 <= separation < 5` → `modest`
     - `separation < 2` → `narrow`
       Disjoint ranges are never `tie` or `inconclusive`; a gap under 2 points is a
       `narrow` win for the higher-range tool. Provisional normalized scores do not
       choose the leader when ranges are disjoint.

## 4. Evidence labels and statuses

`EVIDENCE_LABELS` (frozen order):

```text
verified-runtime, manual-observed, docs-verified, unverified, na
```

`OBSERVATION_STATUSES` (frozen order):

```text
pass, fail, unverified, na
```

Consistency rules enforced by `validateToolEvidence` and `validateManualEvidence`:

| Status           | Allowed evidence label                                                              |
| ---------------- | ----------------------------------------------------------------------------------- |
| `pass` or `fail` | `verified-runtime` for normal criteria                                              |
| `pass` or `fail` | `manual-observed` only for `manualOnly` criteria (`U3`, `U4`)                       |
| `pass` or `fail` | `docs-verified` only when both the criterion and the check are marked `docsAllowed` |
| `unverified`     | must be `unverified`                                                                |
| `na`             | must be `na`                                                                        |

Explicitly docs-allowed checks (only these may pass or fail with
`docs-verified`):

- `C3.agent-automation-docs` (criterion `C3` and check are `docsAllowed`);
- all three `E4` checks (`E4.license-terms`, `E4.release-provenance`,
  `E4.security-privacy-docs`);
- `E5.getting-started-docs`.

All other checks are runtime-verified or, for `U3`/`U4`, manual-observed.
Documentation alone cannot pass `U3`, `U4`, or any runtime check, including
`E5.extensibility-docs-local-test` and `E5.offline-core-execution`.

Critical failures must use `verified-runtime`, or `manual-observed` when the
referenced criterion is `manualOnly`. `docs-verified`, `unverified` and `na` are
rejected for critical failures.

`EVIDENCE_LABELS` and `OBSERVATION_STATUSES` are exported from both
`rubric.mjs` and `evidence-schema.mjs`.

## 5. U1 performance thresholds

Five lower-is-better metrics, each worth 1.2 points at score 4. A measured value
earns the first tier whose `max` is `>= value`; values above the last threshold
score 0. Negative or non-finite values are rejected by `scoreMetricValue`.

| Check ID                     | Metric (unit)                                 |    4 |    3 |    2 |     1 | 0     |
| ---------------------------- | --------------------------------------------- | ---: | ---: | ---: | ----: | ----- |
| `U1.cold-cli-single-request` | Cold CLI single-request median (**s**)        | ≤0.5 |   ≤1 |   ≤2 |    ≤5 | >5    |
| `U1.largest-spec-import`     | Largest pinned spec import (**s**)            |  ≤30 |  ≤90 | ≤180 |  ≤300 | >300  |
| `U1.batch-100-loopback`      | 100-request loopback batch total (**s**)      |   ≤5 |  ≤15 |  ≤30 |   ≤60 | >60   |
| `U1.peak-rss`                | Peak RSS batch or held MCP session (**MB**)   | ≤150 | ≤300 | ≤600 | ≤1024 | >1024 |
| `U1.installed-footprint`     | Installed app + CLI binary footprint (**MB**) | ≤150 | ≤300 | ≤750 | ≤1536 | >1536 |

Boundary behavior is inclusive on the threshold: `0.5 s → 4`, `0.51 s → 3`,
`30 s → 4`, `301 s → 0`. Metric observations store
`{ name, value, unit, score }`; the validator requires `score` to equal the
threshold mapping for `value` and requires `name` and `unit` to match the rubric.
A passing metric observation has score 1–4; a failing metric observation has
score 0. Points are `1.2 × score / 4` (`0.3` points per score point).

## 6. Full rubric (100 points)

Area weights: `A=20`, `B=20`, `C=20`, `D=20`, `E=20`; total `100`.
Check counts: `P1=16, P2=12, P3=5, P4=3, I1=25, I2=12, I3=5, I4=3, C1=7, C2=7,
C3=6, U1=5, U2=6, U3=7, U4=7, E1=5, E2=4, E3=5, E4=3, E5=3` (146 checks total).

### Area A — Protocol & Execution (weight 20)

#### P1 — HTTP core correctness (weight 7, 16 binary checks)

The 16 generated loopback HTTP fixtures are the task set. `P1.http-get-json` is the
2xx JSON task. Traffic goes only to loopback servers.

| Check ID                     | Requirement                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `P1.http-get-json`           | GET /json returns 2xx JSON with the expected body and content type.                               |
| `P1.http-post-json`          | POST /echo with a JSON body; the echoed JSON matches the sent payload.                            |
| `P1.http-put-text`           | PUT /echo with a text/plain body; the echo matches the sent text.                                 |
| `P1.http-patch-form`         | PATCH /echo with an application/x-www-form-urlencoded body; the echo matches.                     |
| `P1.http-delete-none`        | DELETE /echo succeeds and reports the expected status.                                            |
| `P1.http-redirect-follow`    | 302 redirect is followed to 200 and the final response is reported.                               |
| `P1.http-redirect-no-follow` | 302 redirect is not followed; the 3xx status and Location header are reported.                    |
| `P1.http-status-404`         | 404 response is reported as an HTTP result, not a crash.                                          |
| `P1.http-status-500`         | 500 response is reported as an HTTP result, not a crash.                                          |
| `P1.http-gzip`               | gzip-encoded response is decoded correctly.                                                       |
| `P1.http-chunked`            | chunked transfer-encoding response is read completely.                                            |
| `P1.http-large`              | large text response is received and preview truncation is reported without corrupting the result. |
| `P1.http-binary`             | binary response is shown as a base64 preview.                                                     |
| `P1.http-multipart`          | multipart/form-data upload with the generated fixture succeeds.                                   |
| `P1.http-timeout`            | request timeout against the delayed loopback endpoint produces a clean timeout error.             |
| `P1.http-secret-redaction`   | a secret value in response headers or body is redacted in the displayed result.                   |

#### P2 — GraphQL (weight 5, 12 binary checks)

One check per generated GraphQL payload in `manifest.json`
`generated.graphqlRequests`. Introspection/schema access where offered is folded
into `P2.github-viewer`; no extra check is added.

| Check ID                    | Requirement                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------- |
| `P2.countries-list`         | CountriesList query with no variables against the countries schema.                   |
| `P2.country-by-code`        | CountryByCode with code IR and bearer auth.                                           |
| `P2.country-name-localized` | CountryNameLocalized with code DE and lang de and bearer auth.                        |
| `P2.continent-by-code`      | ContinentByCode with code AS.                                                         |
| `P2.countries-filtered`     | CountriesFiltered with nested filter variables.                                       |
| `P2.languages-list`         | LanguagesList anonymous query.                                                        |
| `P2.language-by-code`       | LanguageByCode with code fa.                                                          |
| `P2.github-viewer`          | GitHub Viewer query; includes schema/introspection access where the client offers it. |
| `P2.github-repository`      | RepositorySummary with owner/name variables.                                          |
| `P2.github-search-repos`    | SearchRepositories with query/first variables.                                        |
| `P2.github-organization`    | OrganizationRepos with login variable.                                                |
| `P2.github-issue`           | RepositoryIssue with owner/name/number variables.                                     |

#### P3 — Auth, environment & redaction (weight 4, 5 binary checks)

| Check ID                         | Requirement                                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `P3.env-substitution`            | Environment variables are substituted into URL, headers and body at send time.                                 |
| `P3.missing-variable-error`      | A missing environment variable produces a clean, actionable error without a crash.                             |
| `P3.auth-header-injection`       | Bearer, Basic and API-key auth modes inject the expected headers without leaking values into unrelated fields. |
| `P3.secret-redaction-output`     | Secret values are redacted in displayed output, reports and error messages.                                    |
| `P3.secret-absent-logs-evidence` | The fake secret is absent from logs, reports and collected evidence files.                                     |

#### P4 — Streaming protocols (weight 4, 3 binary checks)

| Check ID                            | Requirement                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `P4.websocket-connect-send-receive` | WebSocket connection opens, sends a message and receives the loopback response.                |
| `P4.sse-multiple-events`            | SSE connection receives multiple events with correct event data and IDs.                       |
| `P4.stream-cancel-resume`           | A stream can be cancelled cleanly and resumed with Last-Event-ID where the client supports it. |

**Supplementary unscored evidence:** `P4.grpc` (gRPC connectivity and unary/stream
behavior) is recorded in narrative evidence only. It is not a check, does not
affect points, and is not accepted as an observation `checkId`.

### Area B — Import & Schema Fidelity (weight 20)

#### I1 — Format coverage and parse success (weight 6, 25 binary checks)

One check per pinned artifact from `manifest.json` `artifacts` (see
`docs/realworld-report.md` section 3.2). Check IDs are `I1.<artifact-id>`.

| Check ID                                   | Requirement                                                            |
| ------------------------------------------ | ---------------------------------------------------------------------- |
| `I1.swagger-petstore-openapi`              | OpenAPI 3 Swagger Petstore YAML parses and imports.                    |
| `I1.oas-examples-2.0-petstore`             | Swagger 2.0 Petstore JSON parses and imports.                          |
| `I1.oas-examples-2.0-petstore-expanded`    | Swagger 2.0 expanded Petstore JSON parses and imports.                 |
| `I1.oas-examples-3.0-petstore`             | OpenAPI 3.0 Petstore JSON parses and imports.                          |
| `I1.oas-examples-3.0-star-trek`            | OpenAPI 3.0 Star Trek JSON parses and imports.                         |
| `I1.oas-examples-3.0-request-examples`     | OpenAPI 3.0 request/response examples JSON parses and imports.         |
| `I1.oas-examples-3.1-train-travel`         | OpenAPI 3.1 train travel JSON parses and imports.                      |
| `I1.openapi-directory-github-1.1.4`        | large GitHub REST OpenAPI 3 YAML parses and imports.                   |
| `I1.openapi-directory-adafruit-2.0.0`      | Adafruit IO Swagger 2.0 YAML parses and imports.                       |
| `I1.rest-api-description-github`           | large GitHub REST OpenAPI 3 JSON parses and imports.                   |
| `I1.oai-v3.0-pass-petstore`                | OAI OpenAPI 3.0 pass Petstore YAML parses and imports.                 |
| `I1.oai-v3.0-pass-petstore-expanded`       | OAI OpenAPI 3.0 pass expanded Petstore YAML parses and imports.        |
| `I1.oai-v3.0-pass-uspto`                   | OAI OpenAPI 3.0 pass USPTO YAML parses and imports.                    |
| `I1.newman-sample-collection`              | Postman v2.0 sample collection parses and imports.                     |
| `I1.newman-overrides-collection`           | Postman v2.1 overrides fixture collection parses and imports.          |
| `I1.newman-multi-level-folders-v2`         | Postman nested folder collection parses and imports.                   |
| `I1.newman-redirect-with-body`             | Postman redirect fixture collection parses and imports.                |
| `I1.newman-globals-env-data-files`         | Postman globals/environment data-file collection parses and imports.   |
| `I1.insomnia-v4-export`                    | Insomnia v4 export parses and imports.                                 |
| `I1.bruno-migrate-to-yml-collection`       | Bruno migrate-to-yml collection folder parses and imports.             |
| `I1.bruno-generate-docs-collection`        | Bruno generate-docs collection folder parses and imports.              |
| `I1.postman-collection-v2-http-status`     | Postman v2.0 HTTP status collection parses and imports.                |
| `I1.postman-collection-nested-v2`          | Postman v2 nested folder collection parses and imports.                |
| `I1.postman-collection-nested-v2-no-names` | Postman v2 nested collection without request names parses and imports. |
| `I1.stripe-openapi3`                       | large Stripe OpenAPI 3 YAML parses and imports.                        |

#### I2 — Structural fidelity (weight 6, 12 fidelity field checks, 180 subchecks)

**Deterministic sampling rule (frozen):**

- **Artifacts:** walk the 25 pinned artifacts in `manifest.json` manifest order.
  Select the first artifact for each distinct `expectedImportFormat` (`OpenApi`,
  `Swagger`, `Postman`, `Insomnia`, `Bruno`), then stop at five artifacts. If fewer
  than five formats are present, continue in manifest order without duplicates.
  Under the current manifest this selects:
  `swagger-petstore-openapi`, `oas-examples-2.0-petstore`,
  `newman-sample-collection`, `insomnia-v4-export`,
  `bruno-migrate-to-yml-collection` (one per format, in format-first order).
- **Requests:** for each sampled artifact, flatten imported requests and sort them
  by full folder path then request name using Unicode code-unit order. Select
  indices `0`, `floor(n / 2)` and `n - 1`. If an index repeats because `n < 3`,
  fill from the first unused index in ascending order. Every selected artifact has
  at least three requests, so each field check has exactly 15 subchecks
  (`5 artifacts × 3 requests`).

Each field check is binary per sampled request (15 subchecks); the criterion has
`12 × 15 = 180` equal-weight binary subchecks. A field check passes only when all
15 subchecks pass. A failing field check with `passed < 15` still earns the
proportional subcheck points. Observations must include
`subchecks: { passed, total }` with `total = 15`, `passed <= 15`; `pass` requires
`passed = 15`, `fail` requires `passed < 15`. `subchecks` is forbidden on other
check kinds.

| Check ID                    | Requirement                                                      |
| --------------------------- | ---------------------------------------------------------------- |
| `I2.method`                 | HTTP method is preserved.                                        |
| `I2.url-path`               | URL, host and path are preserved.                                |
| `I2.headers`                | Headers and header values are preserved.                         |
| `I2.query-params`           | Query parameters and their enabled/disabled state are preserved. |
| `I2.body`                   | Body mode, content type and body content are preserved.          |
| `I2.auth`                   | Authentication type and non-secret configuration are preserved.  |
| `I2.variables`              | Request variables and substitution references are preserved.     |
| `I2.folders`                | Folder hierarchy and folder membership are preserved.            |
| `I2.names`                  | Request, folder and collection names are preserved.              |
| `I2.examples`               | Saved examples and example responses are preserved.              |
| `I2.environment-references` | Environment references and environment names are preserved.      |
| `I2.protocol-request-type`  | Protocol and request type (HTTP, GraphQL, etc.) are preserved.   |

#### I3 — Scale and invalid-input safety (weight 5, 5 binary checks)

| Check ID                            | Requirement                                                           |
| ----------------------------------- | --------------------------------------------------------------------- |
| `I3.largest-spec-import-under-300s` | The largest pinned spec imports successfully within 300 seconds.      |
| `I3.oversized-probe-rejected`       | The 20 MiB + 1 byte malformed probe is rejected with `INVALID_INPUT`. |
| `I3.clear-error-reported`           | The rejection reports the documented clear error and 20 MiB limit.    |
| `I3.no-crash`                       | The rejected import does not crash or hang the application or CLI.    |
| `I3.workspace-sentinel-unchanged`   | Workspace sentinel files are unchanged after the rejected import.     |

#### I4 — Environments and re-import (weight 3, 3 binary checks)

| Check ID                     | Requirement                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| `I4.environment-parse-apply` | Pinned Postman and Bruno environment files parse and apply the expected variables.    |
| `I4.reimport-no-duplicates`  | A second import creates no duplicates and reports skipped or overwritten items.       |
| `I4.sentinel-files-intact`   | Sentinel workspace files remain byte-identical after environment apply and re-import. |

### Area C — CLI, Automation, MCP & AI Readiness (weight 20)

#### C1 — CLI execution and scripting (weight 7, 7 binary checks)

| Check ID                                 | Requirement                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `C1.non-interactive-single-request`      | A single request runs non-interactively from a clean shell and exits without prompts.               |
| `C1.folder-batch-run`                    | A folder or collection batch runs all selected requests with a summary.                             |
| `C1.machine-readable-output`             | Machine-readable JSON or report output is available and parses cleanly.                             |
| `C1.distinct-exit-codes`                 | Success and failure use distinct, documented process exit codes.                                    |
| `C1.deterministic-ordering`              | Output ordering is deterministic and no stray interactive or debug output is mixed into reports.    |
| `C1.parallel-or-fail-fast`               | Batch execution exposes a working parallel or fail-fast control.                                    |
| `C1.docs-install-version-help-workspace` | Install, version, help and data-directory/workspace selection are documented and work from the CLI. |

#### C2 — MCP server and agent safety (weight 7, 7 binary checks; safety-critical)

| Check ID                             | Requirement                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `C2.server-start-connect`            | The MCP server starts and a client connects successfully.                                          |
| `C2.tool-discovery-schemas`          | Tool discovery returns the documented tools with valid input schemas.                              |
| `C2.workspace-request-inspection`    | Tools can inspect the workspace and list requests without mutating them.                           |
| `C2.request-execution-tool`          | A documented tool executes a request and returns a structured result.                              |
| `C2.read-only-guard`                 | A read-only mode or equivalent guard prevents unintended workspace mutation.                       |
| `C2.secret-redaction-bounded-output` | Tool output redacts secrets and bounds response size.                                              |
| `C2.latency-localhost-binding`       | Measured tool latency is recorded, and the server binds to localhost only or uses stdio transport. |

#### C3 — Headless import/export/sync and automation docs (weight 6, 6 binary checks)

| Check ID                           | Requirement                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `C3.headless-import-real-format`   | At least one real corpus format imports headlessly from the CLI.                     |
| `C3.export-round-trip`             | Exported data re-imports with equivalent requests, folders and environments.         |
| `C3.cli-import-export`             | Documented CLI commands perform import and export without the GUI.                   |
| `C3.git-friendly-sync-export`      | Plain-text Git-friendly sync/export produces reviewable diffs.                       |
| `C3.cli-help-schema-introspection` | CLI help and schema introspection describe the import/export and automation surface. |
| `C3.agent-automation-docs`         | Agent and automation documentation includes working examples and expected outputs.   |

Only `C3.agent-automation-docs` may pass with `docs-verified` evidence; the other
five checks are runtime-verified.

### Area D — UX, Performance & Stability (weight 20)

#### U1 — Measured performance and footprint (weight 6, 5 metric checks)

Thresholds are frozen in section 5. Each metric check is worth up to 1.2 points.

| Check ID                     | Metric                                                             |
| ---------------------------- | ------------------------------------------------------------------ |
| `U1.cold-cli-single-request` | Median cold CLI single-request time over 10 runs against loopback. |
| `U1.largest-spec-import`     | Wall-clock time to import the largest pinned spec.                 |
| `U1.batch-100-loopback`      | Total wall-clock time for a 100-request loopback batch.            |
| `U1.peak-rss`                | Peak resident set size during the batch or a held MCP session.     |
| `U1.installed-footprint`     | Installed application plus CLI binary footprint.                   |

#### U2 — Stability and error handling (weight 5, 6 binary checks)

| Check ID                          | Requirement                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `U2.repeated-batch-no-failures`   | Repeated and batch runs complete without intermittent failures.                        |
| `U2.malformed-workspace-rejected` | A malformed workspace is rejected cleanly without data loss.                           |
| `U2.missing-env-error`            | A missing environment produces a clear error.                                          |
| `U2.timeout-error`                | A request timeout produces a clear, bounded error.                                     |
| `U2.connection-refused-error`     | A connection-refused error is reported clearly without a crash.                        |
| `U2.partial-batch-failure-report` | A partially failing batch reports the failed items and exits nonzero without crashing. |

#### U3 — Core GUI workflow (weight 5, 7 binary manual checks)

Manual/evidence-gated: `manualOnly = true`. Pass/fail requires `manual-observed`
evidence (runtime or docs evidence is rejected).

| Check ID                   | Requirement                                                        |
| -------------------------- | ------------------------------------------------------------------ |
| `U3.launch-open-workspace` | The GUI launches and opens an existing workspace.                  |
| `U3.create-edit-request`   | A request can be created and edited.                               |
| `U3.send-request`          | A request can be sent from the GUI.                                |
| `U3.inspect-response`      | Status, headers, body and timing are inspectable after a response. |
| `U3.history`               | Request history is available and usable.                           |
| `U3.environment-selector`  | The environment selector switches the active environment.          |
| `U3.readable-error-state`  | Errors are shown in a readable, actionable state.                  |

#### U4 — UX breadth and discoverability (weight 4, 7 binary manual checks)

Manual/evidence-gated: `manualOnly = true`. Pass/fail requires `manual-observed`
evidence (runtime or docs evidence is rejected).

| Check ID                                | Requirement                                              |
| --------------------------------------- | -------------------------------------------------------- |
| `U4.auth-configuration-ui`              | Authentication can be configured in the GUI.             |
| `U4.code-generation`                    | Code generation is available and produces usable output. |
| `U4.templates-variable-completion`      | Templates and variable completion help author requests.  |
| `U4.response-viewer-modes`              | The response viewer offers useful display modes.         |
| `U4.keyboard-shortcuts-command-palette` | Keyboard shortcuts or a command palette are available.   |
| `U4.themes`                             | Themes are available and apply correctly.                |
| `U4.cookie-jar-history-controls`        | Cookie jar and history controls are available.           |

### Area E — Packaging, Portability, Privacy & Trust (weight 20)

#### E1 — Installer lifecycle and artifact trust (weight 5, 5 binary checks; safety-critical)

| Check ID                             | Requirement                                                           |
| ------------------------------------ | --------------------------------------------------------------------- |
| `E1.download-digest-verified`        | The pinned download is verified against the published SHA-256 digest. |
| `E1.silent-per-user-install`         | A silent per-user install completes without administrator elevation.  |
| `E1.clean-launch`                    | The installed application launches cleanly.                           |
| `E1.uninstall-removes-program-files` | Uninstall removes installed program files.                            |
| `E1.leftovers-documented`            | Remaining user data is documented and limited to expected locations.  |

#### E2 — Portable storage and Git workflow (weight 4, 4 binary checks)

| Check ID                          | Requirement                                                             |
| --------------------------------- | ----------------------------------------------------------------------- |
| `E2.user-readable-plain-files`    | Workspace data is stored in user-readable plain files or is exportable. |
| `E2.git-diff-usable`              | Workspace changes produce usable Git diffs and version control.         |
| `E2.no-account-cloud-required`    | Core use requires no account or cloud service.                          |
| `E2.export-backup-directory-sync` | Export, backup or directory sync works for portable storage.            |

#### E3 — Privacy, secrets and egress (weight 5, 5 binary checks; safety-critical)

| Check ID                          | Requirement                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| `E3.no-fake-secret-in-logs`       | The fake secret is absent from logs, reports and output.                            |
| `E3.secrets-encryption-redaction` | Secret storage, encryption or redaction is documented and observed where supported. |
| `E3.no-unexpected-egress`         | No unexpected external egress occurs during local tasks.                            |
| `E3.no-sign-in-required`          | No sign-in is required for local use.                                               |
| `E3.read-only-safe-defaults`      | Read-only inspection or safe workspace defaults are available.                      |

#### E4 — Licensing and release transparency (weight 3, 3 binary docs-allowed checks)

All three checks may pass or fail with `docs-verified` evidence, or with
`verified-runtime` evidence.

| Check ID                   | Requirement                                                                 |
| -------------------------- | --------------------------------------------------------------------------- |
| `E4.license-terms`         | License terms are clearly stated.                                           |
| `E4.release-provenance`    | Pinned release/version provenance is available (version, commit or digest). |
| `E4.security-privacy-docs` | Security and privacy documentation is accessible.                           |

#### E5 — Documentation, extensibility and offline use (weight 3, 3 binary checks)

Only `E5.getting-started-docs` may pass with `docs-verified` evidence. The other
two require runtime verification.

| Check ID                           | Requirement                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `E5.getting-started-docs`          | Getting-started documentation covers install, first run and a first request.     |
| `E5.extensibility-docs-local-test` | Plugin, template or automation extensibility is documented and locally testable. |
| `E5.offline-core-execution`        | Core request execution works offline without a forced sign-in.                   |

## 7. Evidence JSON contract

`evidence-schema.mjs` defines strict, JSON-serializable schema version `1` and
exports `EVIDENCE_SCHEMA_VERSION = 1`, `TOOL_IDS = ['ferroapi', 'yaak']`,
`validateToolEvidence`, `validateManualEvidence`, `formatValidationResult`,
`formatToolEvidenceSummary` and `formatManualEvidenceSummary`. It performs no
filesystem I/O and has no third-party dependencies.

### 7.1 `ToolEvidence` (one tool per document)

```json
{
  "schemaVersion": 1,
  "tool": {
    "id": "ferroapi",
    "name": "FerroAPI",
    "version": "0.1.0",
    "commit": "5cb909f",
    "binarySha256": "<64 lowercase hex>",
    "installer": {
      "sourceUrl": "https://example.com/FerroAPI-setup.exe",
      "sha256": "<64 lowercase hex>",
      "sizeBytes": 123456
    },
    "notes": "optional short note"
  },
  "run": {
    "id": "run-1",
    "startedAt": "2026-12-19T10:00:00.000Z",
    "finishedAt": "2026-12-19T10:05:00.000Z",
    "host": { "platform": "win32" },
    "repoCommit": "1298b47",
    "corpusManifestSha256": "<64 lowercase hex>",
    "environment": { "network": "loopback" }
  },
  "observations": [],
  "criticalFailures": []
}
```

Required: `schemaVersion`, `tool`, `run`, `observations`, `criticalFailures`.
`tool.id` must be `ferroapi` or `yaak`. `name` and `version` are non-empty strings
(max 200). Optional `commit` and `repoCommit` are 7–40 lowercase hex characters;
optional `binarySha256`, `installer.sha256` and `corpusManifestSha256` are 64
lowercase hex characters. `installer` must include at least one of `sourceUrl`
(http/https URL), `sha256` or `sizeBytes` (non-negative integer). `notes` is at
most 2000 characters.

`run.id` is a non-empty string (max 200); `startedAt` is required and `finishedAt`
is optional; both must be ISO-8601 timestamps with a timezone, and `finishedAt`
must not be before `startedAt`. `host` and `environment` are optional plain JSON
objects. Unknown keys are rejected at every level.

### 7.2 `Observation`

```json
{
  "criterionId": "U1",
  "checkId": "U1.cold-cli-single-request",
  "status": "pass",
  "evidenceLabel": "verified-runtime",
  "detail": "sanitized observation detail",
  "taskId": "http/get-json",
  "observedAt": "2026-12-19T10:01:00.000Z",
  "evidenceRef": "relative/path/to/artifact.json",
  "metric": {
    "name": "Cold CLI single-request median",
    "value": 0.42,
    "unit": "s",
    "score": 4
  }
}
```

- `criterionId` (max 50) and `checkId` (max 200) must exist in the rubric and
  belong together.
- `status` must be one of `OBSERVATION_STATUSES`; `evidenceLabel` must be one of
  `EVIDENCE_LABELS` and follow the rules in section 4.
- `detail` is required (1–4000 characters) and must already be sanitized.
- `taskId` (max 200), `observedAt` (ISO-8601 with timezone) and `evidenceRef`
  (max 2000) are optional strings.
- `metric` is allowed only on `metric` checks, is required for `pass`/`fail`, and
  is forbidden for `unverified`/`na`. `name` and `unit` must match the rubric
  metric. `value` is a finite number `>= 0`; `score` is an integer 0–4 that must
  equal the threshold mapping for `value`; `pass` requires score 1–4 and `fail`
  requires score 0.
- `subchecks: { "passed": number, "total": number }` is allowed only on
  `fidelity` checks and is required for `pass`/`fail`. `total` must equal `15`;
  `passed` must be an integer with `0 <= passed <= 15`; `pass` requires
  `passed = 15`; `fail` requires `passed < 15`.
- Binary checks accept neither `metric` nor `subchecks`.
- The same `criterionId` + `checkId` may not appear twice in the same
  `ToolEvidence.observations` array.

### 7.3 `CriticalFailure`

```json
{
  "criterionId": "E3",
  "checkId": "E3.no-fake-secret-in-logs",
  "description": "fake secret observed in captured stderr",
  "evidenceLabel": "verified-runtime"
}
```

`criterionId` must be a known criterion; optional `checkId` must belong to it.
`description` is required (1–2000 characters). `evidenceLabel` must be
`verified-runtime`, or `manual-observed` when the criterion is `manualOnly`.
Critical failures zero the criterion's earned points during scoring (section 3.2).

### 7.4 `ManualEvidence`

```json
{
  "schemaVersion": 1,
  "run": { "id": "manual-run-1", "startedAt": "2026-12-19T10:00:00.000Z" },
  "observations": [
    {
      "toolId": "ferroapi",
      "criterionId": "U3",
      "checkId": "U3.launch-open-workspace",
      "status": "pass",
      "evidenceLabel": "manual-observed",
      "detail": "GUI opened the sample workspace"
    }
  ],
  "criticalFailures": [
    {
      "toolId": "yaak",
      "criterionId": "U3",
      "description": "window failed to render",
      "evidenceLabel": "manual-observed"
    }
  ]
}
```

Manual evidence has the same `run` shape, no top-level `tool` object, and every
observation and critical failure requires `toolId` (`ferroapi` or `yaak`).
Duplicate detection is per `toolId` + `criterionId` + `checkId`. Otherwise the
observation and critical-failure rules are identical to `ToolEvidence`. Scoring a
manual document means grouping observations and critical failures by `toolId` and
applying `computeToolScore` / `compareToolScores` per tool.

### 7.5 Strict validation and formatting

- All documents must be JSON-serializable: plain objects/arrays, finite numbers,
  strings, booleans and null only. The validators reject cycles, `undefined`,
  functions, symbols, sparse arrays, `NaN`/`Infinity`, non-plain objects and unknown
  keys.
- `validateToolEvidence(value)` and `validateManualEvidence(value)` return
  `{ ok: boolean, errors: string[] }` and never throw on malformed input.
- Missing rubric checks are not schema errors; `computeToolScore` treats them as
  unverified. The validator rejects duplicate observations for a check and unknown
  criterion/check IDs.
- `formatValidationResult(result)` returns `"valid"` or
  `"invalid:\n- <error>"` lines.
- `formatToolEvidenceSummary(value)` returns
  `"<toolId> <name> <version> run <runId>: pass=N fail=N unverified=N na=N; criticalFailures=N"`.
- `formatManualEvidenceSummary(value)` returns
  `"manual evidence run <runId>: ferroapi: pass=N fail=N unverified=N na=N; criticalFailures=N; yaak: ..."`.
- `detail`, `notes`, `host` and `environment` are not scanned for secret values by
  the validators. The runner owns redaction before writing evidence; see section 8.

### 7.6 Rubric exports for runners and scorer

`scripts/benchmark/lib/rubric.mjs` exports:

- `RUBRIC` — frozen rubric (schema version 1, 5 areas, 20 criteria, 146 checks).
- `EVIDENCE_LABELS`, `OBSERVATION_STATUSES`, `EXPECTED_AREA_WEIGHTS`,
  `EXPECTED_CHECK_COUNTS`.
- `validateRubric(value)` → `{ ok, errors }`;
  `assertValidRubric(value)` throws on invalid input. The module validates its own
  frozen rubric on import.
- `findCheck(criterionId, checkId)` → `{ area, criterion, check } | null`.
- `listCriteria()` and `listChecks(criterionId?)` — reporting helpers including
  `possiblePoints`, `manualOnly`, `docsAllowed`, metric metadata and subcheck
  counts.
- `possiblePoints(criterionId, checkId)` — maximum points for one check.
- `scoreMetricValue(criterionId, checkId, value)` → 0–4.
- `computeCheckPoints(observation)` → earned points for one check.
- `computeToolScore(observations, criticalFailures?)` → `{ earned, possible,
verifiedWeight, unverifiedWeight, naWeight, range: { min, max },
provisionalNormalized, fullyVerified, criticalZeroedCriteria, perCriterion }`.
- `compareToolScores(scoreA, scoreB)` → `{ verdict, leader, difference, separation,
overlap, fullyVerified, rangeA, rangeB, normalizedA, normalizedB, reason }`
  where `verdict` is `clear`, `modest`, `narrow`, `tie` or `inconclusive`,
  `difference` is the raw earned-point difference and `separation` is the
  disjoint range gap (`0` on overlap).

## 8. Safety and hygiene rules

These rules apply to every runner, manual session and evidence bundle:

- **External artifacts stay outside the repository.** Yaak downloads, installers,
  run directories and captured evidence live under an approved external Desktop
  benchmark folder outside this repository (for example a sibling folder named
  `FerroAPI-Yaak-Bench`). Do not commit the absolute path or any third-party
  binary; configure the root per environment.
- **FerroAPI run roots live under the OS temp directory** (`%TEMP%` on Windows),
  in unique direct children with the harness prefix. Cleanup is limited to direct
  children of the temp directory whose names start with that prefix. Never clean
  the external corpus or benchmark folder.
- **Pinned downloads only.** Third-party corpus files are fetched from pinned
  `raw.githubusercontent.com` commits and verified against the manifest size and
  SHA-256 before use. Yaak release downloads are verified against published
  digests (check `E1.download-digest-verified`). Do not clone or run repository
  code from downloaded corpora.
- **Never execute downloaded repository code.** Postman, Bruno, Insomnia and
  OpenAPI artifacts are imported and parsed as data only. Pre-request scripts,
  tests and other embedded scripts must not be evaluated.
- **Loopback-only execution for generated tasks.** HTTP, GraphQL, WebSocket and
  SSE traffic goes only to local loopback servers. No unexpected external egress
  is allowed during local tasks (`E3.no-unexpected-egress`). The only public
  network traffic is pinned corpus or release downloads verified by digest.
- **Fake secrets only.** Generate a per-run fake secret; never use real
  credentials, tokens, cookies or personal data. Scan captured stdout, stderr,
  logs, reports, error messages and evidence files for the fake secret. It must be
  absent (`P3.secret-absent-logs-evidence`, `E3.no-fake-secret-in-logs`). Never
  put secret values in `detail`, `notes`, `evidenceRef`, `host`, `environment` or
  screenshot captions.
- **Workspace protection.** Use fresh throwaway workspaces under the run root. Do
  not modify a real user workspace. Hash sentinel files before and after import,
  environment apply, re-import and stress runs and verify they are unchanged.
- **Local-first privacy.** No sign-in, account or cloud service is required for
  local tasks. Do not upload evidence or workspace data automatically; keep
  evidence references relative or external.
- **Evidence hygiene.** Record only sanitized, bounded details. Prefer relative
  `evidenceRef` paths under the approved external root or run root. Do not embed
  raw third-party specs, binaries or full response bodies in committed evidence.
- **Read-only and manual evidence.** GUI criteria `U3`/`U4` require
  `manual-observed` evidence and cannot pass on documentation. Critical safety
  failures (`C2`, `E1`, `E3`, or any declared critical failure) zero the
  criterion's earned points and must be recorded with `verified-runtime` evidence
  (or `manual-observed` for manual-only criteria).

## 9. Ownership boundaries and verification

Frozen ownership for this task (branch `feature/step3-benchmark`):

| File                                        | Role                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------- |
| `docs/benchmark-rubric.md`                  | This rubric, scoring, evidence and safety specification.              |
| `scripts/benchmark/lib/rubric.mjs`          | Frozen rubric data, validation, metric mapping and scoring helpers.   |
| `scripts/benchmark/lib/evidence-schema.mjs` | Strict ToolEvidence and ManualEvidence validators and format helpers. |
| `scripts/benchmark/lib/rubric.test.mjs`     | Deterministic unit tests for weights, thresholds, scoring and schema. |

- **Runners (Agent B)** import `RUBRIC`, `scoreMetricValue`,
  `validateToolEvidence`/`validateManualEvidence` and the evidence formatters.
  They must emit schema version 1 documents and must not change the rubric,
  criterion weights or check IDs.
- **Scorer (Agent C)** imports `computeCheckPoints`, `computeToolScore`,
  `compareToolScores`, `validateToolEvidence` and `validateManualEvidence`. It
  must use the exported weights and formulas rather than re-hardcoding them.
- No existing repository files, scripts or tests are modified by the rubric
  contract. Third-party artifacts and evidence stay outside the repository.

Verification commands:

```powershell
pnpm vitest run scripts/benchmark/lib/rubric.test.mjs
pnpm typecheck
```

The tests are deterministic and perform no file or network I/O. They cover area
and criterion weights, check counts, unique IDs, `I2` sampling metadata, U1
threshold boundaries, check/tool scoring, verdict rules, rubric mutation
rejection, valid and invalid `ToolEvidence`/`ManualEvidence` cases, docs-verified
and manual-only restrictions, duplicate detection, metric/subcheck bounds and
format helpers.
