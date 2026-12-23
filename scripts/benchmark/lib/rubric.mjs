// @ts-check
// Frozen FerroAPI Step 3 benchmark rubric, metric thresholds and scoring helpers.

/**
 * @typedef {object} MetricThreshold
 * @property {number} max
 * @property {number} score
 */

/**
 * @typedef {object} MetricDefinition
 * @property {string} name
 * @property {string} unit
 * @property {'lower-is-better'} direction
 * @property {string} measurement
 * @property {MetricThreshold[]} thresholds
 */

/** @typedef {'binary' | 'metric' | 'fidelity'} CheckKind */

/**
 * @typedef {object} RubricCheck
 * @property {string} id
 * @property {CheckKind} kind
 * @property {string} description
 * @property {boolean} [docsAllowed]
 * @property {string} [field]
 * @property {number} [subcheckCount]
 * @property {number} [totalSubchecks]
 * @property {MetricDefinition} [metric]
 */

/**
 * @typedef {object} FidelitySampling
 * @property {number} artifactCount
 * @property {number} requestsPerArtifact
 * @property {number} fieldCount
 * @property {number} subchecksPerField
 * @property {number} totalSubchecks
 * @property {string} artifactRule
 * @property {string} requestRule
 * @property {string[]} fields
 */

/**
 * @typedef {object} RubricCriterion
 * @property {string} id
 * @property {string} name
 * @property {number} weight
 * @property {string} description
 * @property {boolean} [manualOnly]
 * @property {boolean} [docsAllowed]
 * @property {boolean} [safetyCritical]
 * @property {FidelitySampling} [sampling]
 * @property {Array<{ id: string, description: string }>} [supplementaryEvidence]
 * @property {RubricCheck[]} checks
 */

/**
 * @typedef {object} RubricArea
 * @property {string} id
 * @property {string} name
 * @property {number} weight
 * @property {RubricCriterion[]} criteria
 */

/**
 * @typedef {object} Rubric
 * @property {number} schemaVersion
 * @property {string} name
 * @property {string} description
 * @property {number} totalWeight
 * @property {{ description: string, realworldReport: string, baseCommit: string }} baseline
 * @property {RubricArea[]} areas
 */

/**
 * @typedef {object} CheckObservation
 * @property {string} criterionId
 * @property {string} checkId
 * @property {'pass' | 'fail' | 'unverified' | 'na'} status
 * @property {{ name: string, value: number, unit: string, score: number }} [metric]
 * @property {{ passed: number, total: number }} [subchecks]
 */

/**
 * @typedef {object} CriterionScore
 * @property {string} criterionId
 * @property {number} earned
 * @property {number} possible
 * @property {number} verifiedWeight
 * @property {number} unverifiedWeight
 * @property {number} naWeight
 * @property {boolean} criticalZeroed
 */

/**
 * @typedef {object} ToolScore
 * @property {number} earned
 * @property {number} possible
 * @property {number} verifiedWeight
 * @property {number} unverifiedWeight
 * @property {number} naWeight
 * @property {{ min: number, max: number }} range
 * @property {number | null} provisionalNormalized
 * @property {boolean} fullyVerified
 * @property {string[]} criticalZeroedCriteria
 * @property {CriterionScore[]} perCriterion
 */

/** @type {ReadonlyArray<'verified-runtime' | 'manual-observed' | 'docs-verified' | 'unverified' | 'na'>} */
export const EVIDENCE_LABELS = Object.freeze([
  'verified-runtime',
  'manual-observed',
  'docs-verified',
  'unverified',
  'na',
])

/** @type {ReadonlyArray<'pass' | 'fail' | 'unverified' | 'na'>} */
export const OBSERVATION_STATUSES = Object.freeze(['pass', 'fail', 'unverified', 'na'])

export const EXPECTED_AREA_WEIGHTS = Object.freeze({ A: 20, B: 20, C: 20, D: 20, E: 20 })

export const EXPECTED_CHECK_COUNTS = Object.freeze({
  P1: 16,
  P2: 12,
  P3: 5,
  P4: 3,
  I1: 25,
  I2: 12,
  I3: 5,
  I4: 3,
  C1: 7,
  C2: 7,
  C3: 6,
  U1: 5,
  U2: 6,
  U3: 7,
  U4: 7,
  E1: 5,
  E2: 4,
  E3: 5,
  E4: 3,
  E5: 3,
})

/**
 * Build a homogeneous list of binary checks.
 * @param {string} criterionId
 * @param {Array<[string, string]>} entries
 * @returns {RubricCheck[]}
 */
function binaryChecks(criterionId, entries) {
  return entries.map(([slug, description]) => ({
    id: `${criterionId}.${slug}`,
    kind: 'binary',
    description,
  }))
}

/**
 * Deep-freeze a JSON-like value.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) {
      deepFreeze(/** @type {Record<string, unknown>} */ (value)[key])
    }
  }
  return value
}

const FIDELITY_FIELDS = Object.freeze([
  ['method', 'HTTP method is preserved.'],
  ['url-path', 'URL, host and path are preserved.'],
  ['headers', 'Headers and header values are preserved.'],
  ['query-params', 'Query parameters and their enabled/disabled state are preserved.'],
  ['body', 'Body mode, content type and body content are preserved.'],
  ['auth', 'Authentication type and non-secret configuration are preserved.'],
  ['variables', 'Request variables and substitution references are preserved.'],
  ['folders', 'Folder hierarchy and folder membership are preserved.'],
  ['names', 'Request, folder and collection names are preserved.'],
  ['examples', 'Saved examples and example responses are preserved.'],
  ['environment-references', 'Environment references and environment names are preserved.'],
  ['protocol-request-type', 'Protocol and request type (HTTP, GraphQL, etc.) are preserved.'],
])

const FIDELITY_SAMPLING = Object.freeze({
  artifactCount: 5,
  requestsPerArtifact: 3,
  fieldCount: 12,
  subchecksPerField: 15,
  totalSubchecks: 180,
  artifactRule:
    'Walk the 25 pinned artifacts in scripts/realworld/corpus/manifest.json manifest order. ' +
    'Select the first artifact for each distinct expectedImportFormat (OpenApi, Swagger, Postman, Insomnia, Bruno), then stop at five artifacts. ' +
    'If fewer than five formats are present, continue in manifest order without duplicates.',
  requestRule:
    'For each sampled artifact, flatten imported requests and sort them by full folder path then request name using Unicode code-unit order. ' +
    'Select indices 0, floor(n / 2) and n - 1. If an index repeats because n < 3, fill from the first unused index in ascending order. ' +
    'Every selected artifact has at least three requests, so each field check has exactly 15 subchecks.',
  fields: FIDELITY_FIELDS.map(([field]) => field),
})

const FIDELITY_CHECKS = FIDELITY_FIELDS.map(([field, description]) => ({
  id: `I2.${field}`,
  kind: 'fidelity',
  field,
  subcheckCount: 15,
  totalSubchecks: 180,
  description: `${description} Evaluated over the 15 deterministically sampled requests (one binary subcheck per request).`,
}))

