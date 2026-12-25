# Security Audit — Step 3 Integrated Code

Date: 2026-12-22
Branch: `feature/step3-benchmark`
Scope: focused, read-only source review of Step 3 integrated surfaces (not a full six-phase audit)
Skill used: `security-audit` only

## Scope and method

This review examined the integrated Step 3 code and contracts, focusing on:

- Tauri IPC boundaries, path handling and bounded payloads.
- Secret storage, redaction and exposure across desktop HTTP, CLI, MCP, streams, snippets, errors, history, templates and cookies.
- MCP `--read-only`, inspection sanitization, GraphQL metadata and output bounds.
- Malformed/corrupt input handling and error propagation.
- Windows release checksum sidecar generation/verification added under `scripts/windows/`.

Method: source-first review with file/line evidence, cross-checked against `docs/architecture.md`,
`docs/ipc-contract.md`, `docs/cli-contract.md`, `docs/mcp-contract.md`,
`docs/workspace-contract.md`, `docs/windows-packaging-contract.md` and the relevant test suites.
No product code was modified during the original read-only audit, no real secrets were used
(fake values only), and no NSIS/MSI installers were executed in the original audit window.
Phase 3 remediation applies the product-code fixes for SA-01 through SA-05 below; each fix
has fresh Rust, CLI, TypeScript and Playwright verification evidence in the final Phase 3
verification table.

## Phase 3 remediation summary (2026-12-22)

All five open product findings were fixed in Phase 3:

- **SA-01/SA-02:** `src-tauri/src/cookies.rs` now stores `host_only` on every cookie, matches
  host-only cookies by exact host, and rejects public-suffix `Domain` attributes (known
  multi-label public/private suffixes, single-label TLDs, and common
  `<category>.<two-letter ccTLD>` patterns) without network access.
- **SA-03/SA-04:** `src-tauri/src/http/executor.rs` redacts desktop response metadata, header
  names/values, URLs, status text, content type and cached body bytes before IPC/cache use,
  and strips `Set-Cookie`/`Set-Cookie2` headers. Shared helpers live in
  `src-tauri/src/headless/redact.rs`. The UI still stops displaying or copying cookie
  headers and redacted values are covered by component tests.
- **SA-05:** `src-tauri/src/stream/{mod,ws,sse}.rs` apply the shared redactor to opened stream
  URLs, headers/status/content type, stream message text payloads (SSE `data`/event names/IDs
  and WebSocket text in both directions, with outgoing display copies redacted without
  changing the wire bytes), handshake/transport/frame errors, close reasons and retry/finish
  messages, and filter `Set-Cookie`/`Set-Cookie2` from `StreamOpened`. Binary previews stay
  base64-encoded.

The security register and findings below are updated to their final status; fresh Phase 3
command results are recorded at the end of this document and in `.opencode/verification-matrix.md`.

## Follow-up remediation (2026-12-24)

A focused follow-up review of the headless reports and code-snippet surface confirmed
three Major findings, all fixed in product code with regression coverage:

- **SA-07 (headless `Set-Cookie` exposure):** `ferro run` and MCP `request_run` copied
  response headers straight into `ResponseReport`, so raw `Set-Cookie`/`Set-Cookie2`
  values crossed the CLI/MCP boundary. `src-tauri/src/headless/runner.rs` now uses the
  shared `redact_response_headers` helper, removes both cookie headers, redacts remaining
  header names/values and computes `size.headersBytes` from the reported headers.
- **SA-08 (binary preview redaction bypass):** headless binary previews were base64 of
  raw bytes even when known secrets were present. `src-tauri/src/headless/runner.rs` now
  scans the raw response bytes with `Redactor::redact_bytes`, then builds the bounded
  base64 preview from the redacted bytes (`src-tauri/src/http/body.rs::binary_preview`).
  `totalBytes` remains the full wire body size and `redacted` reflects actual changes.
- **SA-09 (code snippet literal credentials):** `codegen::generate` only redacted
  resolved environment secrets and auth-tab credentials, so literal enabled
  `Authorization` headers, sensitive query/URL values and credential-like body fields
  leaked with `redactSecrets: true`. `src-tauri/src/codegen/mod.rs` now redacts
  credential-like headers, query/URL userinfo and query/fragment params, auth-tab
  credentials, JSON/GraphQL variables and literal query arguments, form/multipart fields,
  plain-text `key=value`/`key: value` fields and sensitive XML element text. The result's
  `redacted` flag is now true only when a secret template value or literal credential was
  actually replaced; `src-tauri/src/commands/codegen.rs` returns that actual status.
  Non-sensitive example data and unresolved `{{name}}` tokens stay intact, and
  `redactSecrets: false` still emits the raw request.

