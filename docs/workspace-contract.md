# FerroAPI Workspace Contract (Phase 2)

Frozen at the start of Phase 2. Command names, argument names, field names and event
payloads in this document are the public contract between `src/lib/tauri/workspace.ts`
and `src-tauri/src/commands/workspace.rs`. Changing them requires updating both sides,
this document and the TypeScript types in the same change.

## Goal

A workspace is a normal folder in the user's Git repository. Requests are plain
`*.ferro.json` files anywhere inside it. FerroAPI never keeps a database or a hidden
index; the files on disk are the only source of truth.

## On-disk layout

```
<workspace>/
├─ .ferroapi/
│  ├─ workspace.json       tracked
│  └─ .gitignore           tracked, contains "*.secrets.json"
└─ any/folders/*.ferro.json
```

`workspace.json` is canonical JSON (UTF-8, LF, 2-space indent, trailing newline):

```json
{
  "version": 1
}
```

`name` is optional; when absent the folder name is used. Unknown fields are preserved.
Creating the folder structure is done by `workspace_open` only when the user has chosen
the folder; it never happens as a side effect of scanning.

## Path rules

- Commands accept **workspace-relative** paths only, using `/` separators, except
  `workspace_open`, whose `path` is the absolute folder chosen in the native dialog.
- Reject: empty paths, absolute paths, drive prefixes, `.` or `..` segments, NUL bytes,
  Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`,
  `LPT1`–`LPT9`), control characters, `< > : " | ? *`, and segments ending in a space or
  dot.
- Resolve the path against the canonical workspace root, canonicalize the existing
  parent, and verify the result is still inside the root. This blocks `..` and symlink
  escapes.
- User paths must never touch `.ferroapi/`, `.git/` or other hidden entries.
- All errors from a rejected path use `PATH_NOT_ALLOWED`.

## Naming rules

- Display names are 1–120 characters and become file or folder names.
- Allowed characters: letters (any script), digits, space, `-`, `_`, `.`, `(`, `)`,
  `+`, `@`, `#`, `&`, `!`, `,`, `'`.
- Forbidden: the path characters above, trailing space or dot, and reserved device names.
- A request name that already ends with `.ferro.json` is stored once, not twice.
- A request is stored as `<name>.ferro.json`; a folder uses `<name>`.

## Wire models

```ts
interface WorkspaceInfo {
  root: string // absolute native path, display only
  name: string
  initialized: boolean // `.ferroapi/` was created by this open call
}

type TreeNodeKind = 'folder' | 'request'

interface TreeNode {
  path: string // workspace-relative, `/` separators
  name: string // request name without `.ferro.json`
  kind: TreeNodeKind
  children?: TreeNode[] // folders only, never empty
}

interface WorkspaceTree {
  root: string
  name: string
  nodes: TreeNode[]
  requestCount: number
  scannedAt: number // epoch milliseconds
}

interface LoadedRequest {
  path: string
  name: string
  hash: string // BLAKE3 hex of the file bytes at load time
  modifiedAt: number // epoch milliseconds
  request: RequestFile
}

interface SavedRequest {
  path: string
  name: string
  hash: string
  modifiedAt: number
  created: boolean
}

interface CreatedFolder {
  path: string
  name: string
}

interface WorkspaceChangedEvent {
  paths: string[] // workspace-relative, `/` separators, de-duplicated
}
```

## Startup

`src/main.tsx` calls `restoreWorkspace()` once at boot, before or alongside the first
render, and subscribes to `workspace:changed` through the workspace store. Components do
not restore or subscribe themselves, so rendering `<App />` in a test never talks to the
filesystem. `workspace_open` and `workspace_restore` both start the watcher.

## Commands

| Command                    | JavaScript arguments                 | Resolves to             |
| -------------------------- | ------------------------------------ | ----------------------- |
| `workspace_open`           | `{ path }`                           | `WorkspaceInfo`         |
| `workspace_restore`        | none                                 | `WorkspaceInfo \| null` |
| `workspace_close`          | none                                 | `null`                  |
| `workspace_tree`           | none                                 | `WorkspaceTree`         |
| `workspace_create_folder`  | `{ parent, name }`                   | `CreatedFolder`         |
| `workspace_create_request` | `{ folder, name, request }`          | `SavedRequest`          |
| `request_load`             | `{ path }`                           | `LoadedRequest`         |
| `request_save`             | `{ path, request, baseHash, force }` | `SavedRequest`          |
| `entry_delete`             | `{ path }`                           | `null`                  |