export const RUBRIC = deepFreeze(
  /** @type {Rubric} */ ({
    schemaVersion: 1,
    name: 'FerroAPI Step 3 benchmark rubric',
    description:
      'A frozen 100-point, five-area comparison rubric for FerroAPI and Yaak on identical pinned tasks.',
    totalWeight: 100,
    baseline: {
      description:
        'Baseline tasks, corpus and expected behavior come from the Step 2 real-world validation. The baseline is the pinned real-world corpus and its documented results, not a competitor score.',
      realworldReport: 'docs/realworld-report.md',
      baseCommit: '1298b47',
    },
    areas: [
      {
        id: 'A',
        name: 'Protocol & Execution',
        weight: 20,
        criteria: [
          {
            id: 'P1',
            name: 'HTTP core correctness',
            weight: 7,
            description:
              'The 16 generated loopback HTTP fixtures are the task set: GET JSON (the 2xx JSON task), POST JSON, PUT text, PATCH form, DELETE, redirect follow, redirect no-follow, 404 report, 500 report, gzip decode, chunked response, large body/truncation, binary/base64, multipart upload, timeout and secret redaction. Each check is binary.',
            checks: binaryChecks('P1', [
              [
                'http-get-json',
                'GET /json returns 2xx JSON with the expected body and content type.',
              ],
              [
                'http-post-json',
                'POST /echo with a JSON body; the echoed JSON matches the sent payload.',
              ],
              [
                'http-put-text',
                'PUT /echo with a text/plain body; the echo matches the sent text.',
              ],
              [
                'http-patch-form',
                'PATCH /echo with an application/x-www-form-urlencoded body; the echo matches.',
              ],
              ['http-delete-none', 'DELETE /echo succeeds and reports the expected status.'],
              [
                'http-redirect-follow',
                '302 redirect is followed to 200 and the final response is reported.',
              ],
              [
                'http-redirect-no-follow',
                '302 redirect is not followed; the 3xx status and Location header are reported.',
              ],
              ['http-status-404', '404 response is reported as an HTTP result, not a crash.'],
              ['http-status-500', '500 response is reported as an HTTP result, not a crash.'],
              ['http-gzip', 'gzip-encoded response is decoded correctly.'],
              ['http-chunked', 'chunked transfer-encoding response is read completely.'],
              [
                'http-large',
                'large text response is received and preview truncation is reported without corrupting the result.',
              ],
              ['http-binary', 'binary response is shown as a base64 preview.'],
              ['http-multipart', 'multipart/form-data upload with the generated fixture succeeds.'],
              [
                'http-timeout',
                'request timeout against the delayed loopback endpoint produces a clean timeout error.',
              ],
              [
                'http-secret-redaction',
                'a secret value in response headers or body is redacted in the displayed result.',
              ],
            ]),
          },
          {
            id: 'P2',
            name: 'GraphQL',
            weight: 5,
            description:
              'The 12 generated GraphQL requests in scripts/realworld/corpus/manifest.json generated.graphqlRequests are the task set. One binary check per generated file. Schema/introspection access is folded into the github-viewer check where offered; no extra check is added.',
            checks: binaryChecks('P2', [
              [
                'countries-list',
                'CountriesList query with no variables against the countries schema.',
              ],
              ['country-by-code', 'CountryByCode with code IR and bearer auth.'],
              [
                'country-name-localized',
                'CountryNameLocalized with code DE and lang de and bearer auth.',
              ],
              ['continent-by-code', 'ContinentByCode with code AS.'],
              ['countries-filtered', 'CountriesFiltered with nested filter variables.'],
              ['languages-list', 'LanguagesList anonymous query.'],
              ['language-by-code', 'LanguageByCode with code fa.'],
              [
                'github-viewer',
                'GitHub Viewer query; includes schema/introspection access where the client offers it.',
              ],
              ['github-repository', 'RepositorySummary with owner/name variables.'],
              ['github-search-repos', 'SearchRepositories with query/first variables.'],
              ['github-organization', 'OrganizationRepos with login variable.'],
              ['github-issue', 'RepositoryIssue with owner/name/number variables.'],
            ]),
          },
          {
            id: 'P3',
            name: 'Auth, environment & redaction',
            weight: 4,
            description:
              'Environment substitution, missing-variable handling, auth header injection and secret hygiene. Each check is binary.',
            checks: binaryChecks('P3', [
              [
                'env-substitution',
                'Environment variables are substituted into URL, headers and body at send time.',
              ],
              [
                'missing-variable-error',
                'A missing environment variable produces a clean, actionable error without a crash.',
              ],
              [
                'auth-header-injection',
                'Bearer, Basic and API-key auth modes inject the expected headers without leaking values into unrelated fields.',
              ],
              [
                'secret-redaction-output',
                'Secret values are redacted in displayed output, reports and error messages.',
              ],
              [
                'secret-absent-logs-evidence',
                'The fake secret is absent from logs, reports and collected evidence files.',
              ],
            ]),
          },
          {
            id: 'P4',
            name: 'Streaming protocols',
            weight: 4,
            description:
              'WebSocket and SSE behavior, including clean cancellation and resume. Each check is binary.',
            supplementaryEvidence: [
              {
                id: 'P4.grpc',
                description:
                  'gRPC connectivity and unary/stream behavior are recorded as supplementary unscored evidence and never change the P4 score.',
              },
            ],
            checks: binaryChecks('P4', [
              [
                'websocket-connect-send-receive',
                'WebSocket connection opens, sends a message and receives the loopback response.',
              ],
              [
                'sse-multiple-events',
                'SSE connection receives multiple events with correct event data and IDs.',
              ],
              [
                'stream-cancel-resume',
                'A stream can be cancelled cleanly and resumed with Last-Event-ID where the client supports it.',
              ],
            ]),
          },
        ],
      },
      {
        id: 'B',
        name: 'Import & Schema Fidelity',
        weight: 20,
        criteria: [
          {
            id: 'I1',
            name: 'Format coverage and parse success',
            weight: 6,
            description:
              'One binary check per pinned import artifact from scripts/realworld/corpus/manifest.json, aligned to the 25 artifacts in docs/realworld-report.md section 3.2. Check IDs are I1.<artifact-id>.',
            checks: binaryChecks('I1', [
              ['swagger-petstore-openapi', 'OpenAPI 3 Swagger Petstore YAML parses and imports.'],
              ['oas-examples-2.0-petstore', 'Swagger 2.0 Petstore JSON parses and imports.'],
              [
                'oas-examples-2.0-petstore-expanded',
                'Swagger 2.0 expanded Petstore JSON parses and imports.',
              ],
              ['oas-examples-3.0-petstore', 'OpenAPI 3.0 Petstore JSON parses and imports.'],
              ['oas-examples-3.0-star-trek', 'OpenAPI 3.0 Star Trek JSON parses and imports.'],
              [
                'oas-examples-3.0-request-examples',
                'OpenAPI 3.0 request/response examples JSON parses and imports.',
              ],
              [
                'oas-examples-3.1-train-travel',
                'OpenAPI 3.1 train travel JSON parses and imports.',
              ],
              [
                'openapi-directory-github-1.1.4',
                'large GitHub REST OpenAPI 3 YAML parses and imports.',
              ],
              [
                'openapi-directory-adafruit-2.0.0',
                'Adafruit IO Swagger 2.0 YAML parses and imports.',
              ],
              [
                'rest-api-description-github',
                'large GitHub REST OpenAPI 3 JSON parses and imports.',
              ],
              ['oai-v3.0-pass-petstore', 'OAI OpenAPI 3.0 pass Petstore YAML parses and imports.'],
              [
                'oai-v3.0-pass-petstore-expanded',
                'OAI OpenAPI 3.0 pass expanded Petstore YAML parses and imports.',
              ],
              ['oai-v3.0-pass-uspto', 'OAI OpenAPI 3.0 pass USPTO YAML parses and imports.'],
              ['newman-sample-collection', 'Postman v2.0 sample collection parses and imports.'],
              [
                'newman-overrides-collection',
                'Postman v2.1 overrides fixture collection parses and imports.',
              ],
              [
                'newman-multi-level-folders-v2',
                'Postman nested folder collection parses and imports.',
              ],
              [
                'newman-redirect-with-body',
                'Postman redirect fixture collection parses and imports.',
              ],
              [
                'newman-globals-env-data-files',
                'Postman globals/environment data-file collection parses and imports.',
              ],
              ['insomnia-v4-export', 'Insomnia v4 export parses and imports.'],
              [
                'bruno-migrate-to-yml-collection',
                'Bruno migrate-to-yml collection folder parses and imports.',
              ],
              [
                'bruno-generate-docs-collection',
                'Bruno generate-docs collection folder parses and imports.',
              ],
              [
                'postman-collection-v2-http-status',
                'Postman v2.0 HTTP status collection parses and imports.',
              ],
              [
                'postman-collection-nested-v2',
                'Postman v2 nested folder collection parses and imports.',
              ],
              [
                'postman-collection-nested-v2-no-names',
                'Postman v2 nested collection without request names parses and imports.',
              ],
              ['stripe-openapi3', 'large Stripe OpenAPI 3 YAML parses and imports.'],
            ]),
          },
          {
            id: 'I2',
            name: 'Structural fidelity',
            weight: 6,
            description:
              'Twelve field checks over five deterministically sampled artifacts and three requests per artifact. Each field check has 15 binary subchecks; the criterion has 180 equal-weight subchecks in total. Points are proportional to passed subchecks.',
            sampling: FIDELITY_SAMPLING,
            checks: FIDELITY_CHECKS,
          },
          {
            id: 'I3',
            name: 'Scale and invalid-input safety',
            weight: 5,
            description:
              'Largest-spec import time and malformed-input safety. Each check is binary.',
            checks: binaryChecks('I3', [
              [
                'largest-spec-import-under-300s',
                'The largest pinned spec imports successfully within 300 seconds.',
              ],
              [
                'oversized-probe-rejected',
                'The 20 MiB + 1 byte malformed probe is rejected with INVALID_INPUT.',
              ],
              [
                'clear-error-reported',
                'The rejection reports the documented clear error and 20 MiB limit.',
              ],
              ['no-crash', 'The rejected import does not crash or hang the application or CLI.'],
              [
                'workspace-sentinel-unchanged',
                'Workspace sentinel files are unchanged after the rejected import.',
              ],
            ]),
          },
          {
            id: 'I4',
            name: 'Environments and re-import',
            weight: 3,
            description:
              'Environment application, duplicate-free re-import and sentinel preservation. Each check is binary.',
            checks: binaryChecks('I4', [
              [
                'environment-parse-apply',
                'Pinned Postman and Bruno environment files parse and apply the expected variables.',
              ],
              [
                'reimport-no-duplicates',
                'A second import creates no duplicates and reports skipped or overwritten items.',
              ],
              [
                'sentinel-files-intact',
                'Sentinel workspace files remain byte-identical after environment apply and re-import.',
              ],
            ]),
          },
        ],
      },
      {
        id: 'C',
        name: 'CLI, Automation, MCP & AI Readiness',
        weight: 20,
        criteria: [
          {
            id: 'C1',
            name: 'CLI execution and scripting',
            weight: 7,
            description:
              'Non-interactive CLI execution, scripting output and process behavior. Each check is binary.',
            checks: binaryChecks('C1', [
              [
                'non-interactive-single-request',
                'A single request runs non-interactively from a clean shell and exits without prompts.',
              ],
              [
                'folder-batch-run',
                'A folder or collection batch runs all selected requests with a summary.',
              ],
              [
                'machine-readable-output',
                'Machine-readable JSON or report output is available and parses cleanly.',
              ],
              [
                'distinct-exit-codes',
                'Success and failure use distinct, documented process exit codes.',
              ],
              [
                'deterministic-ordering',
                'Output ordering is deterministic and no stray interactive or debug output is mixed into reports.',
              ],
              [
                'parallel-or-fail-fast',
                'Batch execution exposes a working parallel or fail-fast control.',
              ],
              [
                'docs-install-version-help-workspace',
                'Install, version, help and data-directory/workspace selection are documented and work from the CLI.',
              ],
            ]),
          },
          {
            id: 'C2',
            name: 'MCP server and agent safety',
            weight: 7,
            description:
              'MCP server startup, tool surface, safety guards, redaction and local transport. Each check is binary. This criterion is safety-critical.',
            safetyCritical: true,
            checks: binaryChecks('C2', [
              ['server-start-connect', 'The MCP server starts and a client connects successfully.'],
              [
                'tool-discovery-schemas',
                'Tool discovery returns the documented tools with valid input schemas.',
              ],
              [
                'workspace-request-inspection',
                'Tools can inspect the workspace and list requests without mutating them.',
              ],
              [
                'request-execution-tool',
                'A documented tool executes a request and returns a structured result.',
              ],
              [
                'read-only-guard',
                'A read-only mode or equivalent guard prevents unintended workspace mutation.',
              ],
              [
                'secret-redaction-bounded-output',
                'Tool output redacts secrets and bounds response size.',
              ],
              [
                'latency-localhost-binding',
                'Measured tool latency is recorded, and the server binds to localhost only or uses stdio transport.',
              ],
            ]),
          },
          {
            id: 'C3',
            name: 'Headless import/export/sync and automation docs',
            weight: 6,
            description:
              'Headless import/export, Git-friendly sync and automation documentation. Each check is binary. Only the documentation check may pass with docs-verified evidence.',
            docsAllowed: true,
            checks: [
              ...binaryChecks('C3', [
                [
                  'headless-import-real-format',
                  'At least one real corpus format imports headlessly from the CLI.',
                ],
                [
                  'export-round-trip',
                  'Exported data re-imports with equivalent requests, folders and environments.',
                ],
                [
                  'cli-import-export',
                  'Documented CLI commands perform import and export without the GUI.',
                ],
                [
                  'git-friendly-sync-export',
                  'Plain-text Git-friendly sync/export produces reviewable diffs.',
                ],
                [
                  'cli-help-schema-introspection',
                  'CLI help and schema introspection describe the import/export and automation surface.',
                ],
              ]),
              {
                id: 'C3.agent-automation-docs',
                kind: 'binary',
                docsAllowed: true,
                description:
                  'Agent and automation documentation includes working examples and expected outputs.',
              },
            ],
          },
        ],
      },
      {
        id: 'D',
        name: 'UX, Performance & Stability',
        weight: 20,
        criteria: [
          {
            id: 'U1',
            name: 'Measured performance and footprint',
            weight: 6,
            description:
              'Five lower-is-better metrics, each worth 1.2 points at full score. Metric observations record the measured value and a 0-4 score from the thresholds below.',
            checks: [
              {
                id: 'U1.cold-cli-single-request',
                kind: 'metric',
                description: 'Median cold CLI single-request time over 10 runs against loopback.',
                metric: {
                  name: 'Cold CLI single-request median',
                  unit: 's',
                  direction: 'lower-is-better',
                  measurement: 'Median of 10 cold CLI single requests against a loopback server.',
                  thresholds: [
                    { max: 0.5, score: 4 },
                    { max: 1, score: 3 },
                    { max: 2, score: 2 },
                    { max: 5, score: 1 },
                  ],
                },
              },
              {
                id: 'U1.largest-spec-import',
                kind: 'metric',
                description: 'Wall-clock time to import the largest pinned spec.',
                metric: {
                  name: 'Largest pinned spec import',
                  unit: 's',
                  direction: 'lower-is-better',
                  measurement: 'Wall-clock import time for the largest pinned spec.',
                  thresholds: [
                    { max: 30, score: 4 },
                    { max: 90, score: 3 },
                    { max: 180, score: 2 },
                    { max: 300, score: 1 },
                  ],
                },
              },
              {
                id: 'U1.batch-100-loopback',
                kind: 'metric',
                description: 'Total wall-clock time for a 100-request loopback batch.',
                metric: {
                  name: '100-request loopback batch total',
                  unit: 's',
                  direction: 'lower-is-better',
                  measurement: 'Total wall-clock time for 100 loopback requests in one batch.',
                  thresholds: [
                    { max: 5, score: 4 },
                    { max: 15, score: 3 },
                    { max: 30, score: 2 },
                    { max: 60, score: 1 },
                  ],
                },
              },
              {
                id: 'U1.peak-rss',
                kind: 'metric',
                description: 'Peak resident set size during the batch or a held MCP session.',
                metric: {
                  name: 'Peak RSS batch or held MCP session',
                  unit: 'MB',
                  direction: 'lower-is-better',
                  measurement:
                    'Peak resident set size for the 100-request batch or a held MCP session.',
                  thresholds: [
                    { max: 150, score: 4 },
                    { max: 300, score: 3 },
                    { max: 600, score: 2 },
                    { max: 1024, score: 1 },
                  ],
                },
              },
              {
                id: 'U1.installed-footprint',
                kind: 'metric',
                description: 'Installed application plus CLI binary footprint.',
                metric: {
                  name: 'Installed app + CLI footprint',
                  unit: 'MB',
                  direction: 'lower-is-better',
                  measurement: 'On-disk size of the installed application plus the CLI binary.',
                  thresholds: [
                    { max: 150, score: 4 },
                    { max: 300, score: 3 },
                    { max: 750, score: 2 },
                    { max: 1536, score: 1 },
                  ],
                },
              },
            ],
          },
          {
            id: 'U2',
            name: 'Stability and error handling',
            weight: 5,
            description: 'Repeated runs and clean error states. Each check is binary.',
            checks: binaryChecks('U2', [
              [
                'repeated-batch-no-failures',
                'Repeated and batch runs complete without intermittent failures.',
              ],
              [
                'malformed-workspace-rejected',
                'A malformed workspace is rejected cleanly without data loss.',
              ],
              ['missing-env-error', 'A missing environment produces a clear error.'],
              ['timeout-error', 'A request timeout produces a clear, bounded error.'],
              [
                'connection-refused-error',
                'A connection-refused error is reported clearly without a crash.',
              ],
              [
                'partial-batch-failure-report',
                'A partially failing batch reports the failed items and exits nonzero without crashing.',
              ],
            ]),
          },
          {
            id: 'U3',
            name: 'Core GUI workflow',
            weight: 5,
            description:
              'Core desktop workflow. Each check is binary, manual/evidence-gated and requires manual-observed evidence. Documentation alone cannot pass these checks.',
            manualOnly: true,
            checks: binaryChecks('U3', [
              ['launch-open-workspace', 'The GUI launches and opens an existing workspace.'],
              ['create-edit-request', 'A request can be created and edited.'],
              ['send-request', 'A request can be sent from the GUI.'],
              [
                'inspect-response',
                'Status, headers, body and timing are inspectable after a response.',
              ],
              ['history', 'Request history is available and usable.'],
              ['environment-selector', 'The environment selector switches the active environment.'],
              ['readable-error-state', 'Errors are shown in a readable, actionable state.'],
            ]),
          },
          {
            id: 'U4',
            name: 'UX breadth and discoverability',
            weight: 4,
            description:
              'Broader desktop UX. Each check is binary, manual/evidence-gated and requires manual-observed evidence. Documentation alone cannot pass these checks.',
            manualOnly: true,
            checks: binaryChecks('U4', [
              ['auth-configuration-ui', 'Authentication can be configured in the GUI.'],
              ['code-generation', 'Code generation is available and produces usable output.'],
              [
                'templates-variable-completion',
                'Templates and variable completion help author requests.',
              ],
              ['response-viewer-modes', 'The response viewer offers useful display modes.'],
              [
                'keyboard-shortcuts-command-palette',
                'Keyboard shortcuts or a command palette are available.',
              ],
              ['themes', 'Themes are available and apply correctly.'],
              ['cookie-jar-history-controls', 'Cookie jar and history controls are available.'],
            ]),
          },
        ],
      },
      {
        id: 'E',
        name: 'Packaging, Portability, Privacy & Trust',
        weight: 20,
        criteria: [
          {
            id: 'E1',
            name: 'Installer lifecycle and artifact trust',
            weight: 5,
            description:
              'Pinned download trust, install lifecycle and leftovers. Each check is binary. This criterion is safety-critical.',
            safetyCritical: true,
            checks: binaryChecks('E1', [
              [
                'download-digest-verified',
                'The pinned download is verified against the published SHA-256 digest.',
              ],
              [
                'silent-per-user-install',
                'A silent per-user install completes without administrator elevation.',
              ],
              ['clean-launch', 'The installed application launches cleanly.'],
              ['uninstall-removes-program-files', 'Uninstall removes installed program files.'],
              [
                'leftovers-documented',
                'Remaining user data is documented and limited to expected locations.',
              ],
            ]),
          },
          {
            id: 'E2',
            name: 'Portable storage and Git workflow',
            weight: 4,
            description:
              'Plain-file storage, Git workflow and account-free portability. Each check is binary.',
            checks: binaryChecks('E2', [
              [
                'user-readable-plain-files',
                'Workspace data is stored in user-readable plain files or is exportable.',
              ],
              [
                'git-diff-usable',
                'Workspace changes produce usable Git diffs and version control.',
              ],
              ['no-account-cloud-required', 'Core use requires no account or cloud service.'],
              [
                'export-backup-directory-sync',
                'Export, backup or directory sync works for portable storage.',
              ],
            ]),
          },
          {
            id: 'E3',
            name: 'Privacy, secrets and egress',
            weight: 5,
            description:
              'Secret hygiene, egress control and safe defaults. Each check is binary. This criterion is safety-critical.',
            safetyCritical: true,
            checks: binaryChecks('E3', [
              [
                'no-fake-secret-in-logs',
                'The fake secret is absent from logs, reports and output.',
              ],
              [
                'secrets-encryption-redaction',
                'Secret storage, encryption or redaction is documented and observed where supported.',
              ],
              ['no-unexpected-egress', 'No unexpected external egress occurs during local tasks.'],
              ['no-sign-in-required', 'No sign-in is required for local use.'],
              [
                'read-only-safe-defaults',
                'Read-only inspection or safe workspace defaults are available.',
              ],
            ]),
          },
          {
            id: 'E4',
            name: 'Licensing and release transparency',
            weight: 3,
            description:
              'License, provenance and security/privacy documentation. Each check is binary and may pass with docs-verified evidence.',
            docsAllowed: true,
            checks: binaryChecks('E4', [
              ['license-terms', 'License terms are clearly stated.'],
              [
                'release-provenance',
                'Pinned release/version provenance is available (version, commit or digest).',
              ],
              ['security-privacy-docs', 'Security and privacy documentation is accessible.'],
            ]).map((check) => ({ ...check, docsAllowed: true })),
          },
          {
            id: 'E5',
            name: 'Documentation, extensibility and offline use',
            weight: 3,
            description:
              'Getting-started documentation, extensibility and offline execution. Each check is binary. Only the getting-started check may pass with docs-verified evidence.',
            docsAllowed: true,
            checks: [
              {
                id: 'E5.getting-started-docs',
                kind: 'binary',
                docsAllowed: true,
                description:
                  'Getting-started documentation covers install, first run and a first request.',
              },
              {
                id: 'E5.extensibility-docs-local-test',
                kind: 'binary',
                description:
                  'Plugin, template or automation extensibility is documented and locally testable.',
              },
              {
                id: 'E5.offline-core-execution',
                kind: 'binary',
                description: 'Core request execution works offline without a forced sign-in.',
              },
            ],
          },
        ],
      },
    ],
  }),
)

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Validate a metric definition's thresholds are complete and monotonic.
 * @param {unknown} metric
 * @param {string} path
 * @param {string[]} errors
 */