The same follow-up also recomputes desktop `HttpResponseMeta.size.headersBytes` after
`Set-Cookie` filtering/redaction in `src-tauri/src/http/executor.rs` so the size matches
the reported headers.

## Findings register

Status values:

- **Fixed in Phase 3** — product code was corrected and fresh negative/regression tests pass.
- **Fixed in follow-up** — follow-up product-code correction with fresh regression tests.
- **Fixed** — confirmed implemented control with no defect found (SA-06).
- **Accepted / documented limitation** — explicitly accepted or documented residual risk.

| ID    | Severity | Surface                    | Status             | Summary                                                                                                                                                                                                                                                                                                                                                         |
| ----- | -------- | -------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA-01 | High     | Cookie jar                 | Fixed in Phase 3   | `Domain` attributes that are public suffixes (for example `Domain=com`) were accepted and stored, allowing cookies to match unrelated hosts under that suffix. Phase 3 rejects public-suffix domain attributes.                                                                                                                                                 |
| SA-02 | Medium   | Cookie jar                 | Fixed in Phase 3   | Host-only cookies were stored without a host-only flag and matched with suffix matching, so a cookie set by `api.example.com` without `Domain` was also sent to `sub.api.example.com`. Phase 3 stores and enforces `host_only`.                                                                                                                                 |
| SA-03 | High     | HTTP/stream IPC + UI       | Fixed in Phase 3   | Raw `Set-Cookie` headers crossed desktop IPC into response and stream state and could be displayed/copied by the UI. Phase 3 filters `Set-Cookie`/`Set-Cookie2` from IPC header views while the cookie jar captures raw values internally.                                                                                                                      |
| SA-04 | High     | Desktop response display   | Fixed in Phase 3   | Desktop `http_send` resolved templates with actual secrets and returned raw headers, body preview, final URL and metadata. Phase 3 redacts known secrets and literal request credentials before IPC/cache use; tests cover display and clipboard copy.                                                                                                          |
| SA-05 | High     | Stream connect/error paths | Fixed in Phase 3   | Stream connections resolved secrets with actual values and exposed resolved/final URLs (including API-key query credentials) and raw transport error details across IPC/UI/toasts. Phase 3 redacts stream opened metadata, errors, close reasons and retry/finish messages.                                                                                     |
| SA-06 | Low      | Release checksum sidecars  | Fixed              | No security defect found in the new sidecar implementation: bounded sidecar reads, strict single-line/filename parsing, streaming SHA-256 comparison, atomic write+rename, and no writes during verification. This entry records the implemented control rather than a vulnerability.                                                                           |
| SA-07 | Major    | Headless CLI/MCP reports   | Fixed in follow-up | `ferro run` and MCP `request_run` emitted raw `Set-Cookie`/`Set-Cookie2` response headers. The runner now drops these headers, redacts remaining headers and recomputes `headersBytes` from reported headers.                                                                                                                                                   |
| SA-08 | Major    | Headless binary previews   | Fixed in follow-up | Known secrets inside binary response bodies were invisible to the text redaction path and their raw bytes were base64-encoded into the preview. The runner now redacts raw bytes first and builds the bounded base64 preview from the redacted bytes.                                                                                                           |
| SA-09 | Major    | Code snippet generation    | Fixed in follow-up | Snippets with `redactSecrets: true` leaked literal credentials in enabled `Authorization`/sensitive headers, URL/query values and credential-like bodies. Literal credential redaction and actual-status `redacted` reporting now cover headers, query/userinfo, auth, JSON/GraphQL/form/multipart/text/XML fields while preserving non-sensitive example data. |

No product findings remain open from this audit or the 2026-12-24 follow-up. Residual
limitations that are not defects are listed under "Accepted risks and documented
limitations".

## Confirmed findings and Phase 3 fixes

The evidence blocks below describe the original pre-fix audit. Each finding now includes the
Phase 3 resolution and regression tests.

### SA-01 — Cookie jar accepts public-suffix `Domain` attributes (High)

Evidence:

- `src-tauri/src/cookies.rs:298-305`: the `domain` attribute is only validated through
  `valid_domain_attribute(&candidate, &host)` and then stored.
- `src-tauri/src/cookies.rs:379-393`: `valid_domain_attribute` checks length/characters and then
  only returns `domain_matches(host, candidate)`; there is no public-suffix rejection or PSL check.
- `src-tauri/src/cookies.rs:414-421`: `domain_matches` accepts any suffix boundary match.
- Existing tests cover malformed domains (`src-tauri/src/cookies.rs:572-590`) and ordinary
  domain/path/secure matching (`src-tauri/src/cookies.rs:647-684`) but do not cover public suffixes.

Fake-secret scenario:

1. A response from `https://api.example.com` sends
   `Set-Cookie: sid=FAKE_SESSION; Domain=com; Path=/`.
