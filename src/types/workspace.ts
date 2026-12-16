import type { RequestFile } from './request'

/** Contents of `.ferroapi/workspace.json`. */
export interface WorkspaceFile {
  version: 1
  name?: string
  /** Tracked environment selected when the machine has no remembered choice. */
  defaultEnvironment?: string
}

export interface WorkspaceInfo {
  /** Absolute native path, for display only. */
  root: string
  name: string
  /** True when `.ferroapi/` was created during this open call. */
  initialized: boolean
}

export type TreeNodeKind = 'folder' | 'request'

export interface TreeNode {
  /** Workspace-relative path with `/` separators. */
  path: string
  /** Display name; request files drop the `.ferro.json` suffix. */
  name: string
  kind: TreeNodeKind
  children?: TreeNode[]
}

export interface WorkspaceTree {
  root: string
  name: string
  nodes: TreeNode[]
  requestCount: number
  /** Unix epoch milliseconds. */
  scannedAt: number
}

export interface LoadedRequest {
  path: string
  name: string
  /** BLAKE3 hex digest of the file bytes at load time. */
  hash: string
  /** Unix epoch milliseconds. */
  modifiedAt: number
  request: RequestFile
}

export interface SavedRequest {
  path: string
  name: string
  hash: string
  modifiedAt: number
  created: boolean
}

export interface CreatedFolder {
  path: string
  name: string
}

/** Result of renaming, moving or duplicating a request or folder. */
export interface EntryChange {
  from: string
  to: string
  name: string
  kind: TreeNodeKind
  /** Files ignored while duplicating a folder. */
  skippedFiles: number
}

/** A file chosen inside the workspace for a request body. */
export interface WorkspaceFileRef {
  relative: string
  name: string
  size: number
  mime: string
}

/** A folder chosen as an import destination. */
export interface ImportDestination {
  path: string
  name: string
}

/** Payload of the `workspace:changed` event. */
export interface WorkspaceChangedEvent {
  /** Workspace-relative paths with `/` separators, de-duplicated. */
  paths: string[]
}
