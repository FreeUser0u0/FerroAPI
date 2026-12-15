export type MockHost = '127.0.0.1' | '0.0.0.0'

export interface AppSettings {
  version: number
  mockHost: MockHost
  mockPort: number
  loadTestRequests: number
  loadTestConcurrency: number
  loadTestTimeoutMs: number
}

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  mockHost: '127.0.0.1',
  mockPort: 8787,
  loadTestRequests: 100,
  loadTestConcurrency: 10,
  loadTestTimeoutMs: 30000,
}