2. `valid_domain_attribute("com", "api.example.com")` succeeds via suffix matching, and the jar
   stores domain `com`.
3. A later request to `https://unrelated-site.com` matches domain `com` and receives
   `Cookie: sid=FAKE_SESSION`, leaking the fake session value to an unrelated host.

Phase 3 recommendation: reject public-suffix `Domain` attributes (maintain or depend on a
maintained Public Suffix List implementation), reject single-label suffixes where appropriate,
and add tests for `Domain=com`, `Domain=co.uk`, IP hosts and unrelated subdomains.

**Phase 3 resolution (fixed):** `src-tauri/src/cookies.rs` validates `Domain` attributes with
`is_public_suffix` / `is_known_public_suffix`: single-label candidates are rejected unless they
equal the request host, known multi-label public/private suffixes (for example `github.io`,
`co.uk` via the two-label category pattern) are rejected, and IP hosts compare by their exact
canonical host. Tests cover `Domain=com`, `Domain=co.uk`, shared-hosting suffixes, IP hosts
and unrelated hosts (`cargo test --lib cookies::`, 20 passed).

### SA-02 — Host-only cookies over-scoped to subdomains (Medium)

Evidence:

- `src-tauri/src/cookies.rs:51-61`: `StoredCookie` has no host-only boolean/field.
- `src-tauri/src/cookies.rs:263-268`: when no `Domain` attribute is present, the jar defaults the
  cookie domain to the request host.
- `src-tauri/src/cookies.rs:158-176`: request matching calls `domain_matches(&host, &cookie.domain)`
  without distinguishing host-only cookies from domain cookies.
- `src-tauri/src/cookies.rs:414-421`: `domain_matches` also matches subdomains.
- `src-tauri/src/cookies.rs:647-684`: tests do not assert that a host-only cookie is excluded from
  subdomains.

Fake-secret scenario:

1. A response from `https://api.example.com` sends `Set-Cookie: sid=FAKE_HOST_ONLY; Path=/`
   (no `Domain` attribute).
2. The cookie is stored with domain `api.example.com` and no host-only marker.
3. A later request to `https://sub.api.example.com` matches via suffix matching and receives
   `Cookie: sid=FAKE_HOST_ONLY`, even though the cookie should be host-only.

Phase 3 recommendation: store a `host_only` flag derived from whether `Domain` was present; for
host-only cookies require exact host equality during matching; add regression tests for exact host
versus subdomain and for deletion/identity behavior.

**Phase 3 resolution (fixed):** `StoredCookie` and `ParsedCookie` in `src-tauri/src/cookies.rs`
carry `host_only`; `cookie_header_at` requires exact host equality when `host_only` is true and
suffix matching only for explicit domain cookies. Tests assert exact-host delivery and
subdomain exclusion alongside existing deletion/identity and expiry coverage (`cargo test --lib
cookies::`, 20 passed).

### SA-03 — Raw `Set-Cookie` crosses desktop IPC/UI/stream state (High)

Evidence:

- `src-tauri/src/http/execution.rs:168-180`: response header collection preserves all headers,
  including `set-cookie`, in the normal response header list.
- `src-tauri/src/http/executor.rs:102-119`: desktop `http_send` returns `outcome.headers` raw in
  `HttpResponseMeta`.
- Tests assert raw header values cross this path, including cookie headers:
  `src-tauri/src/http/executor.rs:281-287` and `src-tauri/src/http/execution.rs:536-543`
  (existing assertions show `set-cookie` in returned headers).
- Stream handshakes also copy all response headers raw into `StreamOpened`:
  `src-tauri/src/stream/ws.rs:88-97` and `src-tauri/src/stream/ws.rs:121-129`;
  `src-tauri/src/stream/sse.rs:372-397`.
- Frontend stream state stores `opened` metadata including headers:
  `src/stores/streamStore.ts:140-158`.
- Response UI renders headers and copies them:
  `src/components/response/HeadersTable.tsx:40-46`,
  `src/components/response/ResponsePanel.tsx:49-51,176-177`.
- `src/App.test.tsx:104-105` asserts `set-cookie` in the rendered response headers.
- Contract contradiction: `docs/ipc-contract.md:52` states cookie values never cross IPC and
  `docs/ipc-contract.md:62-69` states cookie values are never logged, persisted or returned.

Fake-secret scenario: A loopback server returns
`Set-Cookie: session=FAKE_COOKIE_VALUE; Path=/; HttpOnly`. The raw value appears in
`HttpResponseMeta.headers`, in stream opened headers, in the response headers UI and in clipboard
output from the copy action, contradicting the cookie confidentiality statement in the IPC contract.

