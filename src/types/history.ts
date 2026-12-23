import type { ErrorCode } from './errors'
import type { HttpMethod } from './request'

/**
 * Safe request history entry persisted in local storage.
 *
 * It never stores headers, bodies, auth values or raw query values. The URL is
 * always the redacted display URL.
 */
export interface RequestHistoryEntry {
  id: string
  method: HttpMethod
  /** Redacted display URL: userinfo, query values and fragment removed. */
  url: string
  /** Workspace root at send time, used to match file-backed requests. */
  workspaceRoot: string | null
  /** Workspace-relative request file path when the request was saved. */
  requestPath: string | null
  /** Display name of the request file or tab at send time. */
  requestName: string | null
  /** HTTP status code, or null for transport/setup failures. */
  status: number | null
  statusText: string | null
  /** Total exchange time in milliseconds, or null when unknown. */
  durationMs: number | null
  /** Failure code for transport/setup errors; never error details. */
  errorCode: ErrorCode | null
  /** Unix epoch milliseconds. */
  timestamp: number
}
