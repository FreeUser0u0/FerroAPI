import type { RequestFile } from './request'

export interface EnvironmentValue {
  key: string
  value: string
  enabled: boolean
}

export interface EnvironmentSummary {
  name: string
  /** Every public value, including disabled ones. */
  valueCount: number
  /** Every secret value, including disabled ones. */
  secretCount: number
}

export interface EnvironmentList {
  /** Sorted case-insensitively by name. */
  environments: EnvironmentSummary[]
  active: string | null
  /** `defaultEnvironment` from `.ferroapi/workspace.json`, even when inactive. */
  default: string | null
}

export interface LoadedEnvironment {
  name: string
  /** BLAKE3 hex digest of the public file bytes at load time. */
  hash: string
  /** `null` when no secrets file exists. */
  secretHash: string | null
  /** Public file modification time, Unix epoch milliseconds. */
  modifiedAt: number
  values: EnvironmentValue[]
  secrets: EnvironmentValue[]
}

export interface TemplateVariable {
  name: string
  secret: boolean
}

export interface TemplateResult {
  /** Resolved copy of the request. The draft is never mutated. */
  request: RequestFile
  environment: string | null
  /** Deduplicated, in first-appearance order. */
  used: TemplateVariable[]
  /** Deduplicated, in first-appearance order. */
  missing: string[]
}