Phase 3 recommendation: either filter/redact `Set-Cookie` from IPC response/stream metadata at the
Rust boundary, or update the contract and UI redaction consistently (preferred: do not send raw
cookie values across IPC). Add negative tests asserting the fake value is absent from IPC
payloads, rendered DOM and copy output.

**Phase 3 resolution (fixed):** `src-tauri/src/headless/redact.rs` defines
`is_sensitive_response_header` and `redact_response_headers`; desktop response headers pass
through it before `HttpResponseMeta` is returned or cached (`src-tauri/src/http/executor.rs`)
and `StreamOpened` headers are filtered/redacted (`src-tauri/src/stream/mod.rs`, `ws.rs`,
`sse.rs`). The cookie jar still captures raw values internally from the final response only.
Tests assert `set-cookie` is absent from IPC JSON, stream opened metadata, rendered UI and
clipboard copy (`src-tauri/src/http/executor.rs`, `src/App.test.tsx`,
`src/components/response/ResponsePanel.test.tsx`).

### SA-04 — Desktop response display lacks secret redaction (High)

Evidence:

- `src-tauri/src/http/executor.rs:70-71`: desktop requests resolve templates with
  `SecretHandling::Actual`, so actual secret values are sent and can be echoed by servers.
- `src-tauri/src/http/executor.rs:102-119`: `http_send` returns raw headers, `url`, `final_url`,
  `content_type`, body preview and timing/size metadata with no redaction pass.
- UI display/copy paths:
  - `src/components/response/ResponsePanel.tsx:44-57` copies raw headers/body preview;
  - `src/components/response/ResponsePanel.tsx:153-177,219-224` displays response metadata/final URL/errors;
  - `src/components/response/HeadersTable.tsx:40-46` renders raw header names/values;
  - `src/components/response/ResponseBody.tsx:76-90` renders raw body preview;
  - `src/components/response/StatusRow.tsx:59-63` renders status/metadata.
- Positive contrast: headless/CLI reports apply redaction (`src-tauri/src/headless/runner.rs:195-252`,
  `src-tauri/src/headless/redact.rs:16-81`; contract `docs/cli-contract.md:465-483`), and the
  benchmark rubric requires displayed output redaction:
  `docs/benchmark-rubric.md:272` (`P1.http-secret-redaction`) and
  `docs/benchmark-rubric.md:302` (`P3.secret-redaction-output`).
- Note: HTTP transport errors in execution map through `error.without_url()`
  (`src-tauri/src/http/execution.rs:194-220`), so this finding does not claim reqwest HTTP error
  URLs leak; the confirmed issue is raw response headers/body/final URL/metadata displayed and
  copied in the desktop UI.

Fake-secret scenario: A request using environment secret `apiKey=FAKE_SECRET` (or a literal
bearer token) receives `X-Echo: FAKE_SECRET` and body `token=FAKE_SECRET`. The desktop response
panel displays and copies both values, failing the rubric's redaction requirements even though CLI
headless reports redact them.

Phase 3 recommendation: introduce a shared redaction layer for desktop response payloads (or
redact at the IPC boundary before returning to UI, and again before clipboard copy) using known
environment secrets and literal request credentials; preserve enough metadata for debugging
without returning secret values. Add component/integration tests with fake secrets.

**Phase 3 resolution (fixed):** `redactor_for(&environment.values, &resolved.request)` builds a
one-pass longest-first `Redactor` covering environment secret values and literal request
credentials (auth, explicit `Authorization` headers, URL userinfo). `src-tauri/src/http/executor.rs`
redacts `url`, `finalUrl`, status text, content type, headers and cached/body preview bytes for
UTF-8 and binary bodies, redacts error `message`/`detail`/`path`, and caches only redacted bytes
so chunk/save reads stay redacted. Tests assert fake secrets are absent from serialized
`HttpResponseMeta`, headers, preview, chunks, saved bytes and UI/copy output
(`redacts_secrets_and_filters_set_cookie_from_ipc_and_cache`,
`redacts_legacy_text_and_binary_bodies_before_caching`, `ResponsePanel.test.tsx`).

### SA-05 — Stream resolved URLs and raw error details leak secrets (High)

Evidence:

- Stream connections resolve templates with actual secret values:
  `src-tauri/src/stream/ws.rs:61` and `src-tauri/src/stream/sse.rs:42`.
- WebSocket query API-key auth is appended to the URL:
  `src-tauri/src/stream/ws.rs:328-365`.
- The resolved/final URL and raw response headers are returned in `StreamOpened`:
  `src-tauri/src/stream/ws.rs:121-130` and `src-tauri/src/stream/sse.rs:372-397`.
- Frontend stores and displays that URL:
  `src/stores/streamStore.ts:146-158`;
  `src/components/response/StreamPanel.tsx:184-189`.