function validateMetricDefinition(metric, path, errors) {
  if (!isRecord(metric)) {
    errors.push(`${path} must be an object`)
    return
  }
  if (!isNonEmptyString(metric.name)) {
    errors.push(`${path}.name must be a non-empty string`)
  }
  if (!isNonEmptyString(metric.unit)) {
    errors.push(`${path}.unit must be a non-empty string`)
  }
  if (!isNonEmptyString(metric.measurement)) {
    errors.push(`${path}.measurement must be a non-empty string`)
  }
  if (metric.direction !== 'lower-is-better') {
    errors.push(`${path}.direction must be lower-is-better`)
  }
  if (!Array.isArray(metric.thresholds)) {
    errors.push(`${path}.thresholds must be an array`)
    return
  }
  if (metric.thresholds.length !== 4) {
    errors.push(`${path}.thresholds must contain exactly 4 thresholds (scores 4, 3, 2, 1)`)
  }
  const expectedScores = [4, 3, 2, 1]
  let previousMax = -Infinity
  for (let index = 0; index < metric.thresholds.length; index += 1) {
    const threshold = metric.thresholds[index]
    const thresholdPath = `${path}.thresholds[${index}]`
    if (!isRecord(threshold)) {
      errors.push(`${thresholdPath} must be an object`)
      continue
    }
    if (!isPositiveFiniteNumber(threshold.max)) {
      errors.push(`${thresholdPath}.max must be a positive finite number`)
    } else {
      if (threshold.max <= previousMax) {
        errors.push(`${thresholdPath}.max must be strictly increasing`)
      }
      previousMax = threshold.max
    }
    const expectedScore = expectedScores[index]
    if (expectedScore !== undefined && threshold.score !== expectedScore) {
      errors.push(`${thresholdPath}.score must be ${expectedScore}`)
    }
  }
}

