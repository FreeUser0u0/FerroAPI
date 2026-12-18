import type { TreeNode } from './workspace'

export type ImportFormat =
  'postman' | 'postmanenvironment' | 'openapi' | 'swagger' | 'curl' | 'insomnia' | 'bruno'
export type ImportConflictPolicy = 'skip' | 'overwrite' | 'rename'

export interface ImportWarning {
  path: string
  message: string
}

export interface ImportPreview {
  importId: string
  format: ImportFormat
  sourceName: string
  requestCount: number
  folderCount: number
  environments: string[]
  warnings: ImportWarning[]
  nodes: TreeNode[]
}

export interface ImportApplyInput {
  importId: string
  /** Workspace-relative destination folder; empty is the workspace root. */
  destination: string
  policy: ImportConflictPolicy
  includeEnvironments: boolean
}

export interface ImportResult {
  created: number
  overwritten: number
  skipped: number
  environments: string[]
  errors: ImportWarning[]
  firstRequest: string | null
}
