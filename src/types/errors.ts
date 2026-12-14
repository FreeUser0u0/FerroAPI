export type ErrorCode =
  | 'INVALID_URL'
  | 'INVALID_INPUT'
  | 'TIMEOUT'
  | 'DNS'
  | 'TLS'
  | 'CONNECT'
  | 'REQUEST'
  | 'REDIRECT'
  | 'DECODE'
  | 'RESPONSE_TOO_LARGE'
  | 'CANCELLED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'NO_WORKSPACE'
  | 'PATH_NOT_ALLOWED'
  | 'IO'
  | 'PARSE'
  | 'INTERNAL'

/** Mirrors `src-tauri/src/error.rs`. */
export interface FerroError {
  code: ErrorCode
  message: string
  detail?: string
  path?: string
}
