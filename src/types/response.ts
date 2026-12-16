import type { ErrorCode } from './errors'

export interface ResponseHeader {
  name: string
  value: string
}

export interface ResponseTiming {
  ttfbMs: number
  totalMs: number
}

export interface ResponseSize {
  bodyBytes: number
  headersBytes: number
}

export type BodyKind = 'text' | 'binary' | 'empty'
export type BodyEncoding = 'utf8' | 'base64'

export interface ResponseBodyPreview {
  kind: BodyKind
  encoding: BodyEncoding
  preview: string
  previewTruncated: boolean
  totalBytes: number
}

/** Mirrors `src-tauri/src/models/response.rs`. */
export interface HttpResponseMeta {
  requestId: string
  status: number
  statusText: string
  httpVersion: string
  headers: ResponseHeader[]
  url: string
  finalUrl: string
  redirected: boolean
  timing: ResponseTiming
  size: ResponseSize
  contentType: string | null
  body: ResponseBodyPreview
  receivedAt: number
}

export interface BodyChunk {
  requestId: string
  offset: number
  data: string
  encoding: BodyEncoding
  eof: boolean
}

export interface SavedResponse {
  path: string
  bytes: number
}

export type ResponseTab = 'body' | 'headers'
export type BodyViewMode = 'pretty' | 'raw'

export interface ResponseFailure {
  code: ErrorCode
  message: string
  detail?: string
}

/** Per-tab HTTP response view, kept so switching tabs does not lose results. */
export interface TabResponseState {
  meta: HttpResponseMeta | null
  loading: boolean
  error: ResponseFailure | null
  activeTab: ResponseTab
  viewMode: BodyViewMode
  /** The preview was dropped to stay inside the frontend memory budget. */
  bodyEvicted: boolean
  /** Last change, used to evict the oldest inactive previews first. */
  updatedAt: number
}
