export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

export type HttpMethod = (typeof HTTP_METHODS)[number]

export interface KeyValuePair {
  key: string
  value: string
  enabled: boolean
}

export type MultipartFieldKind = 'text' | 'file'

export interface MultipartField extends KeyValuePair {
  kind: MultipartFieldKind
  filePath?: string
}

export type AuthConfig =
  | { type: 'none' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apiKey'; key: string; value: string; in: 'header' | 'query' }

export type RequestBody =
  | { type: 'none' }
  | { type: 'json' | 'text' | 'xml'; raw: string }
  | { type: 'formUrlEncoded'; fields: KeyValuePair[] }
  | { type: 'multipart'; fields: MultipartField[] }
  | { type: 'binary'; filePath: string }

export interface RequestSettings {
  timeoutMs?: number
  followRedirects?: boolean
}

/** Mirrors `src-tauri/src/models/request.rs`. */
export interface RequestFile {
  version: 1
  method: HttpMethod
  url: string
  params: KeyValuePair[]
  headers: KeyValuePair[]
  auth: AuthConfig
  body: RequestBody
  settings?: RequestSettings
  description?: string
}

export interface SendRequestInput {
  requestId: string
  request: RequestFile
  environmentOverride?: string
}