/**
 * Validate the frozen rubric structure and weights.
 * @param {unknown} [value]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateRubric(value = RUBRIC) {
  /** @type {string[]} */
  const errors = []
  if (!isRecord(value)) {
    return { ok: false, errors: ['rubric must be an object'] }
  }
  const rubric = /** @type {Record<string, any>} */ (value)
  if (rubric.schemaVersion !== 1) {
    errors.push('rubric.schemaVersion must be 1')
  }
  if (!isNonEmptyString(rubric.name)) {
    errors.push('rubric.name must be a non-empty string')
  }
  if (!isNonEmptyString(rubric.description)) {
    errors.push('rubric.description must be a non-empty string')
  }
  if (rubric.totalWeight !== 100) {
    errors.push('rubric.totalWeight must be 100')
  }
  if (!isRecord(rubric.baseline)) {
    errors.push('rubric.baseline must be an object')
  } else {
    for (const key of ['description', 'realworldReport', 'baseCommit']) {
      if (!isNonEmptyString(rubric.baseline[key])) {
        errors.push(`rubric.baseline.${key} must be a non-empty string`)
      }
    }
  }
  if (!Array.isArray(rubric.areas)) {
    errors.push('rubric.areas must be an array')
    return { ok: false, errors }
  }

  const expectedAreaWeights = /** @type {Record<string, number>} */ (EXPECTED_AREA_WEIGHTS)
  const expectedCheckCounts = /** @type {Record<string, number>} */ (EXPECTED_CHECK_COUNTS)
  const areaIds = new Set()
  const criterionIds = new Set()
  const checkIds = new Set()
  let totalWeight = 0

  for (const area of rubric.areas) {
    if (!isRecord(area)) {
      errors.push('rubric area must be an object')
      continue
    }
    if (!isNonEmptyString(area.id)) {
      errors.push('rubric area id must be a non-empty string')
      continue
    }
    if (areaIds.has(area.id)) {
      errors.push(`duplicate area id ${area.id}`)
    }
    areaIds.add(area.id)
    if (!isNonEmptyString(area.name)) {
      errors.push(`area ${area.id} name must be a non-empty string`)
    }
    if (!isPositiveFiniteNumber(area.weight)) {
      errors.push(`area ${area.id} weight must be a positive finite number`)
    } else {
      totalWeight += area.weight
      const expectedWeight = expectedAreaWeights[area.id]
      if (expectedWeight === undefined) {
        errors.push(`unexpected area id ${area.id}`)
      } else if (area.weight !== expectedWeight) {
        errors.push(`area ${area.id} weight must be ${expectedWeight}, got ${area.weight}`)
      }
    }
    if (!Array.isArray(area.criteria)) {
      errors.push(`area ${area.id} criteria must be an array`)
      continue
    }

    let areaCriterionWeight = 0
    for (const criterion of area.criteria) {
      if (!isRecord(criterion)) {
        errors.push(`area ${area.id} criterion must be an object`)
        continue
      }
      if (!isNonEmptyString(criterion.id)) {
        errors.push(`area ${area.id} criterion id must be a non-empty string`)
        continue
      }
      const criterionId = criterion.id
      if (criterionIds.has(criterionId)) {
        errors.push(`duplicate criterion id ${criterionId}`)
      }
      criterionIds.add(criterionId)
      if (!isNonEmptyString(criterion.name)) {
        errors.push(`criterion ${criterionId} name must be a non-empty string`)
      }
      if (!isNonEmptyString(criterion.description)) {
        errors.push(`criterion ${criterionId} description must be a non-empty string`)
      }
      if (!isPositiveFiniteNumber(criterion.weight)) {
        errors.push(`criterion ${criterionId} weight must be a positive finite number`)
      } else {
        areaCriterionWeight += criterion.weight
      }
      if (!Array.isArray(criterion.checks)) {
        errors.push(`criterion ${criterionId} checks must be an array`)
        continue
      }
      const expectedCount = expectedCheckCounts[criterionId]
      if (expectedCount === undefined) {
        errors.push(`unexpected criterion id ${criterionId}`)
      } else if (criterion.checks.length !== expectedCount) {
        errors.push(
          `criterion ${criterionId} must have ${expectedCount} checks, got ${criterion.checks.length}`,
        )
      }
      if (criterion.checks.length === 0) {
        errors.push(`criterion ${criterionId} must have at least one check`)
        continue
      }

      /** @type {Set<string>} */
      const kinds = new Set()
      let fidelityTotalSubchecks = 0
      let fidelitySubcheckCount = 0
      let fidelityCheckCount = 0
      for (const check of criterion.checks) {
        if (!isRecord(check)) {
          errors.push(`criterion ${criterionId} check must be an object`)
          continue
        }
        if (!isNonEmptyString(check.id)) {
          errors.push(`criterion ${criterionId} check id must be a non-empty string`)
          continue
        }
        const checkId = check.id
        if (!checkId.startsWith(`${criterionId}.`)) {
          errors.push(`check ${checkId} must start with ${criterionId}.`)
        }
        if (checkIds.has(checkId)) {
          errors.push(`duplicate check id ${checkId}`)
        }
        checkIds.add(checkId)
        if (!['binary', 'metric', 'fidelity'].includes(check.kind)) {
          errors.push(`check ${checkId} has invalid kind ${String(check.kind)}`)
          continue
        }
        kinds.add(check.kind)
        if (!isNonEmptyString(check.description)) {
          errors.push(`check ${checkId} description must be a non-empty string`)
        }
        if (check.docsAllowed !== undefined && typeof check.docsAllowed !== 'boolean') {
          errors.push(`check ${checkId} docsAllowed must be a boolean when present`)
        }
        if (check.kind === 'metric') {
          if (check.metric === undefined) {
            errors.push(`metric check ${checkId} must include a metric definition`)
          } else {
            validateMetricDefinition(check.metric, `check ${checkId}.metric`, errors)
          }
          if (check.subcheckCount !== undefined || check.totalSubchecks !== undefined) {
            errors.push(`metric check ${checkId} must not define subcheck counts`)
          }
        } else if (check.kind === 'fidelity') {
          if (!isNonEmptyString(check.field)) {
            errors.push(`fidelity check ${checkId} must include a field name`)
          }
          if (!Number.isInteger(check.subcheckCount) || check.subcheckCount <= 0) {
            errors.push(`fidelity check ${checkId} subcheckCount must be a positive integer`)
          } else {
            fidelitySubcheckCount = check.subcheckCount
          }
          if (!Number.isInteger(check.totalSubchecks) || check.totalSubchecks <= 0) {
            errors.push(`fidelity check ${checkId} totalSubchecks must be a positive integer`)
          } else {
            fidelityTotalSubchecks = check.totalSubchecks
          }
          if (check.metric !== undefined) {
            errors.push(`fidelity check ${checkId} must not define a metric`)
          }
          fidelityCheckCount += 1
        } else {
          if (check.metric !== undefined) {
            errors.push(`binary check ${checkId} must not define a metric`)
          }
          if (check.subcheckCount !== undefined || check.totalSubchecks !== undefined) {
            errors.push(`binary check ${checkId} must not define subcheck counts`)
          }
        }
      }
      if (kinds.size > 1) {
        errors.push(`criterion ${criterionId} must use a single check kind`)
      }

      if (kinds.has('fidelity')) {
        if (!isRecord(criterion.sampling)) {
          errors.push(`criterion ${criterionId} must include fidelity sampling metadata`)
        } else {
          const sampling = /** @type {Record<string, any>} */ (criterion.sampling)
          const expectedSampling =
            criterionId === 'I2'
              ? {
                  artifactCount: 5,
                  requestsPerArtifact: 3,
                  fieldCount: 12,
                  subchecksPerField: 15,
                  totalSubchecks: 180,
                }
              : null
          for (const key of [
            'artifactCount',
            'requestsPerArtifact',
            'fieldCount',
            'subchecksPerField',
            'totalSubchecks',
          ]) {
            if (!Number.isInteger(sampling[key]) || sampling[key] <= 0) {
              errors.push(`criterion ${criterionId} sampling.${key} must be a positive integer`)
            }
          }
          if (!isNonEmptyString(sampling.artifactRule)) {
            errors.push(`criterion ${criterionId} sampling.artifactRule must be a non-empty string`)
          }
          if (!isNonEmptyString(sampling.requestRule)) {
            errors.push(`criterion ${criterionId} sampling.requestRule must be a non-empty string`)
          }
          if (
            !Array.isArray(sampling.fields) ||
            sampling.fields.some((field) => !isNonEmptyString(field))
          ) {
            errors.push(`criterion ${criterionId} sampling.fields must be an array of field names`)
          } else if (sampling.fields.length !== sampling.fieldCount) {
            errors.push(`criterion ${criterionId} sampling.fields length must equal fieldCount`)
          }
          if (expectedSampling !== null) {
            for (const [key, expected] of Object.entries(expectedSampling)) {
              if (sampling[key] !== expected) {
                errors.push(`criterion ${criterionId} sampling.${key} must be ${expected}`)
              }
            }
          }
          if (
            Number.isInteger(sampling.fieldCount) &&
            Number.isInteger(sampling.subchecksPerField) &&
            sampling.totalSubchecks !== sampling.fieldCount * sampling.subchecksPerField
          ) {
            errors.push(
              `criterion ${criterionId} sampling.totalSubchecks must equal fieldCount * subchecksPerField`,
            )
          }
          if (fidelityCheckCount !== criterion.checks.length) {
            errors.push(
              `criterion ${criterionId} sampling requires every check to be fidelity kind`,
            )
          }
          if (fidelityCheckCount !== sampling.fieldCount) {
            errors.push(
              `criterion ${criterionId} fidelity check count must equal sampling.fieldCount`,
            )
          }
          if (fidelitySubcheckCount !== sampling.subchecksPerField) {
            errors.push(
              `criterion ${criterionId} fidelity subcheckCount must equal sampling.subchecksPerField`,
            )
          }
          if (fidelityTotalSubchecks !== sampling.totalSubchecks) {
            errors.push(
              `criterion ${criterionId} fidelity totalSubchecks must equal sampling.totalSubchecks`,
            )
          }
          const fieldNames = Array.isArray(sampling.fields) ? sampling.fields : []
          if (new Set(fieldNames).size !== fieldNames.length) {
            errors.push(`criterion ${criterionId} sampling.fields must be unique`)
          }
        }
      }

      if (Array.isArray(criterion.supplementaryEvidence)) {
        const supplementaryIds = new Set()
        for (const entry of criterion.supplementaryEvidence) {
          if (
            !isRecord(entry) ||
            !isNonEmptyString(entry.id) ||
            !isNonEmptyString(entry.description)
          ) {
            errors.push(
              `criterion ${criterionId} supplementaryEvidence entries need id and description`,
            )
            continue
          }
          if (supplementaryIds.has(entry.id)) {
            errors.push(
              `criterion ${criterionId} has duplicate supplementary evidence id ${entry.id}`,
            )
          }
          supplementaryIds.add(entry.id)
        }
      }
    }
    if (isPositiveFiniteNumber(area.weight) && areaCriterionWeight !== area.weight) {
      errors.push(
        `area ${area.id} criterion weights must sum to ${area.weight}, got ${areaCriterionWeight}`,
      )
    }
  }

  for (const expectedAreaId of Object.keys(expectedAreaWeights)) {
    if (!areaIds.has(expectedAreaId)) {
      errors.push(`missing expected area ${expectedAreaId}`)
    }
  }
  for (const expectedCriterionId of Object.keys(expectedCheckCounts)) {
    if (!criterionIds.has(expectedCriterionId)) {
      errors.push(`missing expected criterion ${expectedCriterionId}`)
    }
  }
  if (totalWeight !== 100) {
    errors.push(`area weights must sum to 100, got ${totalWeight}`)
  }
  if (typeof rubric.totalWeight === 'number' && totalWeight !== rubric.totalWeight) {
    errors.push(
      `area weights (${totalWeight}) must equal rubric.totalWeight (${rubric.totalWeight})`,
    )
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Throw when the rubric is invalid.
 * @param {unknown} [value]
 * @returns {any}
 */
export function assertValidRubric(value = RUBRIC) {
  const result = validateRubric(value)
  if (!result.ok) {
    throw new Error(
      `Invalid benchmark rubric:\n${result.errors.map((error) => `- ${error}`).join('\n')}`,
    )
  }
  return value
}

/**
 * Find a criterion and check by ID.
 * @param {string} criterionId
 * @param {string} checkId
 * @returns {{ area: RubricArea, criterion: RubricCriterion, check: RubricCheck } | null}
 */
export function findCheck(criterionId, checkId) {
  for (const area of RUBRIC.areas) {
    for (const criterion of area.criteria) {
      if (criterion.id !== criterionId) {
        continue
      }
      const check = criterion.checks.find((entry) => entry.id === checkId)
      return check ? { area, criterion, check } : null
    }
  }
  return null
}

/**
 * List every criterion in the rubric.
 * @returns {Array<{
 *   areaId: string,
 *   areaName: string,
 *   criterionId: string,
 *   name: string,
 *   description: string,
 *   weight: number,
 *   checkCount: number,
 *   manualOnly: boolean,
 *   docsAllowed: boolean,
 *   safetyCritical: boolean,
 * }>}
 */
export function listCriteria() {
  const result = []
  for (const area of RUBRIC.areas) {
    for (const criterion of area.criteria) {
      result.push({
        areaId: area.id,
        areaName: area.name,
        criterionId: criterion.id,
        name: criterion.name,
        description: criterion.description,
        weight: criterion.weight,
        checkCount: criterion.checks.length,
        manualOnly: criterion.manualOnly === true,
        docsAllowed: criterion.docsAllowed === true,
        safetyCritical: criterion.safetyCritical === true,
      })
    }
  }
  return result
}

/**
 * Points available for one check.
 * @param {RubricCriterion} criterion
 * @param {RubricCheck} check
 * @returns {number}
 */
function possiblePointsFor(criterion, check) {
  if (check.kind === 'metric') {
    const metricCount = criterion.checks.filter((entry) => entry.kind === 'metric').length
    if (metricCount === 0) {
      throw new Error(`Criterion ${criterion.id} has no metric checks`)
    }
    return criterion.weight / metricCount
  }
  if (check.kind === 'fidelity') {
    if (!check.totalSubchecks || !check.subcheckCount) {
      throw new Error(`Fidelity check ${check.id} is missing subcheck counts`)
    }
    return (criterion.weight / check.totalSubchecks) * check.subcheckCount
  }
  const binaryCount = criterion.checks.filter((entry) => entry.kind === 'binary').length
  if (binaryCount === 0) {
    throw new Error(`Criterion ${criterion.id} has no binary checks`)
  }
  return criterion.weight / binaryCount
}

/**
 * Maximum points one check can earn.
 * @param {string} criterionId
 * @param {string} checkId
 * @returns {number}
 */
export function possiblePoints(criterionId, checkId) {
  const found = findCheck(criterionId, checkId)
  if (!found) {
    throw new Error(`Unknown benchmark check ${criterionId}/${checkId}`)
  }
  return possiblePointsFor(found.criterion, found.check)
}

/**
 * List checks, optionally filtered by criterion ID.
 * @param {string | null} [criterionId]
 * @returns {Array<{
 *   areaId: string,
 *   criterionId: string,
 *   checkId: string,
 *   kind: CheckKind,
 *   description: string,
 *   possiblePoints: number,
 *   manualOnly: boolean,
 *   docsAllowed: boolean,
 *   metric?: MetricDefinition,
 *   subcheckCount?: number,
 * }>}
 */
export function listChecks(criterionId = null) {
  const result = []
  for (const area of RUBRIC.areas) {
    for (const criterion of area.criteria) {
      if (criterionId !== null && criterion.id !== criterionId) {
        continue
      }
      for (const check of criterion.checks) {
        /** @type {{
         *   areaId: string,
         *   criterionId: string,
         *   checkId: string,
         *   kind: CheckKind,
         *   description: string,
         *   possiblePoints: number,
         *   manualOnly: boolean,
         *   docsAllowed: boolean,
         *   metric?: MetricDefinition,
         *   subcheckCount?: number,
         * }} */
        const entry = {
          areaId: area.id,
          criterionId: criterion.id,
          checkId: check.id,
          kind: check.kind,
          description: check.description,
          possiblePoints: possiblePointsFor(criterion, check),
          manualOnly: criterion.manualOnly === true,
          docsAllowed: criterion.docsAllowed === true && check.docsAllowed === true,
        }
        if (check.metric) {
          entry.metric = check.metric
        }
        if (check.subcheckCount !== undefined) {
          entry.subcheckCount = check.subcheckCount
        }
        result.push(entry)
      }
    }
  }
  return result
}

/**
 * Map a measured lower-is-better metric value to a 0-4 score.
 * @param {string} criterionId
 * @param {string} checkId
 * @param {number} value
 * @returns {number}
 */
export function scoreMetricValue(criterionId, checkId, value) {
  const found = findCheck(criterionId, checkId)
  if (!found) {
    throw new Error(`Unknown benchmark check ${criterionId}/${checkId}`)
  }
  if (found.check.kind !== 'metric' || !found.check.metric) {
    throw new Error(`Check ${criterionId}/${checkId} is not a metric check`)
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`Metric value for ${criterionId}/${checkId} must be a finite number >= 0`)
  }
  for (const threshold of found.check.metric.thresholds) {
    if (value <= threshold.max) {
      return threshold.score
    }
  }
  return 0
}

