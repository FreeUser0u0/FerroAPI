PACKET: P4-QA
STATUS: LOOP COMPLETE

FILES CHANGED:

- `src-tauri/tests/phase4_core.rs` (new, 8 integration tests)
- `src-tauri/src/loadtest/mod.rs` (one new unit test: secrets are used but never reach events)
- `src-tauri/src/storage/settings.rs` (stronger parse-error test: line/column only, no file content)
- `src/App.phase4.test.tsx` (new, 7 UI tests)
- `src/components/mock/MockLogDialog.tsx` (copy fix for the stopped-server log)
- `src/components/mock/MockSection.tsx` (route-count pluralization)
- `docs/qa-phase4.md` (new, this report)
- `README.md`, `docs/architecture.md`, `docs/mock-load-contract.md` (Phase 4 status, behaviour, limitations and formatting)

No contract command names, JSON shapes, IPC wrappers, dependencies or unrelated production code were modified.

COMMANDS RUN:

- `cargo fmt --manifest-path src-tauri/Cargo.toml --check` -> pass
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` -> pass
- `cargo test --manifest-path src-tauri/Cargo.toml` -> pass, 183 tests total: 107 library unit tests, 6 `phase1_qa`, 12 `phase2_qa`, 13 `phase2_storage`, 28 `phase3_core`, 9 `phase3_qa`, 8 `phase4_core`, 0 binary/doc tests
- `pnpm typecheck` -> pass (`tsc -b`)
- `pnpm lint` -> pass (`oxlint`, no warnings)
- `pnpm test:run` -> pass, 14 files, 120 tests
- `pnpm build` -> pass (Vite emits only the existing chunk-size warning)
- `pnpm format:check` -> pass (`prettier --check .`)
- `pnpm tauri build` -> pass, release binary plus both Windows bundles:
  - `src-tauri/target/release/bundle/msi/FerroAPI_0.1.0_x64_en-US.msi` (4.88 MiB)
  - `src-tauri/target/release/bundle/nsis/FerroAPI_0.1.0_x64-setup.exe` (3.38 MiB)
- Launch smoke: started `src-tauri/target/release/ferro-api.exe`; it stayed alive with the window title `FerroAPI`, then stopped it
- Installer signing and auto-update checks were not run; both are Phase 4 non-goals

New Rust tests (`src-tauri/tests/phase4_core.rs`):

- `mock_server_serves_routes_logs_and_reports_status`
- `disabled_routes_and_wrong_methods_return_404`
- `reload_swaps_routes_and_keeps_the_old_set_on_error`
- `mock_store_round_trips_creates_conflicts_and_deletes`
- `load_test_reports_progress_and_results`
- `load_test_cancel_stops_new_requests`
- `load_test_rejects_file_bodies_before_starting`
- `load_test_rejects_a_fifth_active_run`

New Rust unit tests:

- `loadtest::tests::secret_values_are_used_but_never_appear_in_events`
- `storage::settings::tests::malformed_file_reports_a_parse_error_with_path` (extended to assert no content leak)

New frontend tests (`src/App.phase4.test.tsx`):

- `starts the mock server from the sidebar and shows its address`
- `edits and saves a mock route through the manager`
- `asks before overwriting a mock that changed on disk`
- `deletes a mock and shows the empty state`
- `saves settings through the settings dialog`
- `runs a load test from the request toolbar and renders the result`
- `cancels an active load test`

COVERAGE:

- Mock serving: a real bound tokio server returns the configured status, headers and body for `GET /users/:id`; a miss returns `404` with the JSON message; two requests appear newest-first in the log with route names and durations; `clear_log` empties the log and request count; `take_running().stop()` closes the listener. Disabled routes and wrong methods return `404`, while the matching method succeeds.
- Reload: swapping routes makes the old path return `404` and the new method/path succeed. An invalid route makes `reload` return `INVALID_INPUT` and leaves the previous routes serving.
- Mock storage: through a real `Workspace`, create writes the default `GET /` route, list reports it, save with the load hash changes bytes and hash, a stale hash returns `CONFLICT`, `force: true` overwrites, and delete removes the file from the workspace.
- Load results: six requests with concurrency two emit progress events and one `done` event; the result reports six completed, six succeeded, one status bucket (`200 x6`) and sane latency. Cancellation after start reports `cancelled: true`, completes fewer than the total and keeps `completed = succeeded + failed`. Binary bodies are rejected before a run starts.
- Run limits: four delayed runs start together, the fifth returns `INVALID_INPUT` mentioning four runs, and cancelling all four delivers cancelled done events.
- Secret handling: an environment secret is substituted into an `x-api-key` header; a wiremock matcher requiring that exact header answers `200` for all three requests, proving the secret reached the network, while every serialized event is asserted not to contain the secret.
- Settings: a settings file with a secret-looking wrong type reports `PARSE` with a path and a `line N, column M` detail only, never the value.
- UI: starting the server sends `mock_start` and renders the bound address; saving sends the draft with `baseHash` and `force: false`; a `CONFLICT` shows the banner and `Overwrite` retries with `force: true`; deleting confirms, sends `mock_delete`, shows the empty list/editor and the Recycle Bin toast; the settings dialog loads current values and saves edited defaults; the load-test dialog sends the current request plus request/concurrency/timeout/redirect options, renders RPS and status counts, and cancels with the active run id.

BUGS FOUND:

- **Stopped mock log copy was wrong.** `MockLogDialog` said the newest 200 requests were kept while the server was stopped, but `RunningServer` (and its log) is dropped by `mock_stop`, so the log is empty after stop. The copy now says `Server is stopped. Start it to capture requests again.` No behaviour changed.
- **Sidebar grammar.** The mock panel rendered `1 routes`; it now pluralizes `route`/`routes`.

DEVIATIONS:

- The QA suite exercises the public `ferro_api_lib` API (real tokio listener and `wiremock`) rather than the generated Tauri command wrappers, matching Phase 1-3 QA. The frontend suite mocks the IPC boundary.
- Environment-secret coverage uses a real temporary workspace and environment files attached to `AppState` in a crate unit test; integration tests cannot set the private workspace field.
- The settings parse test lives in the storage unit tests because `SettingsStore` is the unit under test.

KNOWN GAPS:

- The release smoke only checks that the packaged binary starts and shows its window. The mock, settings and load-test flows were not clicked through in the desktop build; they are covered by the IPC-mocked UI tests and the Rust integration/unit tests.
- `MockLogDialog` polling and the create-mock name dialog are not covered by a dedicated UI test. Their commands (`mock_log`, `mock_create`) are covered at the Rust boundary, and the manager list/save/delete flows are covered in the UI.
- The mock server was exercised on loopback only. Binding `0.0.0.0` and reaching it from another machine were not executed.
- MSI and NSIS bundles are unsigned, per contract. SmartScreen and installer trust prompts were not evaluated.
- Recycle Bin deletion was verified on this Windows session. Other platforms depend on the `trash` crate and were not run.
- Load-test timings use real sockets and wall-clock waits; assertions check ordering, counts and cancellation rather than exact latencies.
- One early full frontend run under heavy machine load timed out in three App files. All affected files passed in isolation and two later full runs passed (14 files, 120 tests), so no failing assertion was reproducible.

LIMITATIONS:

These are the frozen Phase 4 non-goals and are documented for users in `docs/architecture.md`:

- HTTP/1.1 mock server only, one request per connection; no HTTPS/TLS, WebSockets, proxy recording or scripting.
- Matching ignores query strings, bodies and headers; no wildcard, glob, regex or optional path segments.
- Mocks and settings are not watched and the server never auto-starts or stores per-workspace settings.
- The request log is memory-only, capped at 200 entries, discarded on stop/start and has no export.
- Load tests reject binary and multipart file bodies; no distributed runs, saved reports or charts; at most four active runs.
- Installers are unsigned; no auto-updates or crash reporting.
