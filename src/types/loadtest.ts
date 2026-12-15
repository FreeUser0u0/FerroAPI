import type { ErrorCode } from './errors'
import type { RequestFile } from './request'

export interface LoadTestInput {
  request: RequestFile
  environmentOverride?: string
  requests: number
  concurrency: number
  timeoutMs?: number
  followRedirects?: boolean
}

export interface LoadTestLatency {
  minMs: number
  p50Ms: number
  p90Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  meanMs: number
}

export interface LoadTestStatusCount {
  status: number
  count: number
}

export interface LoadTestErrorCount {
  code: ErrorCode
  message: string
  count: number
}

export interface LoadTestResult {
  runId: string
  total: number
  completed: number
  succeeded: number
  failed: number
  cancelled: boolean
  durationMs: number
  requestsPerSecond: number
  latency: LoadTestLatency
  statuses: LoadTestStatusCount[]
  errors: LoadTestErrorCount[]
  bytesReceived: number
}

export type LoadTestEvent =
  | {
      type: 'progress'
      completed: number
      total: number
      inFlight: number
      elapsedMs: number
    }
  | { type: 'done'; result: LoadTestResult }

export interface LoadTestStarted {
  runId: string
}