- Raw error details are surfaced:
  - WebSocket handshake failure uses `error.to_string()` as IPC error detail:
    `src-tauri/src/stream/ws.rs:79-85`;
  - WebSocket receive errors are stored as raw close reasons:
    `src-tauri/src/stream/ws.rs:257-260`;
  - SSE initial connect failure uses `error.to_string()` as IPC error detail:
    `src-tauri/src/stream/sse.rs:340-346`;
  - SSE chunk error stores raw `error.to_string()`:
    `src-tauri/src/stream/sse.rs:217-219`.
  - Reqwest `Error` display includes the request URL (`for url (...)`), confirmed in the local
    dependency source at
    `reqwest-0.13.5/src/error.rs:257-302` (cargo registry checkout, not repository code); a URL
    containing an API-key query parameter would therefore be included in error text.
- Frontend shows `IpcError.detail` in a toast (`src/stores/streamController.ts:23-36,70-75`) and
  renders `connection.error` (`src/components/response/StreamPanel.tsx:206-213`).

Fake-secret scenario: A WebSocket request with API-key query auth (`apiKey=FAKE_WS_SECRET`) opens
to `wss://example.test/socket?apiKey=FAKE_WS_SECRET`. `StreamOpened.url` returns that full URL,
which is stored and displayed by `StreamPanel`. If the handshake or SSE connection fails, reqwest
error text containing the URL is returned in `detail` and shown in a toast, exposing
`FAKE_WS_SECRET`/`FAKE_SSE_SECRET`.

Phase 3 recommendation: redact resolved URLs and error details before crossing IPC or rendering;
avoid returning raw auth query parameters; use structured/url-free transport error messages similar
to `without_url()` in HTTP execution; add stream error/UI redaction tests.

**Phase 3 resolution (fixed):** `src-tauri/src/stream/mod.rs` adds redacted opened metadata and
shared helpers; `ws.rs` and `sse.rs` build a redactor from the send environment/request, redact
connection/handshake/transport/parser/close errors and reasons, redact `StreamOpened` URL, status,
content type and headers, filter `Set-Cookie`/`Set-Cookie2`, and use `without_url()` for reqwest
errors. Tests cover WebSocket handshake errors, SSE connect/content-type errors, stream opened
redaction and secret absence (`cargo test --lib stream::`, 18 passed).

## Positive controls verified (no confirmed defect found)

- **Cookie jar basics:** values are masked in the IPC view (`src-tauri/src/cookies.rs:72-83`),
  names/values/domains/paths are bounded (`src-tauri/src/cookies.rs:15-25`), malformed `Set-Cookie`
  headers are ignored (`src-tauri/src/cookies.rs:128-131`), the jar is capped at 256 with oldest
  eviction (`src-tauri/src/cookies.rs:139-141,242-250`), and cookie tests cover expiration,
  deletion, masking, caps, malformed values and eviction (`src-tauri/src/cookies.rs:532-781`).
  The public-suffix and host-only defects SA-01/SA-02 are fixed in Phase 3 as described above
  (`cargo test --lib cookies::`, 20 passed).
- **MCP `--read-only` and sanitization:** read-only mode hides/rejects mutating tools
  (`src-tauri/src/mcp/server.rs:136-197`, `src-tauri/src/mcp/tools.rs:81-114,158-198`), inspection
  views are sanitized and omit raw request/secret/payload content (`src-tauri/src/mcp/inspect.rs:19-43,107-130,195-291,363-375`;
  GraphQL request metadata is exposed without query content in
  `src-tauri/src/mcp/inspect.rs:813-872`), and tests cover read-only rejection/sanitization
  (`src-tauri/tests/stage4_mcp.rs:558-756,780-870`). MCP input/results are bounded
  (`src-tauri/src/mcp/protocol.rs:7-8,228-287`, `src-tauri/src/mcp/mod.rs:35-69`,
  `src-tauri/src/mcp/execute.rs:15-64,78-138`).
- **CLI import/export safety:** preview is read-only and writes happen only with `--apply`
  (`src-tauri/src/cli/mod.rs:331-424`); export validates destination path, symlinks/outside
  workspace and never exports secrets (`src-tauri/src/import/ferro.rs:52-127,178-196,235-310,343-497`);
  importer applies through workspace guard/canonical atomic writes with bounded input/collision
  handling (`src-tauri/src/import/apply.rs:31-210`); tests cover read-only preview, malformed
  sources/traversal, deterministic round-trip, no secret export and sentinel preservation
  (`src-tauri/tests/stage6_cli_import.rs:166-439,648-719,823-934`).