- `workspace_open` canonicalizes the folder, creates `.ferroapi/workspace.json` and
  `.ferroapi/.gitignore` when missing, starts the watcher, and remembers the workspace
  in app-local state.
- `workspace_restore` reopens the remembered workspace if the folder still exists;
  otherwise it returns `null` and clears the stale entry. It is called once at startup.
- `workspace_close` stops the watcher, clears the in-memory workspace and clears the
  remembered workspace. It does not modify the repository.
- `workspace_tree` rescans from disk on every call; there is no cached tree.
- `workspace_create_request` writes a new file; it never overwrites. The folder must
  already exist.
- `request_save` only updates an existing request file.
- `entry_delete` moves the file or folder to the OS Recycle Bin. It refuses the
  workspace root itself, `.ferroapi/` and anything outside the workspace.
- Unknown or unavailable workspace state uses `NO_WORKSPACE`.

## Tree scan

- Walk the workspace recursively; skip hidden entries (name starts with `.`), `.git`,
  `node_modules`, `target` and `dist`.
- Include only folders that contain at least one `*.ferro.json` file (directly or in a
  descendant).
- Include `*.ferro.json` files; ignore every other file.
- Sort every level: folders first, then requests, each by case-insensitive name.
- `requestCount` is the number of request files in the whole tree.
- `path` uses `/` and is relative to the workspace root; `name` is the display name.

## Save semantics

### Serialization

- UTF-8 without BOM, LF line endings, 2-space indent, one trailing newline.
- `serde_json::to_string_pretty` followed by `\n` is the canonical form.
- Unknown request fields survive load/save through `RequestFile::extra`.
- Never write timestamps, IDs or generated names into request files.

### Conflict detection

1. `request_load` returns the BLAKE3 hex digest of the raw file bytes.
2. `request_save` reads the current file bytes and hashes them again.
3. If `force` is false and the hash differs from `baseHash`, return `CONFLICT`
   (`"File changed on disk since it was loaded"`) and write nothing.
4. The UI offers **Reload** (discard the draft) or **Overwrite** (`force: true`).
5. A missing file is `NOT_FOUND`; a directory or foreign extension is
   `PATH_NOT_ALLOWED`.

### Atomic write

Serialize, write to a hidden temporary file in the **same directory**, flush and
`fsync`, then atomically persist it over the target (`tempfile::NamedTempFile::persist`,
which replaces the destination atomically on Windows). Never truncate the target before
the new bytes are durable.

Record the written path and new hash in the watcher's echo-suppression map **before**
persisting, so the watcher event caused by the rename is ignored.

## File watching

- One recursive watcher per open workspace, using `notify`'s recommended backend.
- Ignore events for hidden entries, `.git`, `node_modules`, `target`, `dist` and
  temporary files.
- Debounce and coalesce events for 250 ms, then emit one `workspace:changed` app event
  with the affected workspace-relative paths.
- Echo suppression: a write or delete performed by FerroAPI is recorded (path hash,
  path prefix for deletes, timestamp) before it happens. Watcher events matching a recent
  record (within 3 seconds) are dropped. Any content mismatch clears the record and the
  event is emitted.
- Watcher failures are logged; they must not crash the app. The UI can always call
  `workspace_tree` manually.

## App-local state

Stored outside the repository in the Tauri app-config directory as `state.json`:

```json
{
  "version": 1,
  "lastWorkspace": "C:\\Dev\\my-api"
}
```

Only `workspace_open` writes it and only `workspace_close` clears it. It is never
tracked by Git. Environments will add an active-environment key in Phase 3.

## Errors

New Phase 2 codes: `CONFLICT`, `NO_WORKSPACE`, `PATH_NOT_ALLOWED`. Existing codes keep
their meaning. `IO` carries the OS message in `detail`; `PARSE` carries the file path in
`path`. Never include file contents or secrets in error text.

## Limits

| Limit                   | Value          |
| ----------------------- | -------------- |
| Request file size       | 4 MiB          |
| Display name length     | 120 characters |
| Watcher debounce        | 250 ms         |
| Echo suppression window | 3 s            |
| Tree scan depth         | 32 levels      |

## Non-goals for Phase 2

- Renaming or moving entries (users can do it in Explorer or Git; the watcher refreshes).
- Drag and drop in the tree.
- Environments, mock routes, load tests and code snippets (later phases).
- Persisting open tabs across restarts; only the last workspace is restored.
