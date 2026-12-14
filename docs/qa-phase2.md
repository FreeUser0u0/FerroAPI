PACKET: P2-4
STATUS: LOOP COMPLETE

FILES CHANGED:

- `src-tauri/tests/phase2_qa.rs` (new, 12 integration tests)
- `src/App.workspace.qa.test.tsx` (new, 11 UI tests)
- `docs/qa-phase2.md` (new, this report)

No production code, existing tests, types, configs, dependencies or docs were modified.

COMMANDS RUN:

- `cargo fmt --manifest-path src-tauri/Cargo.toml --check` -> pass
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` -> pass
- `cargo test --manifest-path src-tauri/Cargo.toml` -> pass, 101 tests total: 70 library unit tests, 6 `phase1_qa`, 12 `phase2_qa`, 13 `phase2_storage`, 0 binary/doc tests
- `pnpm typecheck` -> pass (`tsc -b`)
- `pnpm lint` -> pass (`oxlint`)
- `pnpm test:run` -> pass, 8 files, 71 tests
- `pnpm build` -> pass (Vite emits only the existing chunk-size warning)
- `pnpm format:check` -> pass (`prettier --check .`)

New Rust tests (`src-tauri/tests/phase2_qa.rs`):

- `guard_rejects_forbidden_paths_and_accepts_nested_paths`
- `guard_rejects_symlink_escape_when_symlink_creation_is_available`
- `save_writes_canonical_bytes_and_round_trips_unknown_fields`
- `save_detects_stale_hashes_and_rejects_invalid_files`
- `create_request_strips_one_suffix_and_validates_names`
- `tree_skips_generated_entries_prunes_folders_sorts_and_counts`
- `tree_stops_at_the_depth_cap`
- `watcher_emits_debounced_external_create_and_modify`
- `watcher_suppresses_storage_saves_and_stops_after_drop`
- `open_creates_canonical_metadata_once_and_falls_back_to_the_folder_name`
- `open_preserves_unknown_metadata_and_reports_parse_errors_with_a_path`
- `delete_removes_files_and_folders_but_refuses_the_root_and_metadata`

New frontend tests (`src/App.workspace.qa.test.tsx`):

- `creates a folder and a request through the dialogs and opens the request`
- `reloads a conflicting file, replaces the draft and updates the baseline hash`
- `defers a non-active dirty tab banner and keeps the active response`
- `shows the deleted banner for a clean tab and keeps the draft on NOT_FOUND`
- `keeps per-tab drafts, resets responses and leaves one scratch tab`
- `does not talk to the filesystem when App renders directly`
- `closes file tabs on workspace close and keeps scratch drafts`
- `blocks closing the workspace while a file tab is dirty and keeps scratch tabs`
- `navigates the tree with the keyboard and exposes the delete button on focus`
- `rejects a leading-dot name without calling the backend`
- `shows a failed open, keeps no phantom workspace and succeeds on retry`

COVERAGE:

- Path guard: rejects traversal, absolute/drive/UNC paths, NUL/control characters, reserved DOS device names, trailing dots/spaces, hidden `.ferroapi` paths, Windows-invalid characters and non-canonical separators; accepts normal nested files; rejects foreign extensions and directories through `WorkspaceFiles`; checks symlink escape when the OS allows creating links.
- Canonical save: exact pretty JSON bytes, LF endings, single trailing newline, field order, omitted empty settings/description, unknown top-level fields preserved and re-sorted, BLAKE3 hash matches bytes, no temporary files remain, unknown fields survive load/save round trips.
- Conflicts: stale hash returns `CONFLICT` with the contract message and leaves the file untouched; forced save overwrites and returns the new hash; missing file returns `NOT_FOUND`; oversized file returns `INVALID_INPUT`; malformed JSON and UTF-8 BOM return `PARSE` with the relative path; oversized serialized output is rejected without touching the file.
- Creation: one `.ferro.json` suffix stripped case-insensitively, suffix stripping happens once, root and nested targets work, collisions return `CONFLICT`, missing folders return `NOT_FOUND`, empty folder argument targets the root, invalid names (empty, leading dot, reserved device, trailing dot, separators, colon, 121 characters) return `INVALID_INPUT`.
- Tree: skips hidden and generated directories/files, prunes folders without requests, sorts folders before requests and case-insensitively, reports the request count and scan timestamp, stops recursion at the 32-level depth cap, omits deep requests.
- Watcher: an external create and a later external modify each produce one debounced workspace-relative forward-slash event and no duplicate event in the quiet window; `WorkspaceFiles::save` produces no event while the written hash matches; dropping the watcher stops further events.
- Workspace open: creates `.ferroapi/workspace.json` with exact canonical bytes and `.ferroapi/.gitignore` exactly once, is idempotent, preserves unknown metadata keys and custom names, falls back to the folder name for a blank name, and reports invalid metadata as `PARSE` with an error path.
- Delete: removes a request file and a non-empty folder, refuses the root, `.`, `.ferroapi` and `.ferroapi/workspace.json` with `PATH_NOT_ALLOWED`, returns `NOT_FOUND` for missing entries, and leaves metadata intact.
- UI dialogs: New folder and New request call `workspace_create_folder` / `workspace_create_request` with exact `{ parent, name }` and `{ folder, name, request }` arguments; the created request is loaded and opened in a tab with its backend URL.
- UI conflict: Ctrl+S on a stale file opens the conflict dialog; Reload calls `request_load` again, replaces the draft, updates path/name/hash/baseline, clears dirty and closes the dialog; the next save uses the new hash without force.
- UI external changes: a modified non-active dirty tab gets the banner only when activated while its draft is preserved and the active response stays intact; a deleted clean tab shows the deleted banner, keeps the tab and draft, and Save anyway calls `request_save` with `force: true`, surfacing `NOT_FOUND` without losing the draft.
- UI tabs: per-tab drafts survive switching, switching resets the displayed response, dirty close asks for confirmation, closing the last tab leaves exactly one scratch tab, and closing the workspace removes clean file tabs while keeping scratch tabs.
- UI workspace close: dirty file tabs block closing with a toast and no `workspace_close` IPC; clean close calls `workspace_close`, shows the empty state and keeps scratch drafts; rendering `<App />` directly performs no Tauri invoke/listen/dialog calls.
- UI tree keyboard: ArrowRight expands a folder, ArrowDown moves the selection, Enter loads and opens a request, and the row delete button is focusable and carries `focus-visible:opacity-100`.
- UI validation and errors: a leading-dot name shows the visible validation alert and makes no IPC call; a failed `workspace_open` shows `CODE: message`, leaves `info`/`tree` null with no watcher subscription, and a retry opens the workspace and loads the tree.

BUGS FOUND:

none

DEVIATIONS:

- The symlink-escape test skips its assertions when the OS refuses symlink creation. This unprivileged Windows session cannot create symlinks (`SeCreateSymbolicLinkPrivilege` missing), so only the non-symlink guard assertions executed here. Existing production unit tests cover symlink rejection.
- Watcher tests assert that each debounced event contains the changed request path and that every path is workspace-relative with forward slashes, instead of exact vector equality. On Windows the parent folder (`qa`) can also appear in the event alongside the file; the debounce guarantee is still checked by requiring no further event during a 700 ms quiet window.

KNOWN GAPS:

- UI tests mock the Tauri IPC boundary and the CodeMirror editor; they do not exercise the real Tauri bridge or a packaged desktop build.
- Watcher tests use real filesystem notifications and short sleeps. Timeouts are generous (10 s receives, 700 ms quiet windows), but they remain timing-sensitive on a heavily loaded machine.
- Symlink escape was not executed on this machine (see DEVIATIONS); it will run automatically on environments where symlink creation is permitted.
