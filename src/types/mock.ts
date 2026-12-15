import type { HttpMethod, KeyValuePair } from './request'

export interface MockRoute {
  version: number
  method: HttpMethod
  path: string
  status: number
  headers: KeyValuePair[]
  body: string
  delayMs: number
  enabled: boolean
}

export interface MockSummary {
  name: string
  method: HttpMethod
  path: string
  status: number
  enabled: boolean
}

export interface LoadedMock {
  name: string
  hash: string
  modifiedAt: number
  mock: MockRoute
}

export interface MockStatus {
  running: boolean
  host: string | null
  port: number | null
  routeCount: number
  requestCount: number
  startedAt: number | null
}

export interface MockLogEntry {
  id: number
  timestamp: number
  method: string
  path: string
  status: number
  durationMs: number
  route: string | null
}
