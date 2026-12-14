# Phase 1 QA Report (P1-4)

Independent black-box QA of the seam between `docs/ipc-contract.md`, the Rust HTTP core
and the React request/response UI. No production code, configuration, dependency or
existing test was changed.

## Artifacts

- `src-tauri/tests/phase1_qa.rs` — 6 integration tests against the public
  `ferro_api_lib` API and `wiremock`.
- `src/App.qa.test.tsx` — 6 UI tests for outgoing payloads and response states not
  covered by `src/App.test.tsx`.
- `docs/qa-phase1.md` — this report.

## Contract checklist

### Request payloads (Rust deserialization)

- [x] Full UI-shaped `SendRequestInput`: camelCase `requestId` / `environmentOverride`,
      `method: "POST"`, raw URL, params, duplicate headers, `enabled` flags,
      `auth: { "type": "bearer" }`, `body: { "type": "formUrlEncoded", "fields": [...] }`,
      `settings: { "timeoutMs": 5000, "followRedirects": false }`.
- [x] Unknown request-file fields are preserved in `RequestFile::extra`.
- [x] Omitted `version`, `settings`, `description` and `environmentOverride` use contract
      defaults (version 1, empty settings, no optional values).
- [x] Tagged-union names match on the wire: `apiKey` with `in: "query"`, `multipart` with
      `kind: "text" | "file"` and optional `filePath`.
- [x] Re-serialization keeps camelCase and omits empty `settings` / `description`.

### Executor flow

- [x] POST reaches `wiremock` with the enabled query param (`q=c%20d` exactly once),
      duplicate headers in order, bearer `Authorization`, form body, and no disabled
      params / headers / fields.
- [x] `HttpResponseMeta` and `BodyChunk` / `SavedResponse` serialize to the contract's
      camelCase wire shape.
- [x] Multibyte UTF-8 body read in two byte-offset chunks reassembles to the original
      text; `offset`, `eof` and the preview truncation boundary are correct.
- [x] Cached body saves to a unique temp path, reads back byte-for-byte, and is deleted.
- [x] `release` makes `http_response_chunk` and `http_response_save` return
      `NOT_FOUND` with the documented message and no `detail` / `path`.
- [x] HTTP 404 is returned as metadata (status / statusText / body), not as an IPC error.

### UI behavior

- [x] Exact outgoing `SendRequestInput` for POST + enabled header + bearer auth + JSON
      body; optional `settings` and `environmentOverride` stay absent.
- [x] A disabled query param is removed from the rebuilt URL but kept in `params` with
      `enabled: false`.
- [x] `body.previewTruncated` renders the truncation notice.
- [x] `body.kind: "binary"` renders the binary state (base64 preview not shown as text)
      and Save uses the dialog then `http_response_save`.
- [x] Cancelling the save dialog does not call `http_response_save`.
- [x] A rejected save with `{ code: "NOT_FOUND", message: "No cached response" }` surfaces
      as the toast `NOT_FOUND: No cached response`.

## Gate results

Run on 2026-12-13 from `C:\Users\mikae\Desktop\FerroAPI`.

| Command                                                                          | Result                                    |
| -------------------------------------------------------------------------------- | ----------------------------------------- |
| `cargo fmt --manifest-path src-tauri/Cargo.toml --check`                         | pass                                      |
| `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` | pass (no warnings)                        |
| `cargo test --manifest-path src-tauri/Cargo.toml`                                | pass — 50 tests (44 unit + 6 integration) |
| `pnpm typecheck`                                                                 | pass                                      |
| `pnpm lint`                                                                      | pass                                      |
| `pnpm test:run`                                                                  | pass — 39 tests in 5 files                |
| `pnpm build`                                                                     | pass (existing Vite chunk-size warning)   |

The 6 new Rust tests run in about 0.01 s; the whole Rust suite runs in about 2 s. No
external network or fixed ports are used.

## Manual desktop smoke

- Launched `src-tauri/target/debug/ferro-api.exe`.
- Process stayed alive with a window; window title: `FerroAPI`.
- Process stopped after the check.
- No launch error.

## Findings

- Production bugs found: none.
- Temporary files are removed both explicitly and by a `Drop` guard if an assertion
  fails.