- **CLI/headless redaction:** reports redact environment secrets and literal request credentials
  (`src-tauri/src/headless/runner.rs:195-252`, `src-tauri/src/headless/redact.rs:16-81`), with
  contract limits at `docs/cli-contract.md:465-483` and tests in `src-tauri/tests/stage4_cli.rs`
  (including `cli_redacts_environment_secrets_and_literal_credentials` and
  `cli_url_userinfo_credentials_are_redacted`, `src-tauri/tests/stage4_cli.rs:747-836,1027-1094`).
- **History and template completion:** history URL normalization/redaction
  (`src/lib/history.ts:20-97,128-205`; tests `src/lib/history.test.ts`,
  `src/stores/historyStore.test.ts:44-68`, `src/hooks/useSendRequest.test.tsx:157-160,223`) and
  masked template variable previews (`src/lib/templateVariables.ts:57-89`; tests
  `src/components/request/TemplateVariableInput.test.tsx:140-168`,
  `src/components/request/CodeEditor.test.tsx:116-138`) were reviewed with no confirmed new leak.
- **Path/IPC and bounds contracts:** IPC conventions require relative `/` workspace paths and
  allow absolute paths only for user-chosen save dialog destinations (`docs/architecture.md:82-95`);
  `WorkspaceGuard` and canonical writes are documented at `docs/architecture.md:91-95`, with
  canonical atomic write helpers in `src-tauri/src/storage/atomic.rs:22-53` and import apply guard
  coverage in `src-tauri/src/import/apply.rs:31-210`. MCP/CLI documented input caps remain in
  force (`docs/cli-contract.md:455-463`; MCP protocol/execute bounds above).
- **Release checksum sidecars (new in this task):** sidecar format is one line
  `<64 lowercase hex>  <basename>\n` (two spaces, LF, UTF-8 no BOM)
  (`scripts/windows/lib/checksums.mjs:72-78`); parsing rejects empty, multi-line, malformed and
  filename-mismatched sidecars (`scripts/windows/lib/checksums.mjs:87-111`); reads are bounded to
  4096 bytes and hashes are streamed (`scripts/windows/lib/checksums.mjs:13,50-62,179-197`);
  writes use temp file + rename and fail safely (`scripts/windows/lib/checksums.mjs:121-138`);
  verification never writes (`scripts/windows/lib/checksums.mjs:140-199`);
  `verify-package.mjs` verifies sidecars without duplicating missing-artifact errors
  (`scripts/windows/verify-package.mjs:82` and related integration), with 15 unit tests in
  `scripts/windows/lib/checksums.test.mjs`.
- **Malformed/corrupt input and error propagation:** reviewed cookie parsing (malformed
  `Set-Cookie` returns `None` rather than panicking), MCP invalid input/protocol bounds, CLI
  malformed source rejection without writes, and checksum malformed/missing artifact handling.
  No new crash/panic/silent-swallow defect was confirmed in the reviewed paths. The SA-01 through
  SA-05 policy/redaction/scoping defects were fixed in Phase 3; fresh full-suite results are below.

## Accepted risks and documented limitations

- **Unsigned installers and local-only release sidecars:** Windows installers and generated
  `.sha256` sidecars remain unsigned, local build output under ignored
  `src-tauri/target/release/**`; they are not committed or published. SHA-256 sidecars provide
  integrity checking of local artifacts, not publisher authenticity. There is no external release
  publishing, signing or authenticated checksum service in this scope
  (`docs/windows-packaging-contract.md`).
- **No OS-level egress capture:** this audit did not run a packet capture, proxy interception or
  OS-level egress monitor. Network behavior was reviewed from source and covered only by existing
  loopback/local test harnesses; real external endpoints were not contacted.
- **Snippet redaction is heuristic:** literal credential detection in snippets is key-name
  based and bounded to structures the generator emits. Credentials under non-sensitive names,
  binary files, malformed JSON/GraphQL payloads or unusual XML/text layouts are not detected
  automatically; environment secret values and auth-tab credentials remain the reliable path.
  See `docs/environment-contract.md`.
- **Headless redaction is known-value based:** `ferro run` and MCP `request_run` replace
  known environment/request secret values and omit cookie headers, but arbitrary literal
  response values that match no known secret are not rewritten; binary previews are scanned
  only for those known values. Treat reports as sensitive output.
- **Cookie jar is in-memory/non-browser:** the jar is bounded in memory and is not persisted across
  restarts (`src-tauri/src/cookies.rs:1-6,109-118`). It does not implement browser-grade cookie
  semantics such as `SameSite` enforcement or a full RFC 6265 agent model. Public-suffix and
  host-only defects SA-01/SA-02 are fixed; the offline public-suffix rejection uses an embedded
  multi-label list plus the common `<category>.<two-letter ccTLD>` pattern instead of a live PSL
  download (crates.io was unreachable during Phase 3). It intentionally over-rejects unusual
  scopes; refresh the embedded list if new shared-hosting suffixes are needed.