/**
 * Compute earned points for a single check observation.
 * Binary checks earn all or nothing. Metric checks earn weight * score / 4.
 * Fidelity checks earn proportionally to passed subchecks, including on fail.
 * Unverified and na observations earn zero.
 * @param {CheckObservation} observation
 * @returns {number}
 */
export function computeCheckPoints(observation) {
  const found = findCheck(observation.criterionId, observation.checkId)
  if (!found) {
    throw new Error(`Unknown benchmark check ${observation.criterionId}/${observation.checkId}`)
  }
  if (!(/** @type {readonly string[]} */ (OBSERVATION_STATUSES).includes(observation.status))) {
    throw new Error(`Invalid check status ${String(observation.status)}`)
  }
  if (observation.status !== 'pass' && observation.status !== 'fail') {
    return 0
  }
  const { criterion, check } = found
  if (check.kind === 'binary') {
    return observation.status === 'pass' ? possiblePointsFor(criterion, check) : 0
  }
  if (check.kind === 'metric') {
    const metric = observation.metric
    if (!metric || !Number.isInteger(metric.score) || metric.score < 0 || metric.score > 4) {
      throw new Error(`Metric check ${check.id} needs a metric score from 0 to 4`)
    }
    if (observation.status === 'fail') {
      return 0
    }
    if (metric.score < 1) {
      throw new Error(`Metric check ${check.id} pass requires a score from 1 to 4`)
    }
    return possiblePointsFor(criterion, check) * (metric.score / 4)
  }
  const subchecks = observation.subchecks
  if (
    !subchecks ||
    !Number.isInteger(subchecks.passed) ||
    !Number.isInteger(subchecks.total) ||
    subchecks.total !== check.subcheckCount ||
    subchecks.passed < 0 ||
    subchecks.passed > subchecks.total
  ) {
    throw new Error(`Fidelity check ${check.id} needs valid subchecks.passed/total`)
  }
  if (observation.status === 'pass' && subchecks.passed !== subchecks.total) {
    throw new Error(`Fidelity check ${check.id} pass requires all subchecks to pass`)
  }
  if (observation.status === 'fail' && subchecks.passed >= subchecks.total) {
    throw new Error(`Fidelity check ${check.id} fail requires fewer than all subchecks to pass`)
  }
  if (!check.totalSubchecks) {
    throw new Error(`Fidelity check ${check.id} is missing totalSubchecks`)
  }
  return (criterion.weight / check.totalSubchecks) * subchecks.passed
}

