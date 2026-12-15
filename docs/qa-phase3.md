PACKET: P3-QA
STATUS: LOOP COMPLETE

FILES CHANGED:

- `src-tauri/tests/phase3_qa.rs` (new, 9 integration tests)
- `src/App.environment.qa.test.tsx` (new, 5 UI tests)
- `src-tauri/src/storage/environment.rs` (one fix: parse errors no longer quote file content)
- `docs/qa-phase3.md` (new, this report)

No contract files, TypeScript types, IPC wrappers, dependencies or unrelated production code were modified.

COMMANDS RUN:

- `cargo fmt --manifest-path src-tauri/Cargo.toml --check` -> pass
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` -> pass
- `cargo test --manifest-path src-tauri/Cargo.toml` -> pass, 156 tests total: 88 library unit tests, 6 `phase1_qa`, 12 `phase2_storage`, 13 `phase2_qa`, 28 `phase3_core`, 9 `phase3_qa`, 0 binary/doc tests
- `pnpm typecheck` -> pass (`tsc -b`)
- `pnpm lint` -> pass (`oxlint`)
- `pnpm test:run` -> pass, 13 files, 113 tests
- `pnpm build` -> pass (Vite emits only the existing chunk-size warning)
- `pnpm format:check` -> pass (`prettier --check .`)
- `pnpm tauri build --debug --no-bundle` -> pass, built `src-tauri/target/debug/ferro-api.exe`
- Launch smoke: started the debug binary, it stayed alive with the window title `FerroAPI`, then stopped it

New Rust tests (`src-tauri/tests/phase3_qa.rs`):

- `curl_url_and_headers_match_the_http_builder`
- `explicit_authorization_headers_suppress_api_key_query_auth_in_both_paths`
- `list_reports_malformed_files_with_a_path_and_no_values`
- `secret_file_errors_point_at_the_secret_path_and_never_leak_values`
- `secrets_preserve_unknown_fields_and_hash_the_raw_bytes`
- `save_conflicts_when_the_secrets_file_vanished_and_force_recreates_it`
- `active_environment_is_scoped_to_each_workspace_root`
- `template_masks_and_snippets_redact_without_leaking_the_secret`
- `basic_password_is_redacted_but_the_username_and_base64_length_stay_valid`

New frontend tests (`src/App.environment.qa.test.tsx`):

- `refreshes the list without losing the open request draft`
- `reloads external edits from a clean manager but keeps dirty edits`
- `reloads external edits when the manager is clean`
- `sends the active environment implicitly after switching environments`
- `shows the empty state after deleting the last environment`

COVERAGE:

- HTTP/snippet parity: a cURL snippet and `http::client::build_request` produce the same URL and the same header set for a request with an existing query string, an enabled `%20` param, a disabled param, an API-key query credential and one enabled header. The URL keeps `existing=1&q=hello%20world&flag=on&api_key=k123` in that order.
- Auth precedence: an explicit enabled `Authorization` header suppresses API-key query auth in both the HTTP builder and the snippet, and the generated header keeps the literal token.
- List errors: a malformed public environment file fails with `PARSE`, reports the public file path and does not include the malformed file content in the error. This test exposed the bug below.
- Secret errors: a malformed secrets file fails with `PARSE`, points at `<name>.secrets.json` and does not leak the secret value from the file.
- Secrets round trip: an existing secrets file with an unknown `future` field loads with a hash of its raw bytes; saving the same values rewrites canonical bytes (LF, one trailing newline, version/values first), preserves `future`, and returns a hash that matches the new bytes.
- Secret conflicts: deleting a secrets file after load makes a non-forced save return `CONFLICT` without changing the public file or recreating secrets; `force: true` writes both files and returns the new secret hash.
- Active-environment scoping: two workspaces sharing one app-config directory remember independent active names; clearing one leaves the other unchanged; deleting one workspace's environment does not affect the other's active selection.
- Masking and redaction: `template_resolve` substitutes public values, masks secrets as `********`, and reports `used` in first-appearance order with the correct `secret` flag; snippet redaction emits `<REDACTED>`, never the real secret, while `redactSecrets: false` emits the value. Both modes report the same `used`/`missing`.
- Basic auth redaction: the cURL header stays valid Base64 and decodes to `ferro:<REDACTED>`, so the username is readable and the password is not.
- UI refresh: refreshing the sidebar picks up a new environment without touching an unsaved request draft; refreshing a clean manager reloads changed values from disk; refreshing a dirty manager keeps local edits and does not reload the file; reopening the manager after discarding local edits shows the external values.
- UI send: after switching the active environment, `http_send` receives the draft request and no `environmentOverride`, so the backend applies the remembered active environment.
- UI delete: deleting the last environment shows `No environments yet` and resets the sidebar selector to no environment.

BUGS FOUND:

- **Environment parse errors leaked file content.** `parse_environment` used `serde_json::Error::to_string()` as the error detail. For type errors serde quotes the offending value (`invalid type: string "..."`), which can include a secret from a malformed file and contradicts the contract sentence "Errors never contain values." Fixed in `src-tauri/src/storage/environment.rs`: the detail is now `line N, column M` only. Both leak assertions in `phase3_qa.rs` pass with the fix. No error codes, messages or paths changed.

DEVIATIONS:

- The QA suite exercises the public `ferro_api_lib` API rather than the generated Tauri command wrappers, matching the Phase 1 and Phase 2 QA approach. The frontend suite mocks the IPC boundary.
- The snippet/HTTP parity test compares cURL only. Python and JavaScript output is covered by the contract-example tests in `phase3_core.rs`.

KNOWN GAPS:

- The launch smoke only checks that the packaged debug binary starts and shows its window.
  The environment, preview and snippet flows were not clicked through in the desktop
  build; they are covered by the IPC-mocked UI tests and the Rust integration tests.
- Symlink rejection for environment paths was not executed because this Windows session cannot create symlinks. The shared `WorkspaceGuard` unit tests cover symlink components.
- UI tests mock the Tauri IPC layer and the CodeMirror editor; they do not write real environment files.
- The secrets-conflict test removes the file between load and save. Concurrent writes from two app instances are not simulated.