- **Desktop cookie/header visibility fixed:** the IPC/UI contract assumes cookie confidentiality
  (`docs/ipc-contract.md`); Phase 3 enforces it by filtering `Set-Cookie`/`Set-Cookie2` from
  `HttpResponseMeta` and `StreamOpened` headers and redacting desktop response/stream metadata.
  Raw cookies remain inside the Rust jar and cookie header construction only.
- **User-chosen save destination trust boundary:** `http_response_save` accepts the absolute
  destination path chosen in the desktop save dialog (`src-tauri/src/http/executor.rs:161-185`,
  `src/hooks/useSaveResponse.ts:27-34`; documented at `docs/architecture.md:86`). The command relies
  on the trusted webview/CSP boundary and does not apply workspace-relative path restrictions to
  this user-selected destination; treated as a documented trust boundary in this audit.
- **Scope limits of this audit:** focused source review only (not a full six-phase penetration
  test, dependency CVE audit, binary reverse engineering or runtime fuzzing). Findings and
  positive controls are limited to the reviewed surfaces and tests listed above.

## Test gaps closed in Phase 3

1. **Closed:** `src-tauri/src/cookies.rs` tests cover public-suffix rejection (`Domain=com`,
   `Domain=co.uk`, shared-hosting suffixes), host-only exact-host matching, subdomain exclusion
   and IP hosts (`cargo test --lib cookies::`, 20 passed).
2. **Closed:** Rust/IPC/UI tests assert `set-cookie` values are absent from `HttpResponseMeta`,
   `StreamOpened`, rendered response headers and clipboard copy (`src-tauri/src/http/executor.rs`,
   `src-tauri/src/stream/mod.rs`, `src/App.test.tsx`, `ResponsePanel.test.tsx`).
3. **Closed:** desktop tests assert redaction of fake secrets in response headers, body preview,
   URL/final URL and copied output (`http::executor::tests`, `ResponsePanel.test.tsx`).
4. **Closed:** stream tests assert resolved API-key query URLs, headers and reqwest/transport error
   text are redacted in opened metadata, errors, close reasons and retry/finish messages
   (`stream::sse::tests`, `stream::ws::tests`, `stream::tests`; 18 passed).
5. **Closed (follow-up):** headless reports omit `Set-Cookie`/`Set-Cookie2` and redact
   binary previews before base64 encoding, with unit/CLI/MCP regressions
   (`strips_cookie_headers_and_redacts_binary_previews`,
   `cli_strips_set_cookie_headers_and_redacts_binary_previews`,
   `mcp_request_run_strips_cookies_and_redacts_binary_previews`).
6. **Closed (follow-up):** snippet generation redacts credential-like literal headers,
   query/userinfo, auth-tab values and JSON/GraphQL/form/multipart/text/XML fields, reports
   actual `redacted` status and preserves non-sensitive data/`redactSecrets: false` parity
   (`snippets_redact_literal_*` tests in `src-tauri/tests/phase3_core.rs`).
7. **Still manual/external:** installer signing/Authenticode verification, install/upgrade/uninstall
   lifecycle and external publishing of checksum sidecars are not automated on this host.

## Manual / external-only checks (not run in the initial 2026-12-22 Phase 3 window)

Status in the initial 2026-12-22 window; the 2026-12-24 follow-up below reran the NSIS
lifecycle and the independent benchmark.

- NSIS and MSI installer lifecycle smoke (`pnpm smoke:installer --installer nsis` and elevated MSI
  smoke); not rerun in the final Phase 3 window. Existing `.sha256` sidecars were generated and
  verified locally only.
- Authenticode signing/verification, Windows SmartScreen/Defender behavior, and upload/publishing
  of installers and sidecars to an external release location; not performed, artifacts remain
  unsigned/local.
- Real external endpoint and egress testing against public hosts; loopback tests cover cookie
  scoping, response/stream redaction and error URL removal.
- External benchmark/Yaak corpus runs and frozen rubric evidence; omitted by scope and left
  untouched. The independent benchmark must be rerun to rescore the fixed gaps.

## Phase 3 verification performed (2026-12-22, historical)

Fresh commands run after the initial Phase 3 fixes (full logs are in the session transcript and QA report):