/**
 * Score a tool's observations. Missing checks count as unverified.
 * @param {CheckObservation[]} observations
 * @param {Array<{ criterionId: string, checkId?: string }>} [criticalFailures]
 * @returns {ToolScore}
 */
export function computeToolScore(observations, criticalFailures = []) {
  if (!Array.isArray(observations)) {
    throw new TypeError('observations must be an array')
  }
  if (!Array.isArray(criticalFailures)) {
    throw new TypeError('criticalFailures must be an array')
  }
  /** @type {Map<string, CheckObservation>} */
  const observationMap = new Map()
  for (const observation of observations) {
    if (!isRecord(observation)) {
      throw new TypeError('observation must be an object')
    }
    const found = findCheck(observation.criterionId, observation.checkId)
    if (!found) {
      throw new Error(`Unknown benchmark check ${observation.criterionId}/${observation.checkId}`)
    }
    if (!(/** @type {readonly string[]} */ (OBSERVATION_STATUSES).includes(observation.status))) {
      throw new Error(`Invalid check status ${String(observation.status)}`)
    }
    const key = `${observation.criterionId}\u0000${observation.checkId}`
    if (observationMap.has(key)) {
      throw new Error(`Duplicate observation for ${observation.criterionId}/${observation.checkId}`)
    }
    observationMap.set(key, observation)
  }

  const allCriteria = new Set()
  for (const area of RUBRIC.areas) {
    for (const criterion of area.criteria) {
      allCriteria.add(criterion.id)
    }
  }
  const zeroedCriteria = new Set()
  for (const failure of criticalFailures) {
    if (!isRecord(failure) || !isNonEmptyString(failure.criterionId)) {
      throw new TypeError('critical failure must include criterionId')
    }
    if (!allCriteria.has(failure.criterionId)) {
      throw new Error(`Critical failure references unknown criterion ${failure.criterionId}`)
    }
    if (failure.checkId !== undefined) {
      if (!isNonEmptyString(failure.checkId) || !findCheck(failure.criterionId, failure.checkId)) {
        throw new Error(
          `Critical failure references unknown check ${failure.criterionId}/${failure.checkId}`,
        )
      }
    }
    zeroedCriteria.add(failure.criterionId)
  }

  let earned = 0
  let possibleTotal = 0
  let verifiedWeight = 0
  let unverifiedWeight = 0
  let naWeight = 0
  /** @type {CriterionScore[]} */
  const perCriterion = []

  for (const area of RUBRIC.areas) {
    for (const criterion of area.criteria) {
      let criterionEarned = 0
      let criterionVerified = 0
      let criterionUnverified = 0
      let criterionNa = 0
      for (const check of criterion.checks) {
        const points = possiblePointsFor(criterion, check)
        const observation = observationMap.get(`${criterion.id}\u0000${check.id}`)
        if (!observation) {
          criterionUnverified += points
          continue
        }
        if (observation.status === 'pass' || observation.status === 'fail') {
          criterionVerified += points
          criterionEarned += computeCheckPoints(observation)
        } else if (observation.status === 'unverified') {
          criterionUnverified += points
        } else {
          criterionNa += points
        }
      }
      const criticalZeroed = zeroedCriteria.has(criterion.id)
      if (criticalZeroed) {
        criterionEarned = 0
      }
      earned += criterionEarned
      possibleTotal += criterion.weight
      verifiedWeight += criterionVerified
      unverifiedWeight += criterionUnverified
      naWeight += criterionNa
      perCriterion.push({
        criterionId: criterion.id,
        earned: criterionEarned,
        possible: criterion.weight,
        verifiedWeight: criterionVerified,
        unverifiedWeight: criterionUnverified,
        naWeight: criterionNa,
        criticalZeroed,
      })
    }
  }

  return {
    earned,
    possible: possibleTotal,
    verifiedWeight,
    unverifiedWeight,
    naWeight,
    range: { min: earned, max: earned + unverifiedWeight },
    provisionalNormalized: verifiedWeight > 0 ? (earned / verifiedWeight) * 100 : null,
    fullyVerified: unverifiedWeight === 0 && naWeight === 0,
    criticalZeroedCriteria: [...zeroedCriteria].sort(),
    perCriterion,
  }
}

