import type { BodyEncoding, ResponseHeader } from './response'
import type { RequestFile } from './request'

export type StreamKind = 'websocket' | 'sse'
export type StreamStatus = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error'
export type StreamDirection = 'in' | 'out'
export type StreamMessageKind = 'text' | 'binary'

/** Handshake information returned when a live connection opens. */
export interface StreamOpened {
  connectionId: string
  kind: StreamKind
  url: string
  status: number | null
  statusText: string | null
  headers: ResponseHeader[]
  contentType: string | null
  openedAt: number
}

export interface StreamConnectInput {
  connectionId: string
  request: RequestFile
  environmentOverride?: string
  autoReconnect: boolean
}

export interface WsOutgoing {
  kind: StreamMessageKind
  /** UTF-8 text, or base64 bytes when `kind` is `binary`. */
  data: string
  encoding: BodyEncoding
}

export interface StreamMessageEvent {
  type: 'message'
  connectionId: string
  direction: StreamDirection
  kind: StreamMessageKind
  data: string
  encoding: BodyEncoding
  bytes: number
  truncated: boolean
  at: number
  event?: string
  eventId?: string
  retry?: number
}

export interface StreamStatusEvent {
  type: 'status'
  connectionId: string
  status: StreamStatus
  at: number
  code?: number
  reason?: string
  message?: string
  attempt?: number
}

export type StreamEventPayload = StreamMessageEvent | StreamStatusEvent

/** Batched envelope emitted under `stream:event`. */
export interface StreamBatch {
  connectionId: string
  events: StreamEventPayload[]
}