| Command / suite                                                                    | Exit | Result                                                                                                                        |
| ---------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------- |
| `cargo test --manifest-path src-tauri/Cargo.toml`                                  | 0    | 429 passed, 0 failed, 1 ignored across 15 test binaries (real-world corpus ignored).                                          |
| `cargo test --lib cookies::` / `stream::` / `http::executor` / `import::openapi::` | 0    | Focused regressions passed (cookies 20; stream 18; http::executor 20; import::openapi 2).                                     |
| `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`                   | 0    | Format and lint clean.                                                                                                        |
| `cargo build --bin ferro`; `ferro --help`                                          | 0    | CLI binary builds and prints documented commands.                                                                             |
| `pnpm test:run`                                                                    | 0    | 57 test files, 521 tests passed.                                                                                              |
| `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build`                   | 0    | TypeScript, lint, Prettier and production build clean.                                                                        |
| `pnpm qa:all`                                                                      | 0    | 27/27 checks passed (gates, CLI negatives/round-trips/MCP/redaction, Playwright UI at 1400x900 and 900x600), 0 skipped/flaky. |
| `pnpm verify:package`; `node scripts/windows/release-checksums.mjs --verify`       | 0    | Package version 0.1.0 and all four artifact sidecars verified.                                                                |
| `pnpm exec vitest run scripts/windows/lib/checksums.test.mjs`                      | 0    | 15 tests passed, including tampered digest and missing sidecar failures.                                                      |

Earlier in the session, CLI negative checks with safe temp restoration also passed: a tampered
NSIS sidecar made `release-checksums.mjs --verify` exit 1; a missing sidecar exited 1; restoring
the sidecar exited 0. Installer lifecycle smoke and the external benchmark were not run in the
initial 2026-12-22 window.

## Follow-up remediation verification (2026-12-24)

Fresh commands run after the SA-07/SA-08/SA-09 fixes, installer rebuild, plugin persistence
and post-fix benchmark refresh:

| Command / suite                                                                                                             | Exit | Result                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check`                                                                    | 0    | Rust format clean.                                                                                                                                                                                                   |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`                                            | 0    | Rust lint clean.                                                                                                                                                                                                     |
| `cargo test --manifest-path src-tauri/Cargo.toml`                                                                           | 0    | 440 passed, 0 failed, 1 ignored across 15 binaries (real-world corpus ignored); includes SA-07/08/09 unit, CLI and MCP regressions.                                                                                  |
| `pnpm test:run`                                                                                                             | 0    | 58 test files, 532 tests passed.                                                                                                                                                                                     |
| `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm build`                                                            | 0    | TypeScript, lint, Prettier and production build clean.                                                                                                                                                               |
| `node scripts/qa/run.mjs --out-dir "$env:TEMP\ferroapi-qa\evidence\post-fix"`                                               | 0    | 28/28 checks passed (0 failed/skipped/flaky): frontend/Rust/release gates, CLI/MCP checks, 10 Playwright UI scenarios; 21 fresh screenshots. CLI and MCP paths assert cookie filtering and binary preview redaction. |
| `pnpm verify:package`; `node scripts/windows/release-checksums.mjs --verify`                                                | 0    | Four rebuilt artifacts and both installer `.sha256` sidecars verified; version 0.1.0 parity.                                                                                                                         |
| `pnpm smoke:installer --installer nsis`                                                                                     | 0    | NSIS per-user lifecycle smoke passed on non-elevated host; pre-existing AppData preserved.                                                                                                                           |
| `pnpm smoke:installer --installer msi`                                                                                      | 3    | BLOCKED by non-elevated shell (`IsElevated: False`); run elevated to complete MSI lifecycle.                                                                                                                         |
| `pnpm plugin:validate`; `pnpm plugin:smoke`                                                                                 | 0    | Plugin package valid; smoke exposes only `workspace_tree`, `request_get`, `environments_list`, rejects `request_run` with `-32602`.                                                                                  |
| `opencode mcp list`; persisted OpenCode E2E script                                                                          | 0    | `ferroapi connected`; E2E `ok: true`, protocol `2025-11-25`, only read-only tools, fake secret/baseUrl absent, workspace unchanged (5 files).                                                                        |
| `node scripts/benchmark/run-ferro.mjs --out ..\FerroAPI-Yaak-Bench\evidence\rerun-20261224-postfix\ferroapi-evidence.json`  | 0    | 129 pass / 0 fail / 3 unverified / 0 critical failures; run `ferroapi-my1xfc47-60ab15b3`, release `ferro.exe` SHA-256 `2f3d43e4...`; NSIS smoke and local sidecar verification pass.                                 |
| `node scripts/benchmark/run-report.mjs ... --out ..\FerroAPI-Yaak-Bench\evidence\report-20261224-postfix\score-report.json` | 0    | FerroAPI **96.00** vs Yaak **76.26**, verdict clear; FerroAPI 143 pass / 0 fail / 3 unverified, Yaak 128 pass / 14 fail / 4 unverified; 3 critical failures all on Yaak.                                             |

Still external/manual: elevated MSI lifecycle smoke, Authenticode signing and
SmartScreen/Defender verification, publishing installers/sidecars and verifying official
download digests, and the strict 30-repo benchmark (manifest, 18 pinned repos and
`rubric-v2-30` are absent; not part of the direct 12-repo FerroAPI vs Yaak comparison).