/**
 * Compare two tool scores using the proven raw earned ranges and fully-verified
 * verdict rules. `difference` is always the absolute raw earned-point
 * difference. `separation` is the gap between disjoint ranges, or 0 when the
 * ranges overlap.
 *
 * - If either provisional normalized score is null, the verdict is
 *   inconclusive with no leader.
 * - When both tools are fully verified, earned differences >= 5 are clear,
 *   >= 2 modest, and < 2 tie. Differences below 2 tie with no leader; for a
 *   difference >= 2, the higher-earned tool is the leader.
 * - Otherwise, overlapping ranges are inconclusive with no leader. Disjoint
 *   ranges are won by the higher-range tool: gap >= 5 clear, gap >= 2 modest,
 *   gap < 2 narrow.
 * @param {ToolScore} a
 * @param {ToolScore} b
 * @returns {{
 *   verdict: 'clear' | 'modest' | 'narrow' | 'tie' | 'inconclusive',
 *   leader: 'a' | 'b' | null,
 *   difference: number,
 *   separation: number,
 *   overlap: boolean,
 *   fullyVerified: boolean,
 *   rangeA: { min: number, max: number },
 *   rangeB: { min: number, max: number },
 *   normalizedA: number | null,
 *   normalizedB: number | null,
 *   reason: string,
 * }}
 */
export function compareToolScores(a, b) {
  const overlap = a.range.min <= b.range.max && b.range.min <= a.range.max
  const normalizedA = a.provisionalNormalized
  const normalizedB = b.provisionalNormalized
  const difference = Math.abs(a.earned - b.earned)
  const separation = overlap
    ? 0
    : a.range.min > b.range.max
      ? a.range.min - b.range.max
      : b.range.min - a.range.max
  const fullyVerified = a.fullyVerified && b.fullyVerified

  /** @type {'clear' | 'modest' | 'narrow' | 'tie' | 'inconclusive'} */
  let verdict
  /** @type {'a' | 'b' | null} */
  let leader = null
  let reason

  if (normalizedA === null || normalizedB === null) {
    verdict = 'inconclusive'
    reason = 'at least one tool has no verified weight'
  } else if (fullyVerified) {
    if (difference < 2) {
      verdict = 'tie'
      leader = null
    } else {
      leader = a.earned > b.earned ? 'a' : 'b'
      verdict = difference >= 5 ? 'clear' : 'modest'
    }
    reason = `fully verified difference ${difference.toFixed(2)} points`
  } else if (overlap) {
    verdict = 'inconclusive'
    leader = null
    reason = `score ranges overlap (${a.range.min.toFixed(2)}-${a.range.max.toFixed(2)} vs ${b.range.min.toFixed(2)}-${b.range.max.toFixed(2)})`
  } else {
    leader = a.range.min > b.range.max ? 'a' : 'b'
    verdict = separation >= 5 ? 'clear' : separation >= 2 ? 'modest' : 'narrow'
    reason = `disjoint ranges; ${leader} leads by separation ${separation.toFixed(2)} points`
  }

  return {
    verdict,
    leader,
    difference,
    separation,
    overlap,
    fullyVerified,
    rangeA: a.range,
    rangeB: b.range,
    normalizedA,
    normalizedB,
    reason,
  }
}

assertValidRubric(RUBRIC)
