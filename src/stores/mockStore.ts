import { toast } from 'sonner'
import { create } from 'zustand'
import type { MockLogEntry, MockStatus, MockSummary } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import {
  clearMockLog,
  listMocks,
  mockServerStatus,
  readMockLog,
  reloadMockServer,
  startMockServer,
  stopMockServer,
} from '@/lib/tauri/mock'
import { useWorkspaceStore } from './workspaceStore'

const IDLE_STATUS: MockStatus = {
  running: false,
  host: null,
  port: null,
  routeCount: 0,
  requestCount: 0,
  startedAt: null,
}

interface MockState {
  mocks: MockSummary[]
  status: MockStatus
  log: MockLogEntry[]
  loading: boolean
  busy: boolean
  error: string | null
  refresh: () => Promise<void>
  refreshStatus: () => Promise<void>
  refreshLog: () => Promise<void>
  start: () => Promise<boolean>
  stop: () => Promise<boolean>
  reload: () => Promise<boolean>
  clearLog: () => Promise<void>
  reset: () => void
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : fallback
}

function showError(error: unknown, fallback: string): void {
  if (error instanceof IpcError) {
    toast.error(`${error.code}: ${error.message}`, {
      ...(error.detail ? { description: error.detail } : {}),
    })
    return
  }

  toast.error(fallback)
}

export const useMockStore = create<MockState>()((set, get) => ({
  mocks: [],
  status: IDLE_STATUS,
  log: [],
  loading: false,
  busy: false,
  error: null,

  refresh: async () => {
    const root = useWorkspaceStore.getState().info?.root
    if (!root) {
      get().reset()
      return
    }

    set({ loading: true, error: null })

    try {
      const [mocks, status] = await Promise.all([listMocks(), mockServerStatus()])
      if (useWorkspaceStore.getState().info?.root !== root) {
        return
      }
      set({ mocks, status, loading: false, error: null })
    } catch (error) {
      if (useWorkspaceStore.getState().info?.root !== root) {
        return
      }
      set({ loading: false, error: describeError(error, 'Could not load mocks') })
    }
  },

  refreshStatus: async () => {
    try {
      const status = await mockServerStatus()
      set({ status })
    } catch {
      // Status polling is best-effort; the next action reports real errors.
    }
  },

  refreshLog: async () => {
    try {
      const log = await readMockLog()
      set({ log })
    } catch {
      // Log polling is best-effort.
    }
  },

  start: async () => {
    set({ busy: true })
    try {
      const status = await startMockServer()
      set({ status, busy: false, error: null })
      toast.success(
        status.port ? `Mock server running on port ${status.port}` : 'Mock server started',
      )
      return true
    } catch (error) {
      set({ busy: false, error: describeError(error, 'Could not start the mock server') })
      showError(error, 'Could not start the mock server')
      return false
    }
  },

  stop: async () => {
    set({ busy: true })
    try {
      const status = await stopMockServer()
      set({ status, busy: false, log: [], error: null })
      toast.success('Mock server stopped')
      return true
    } catch (error) {
      set({ busy: false })
      showError(error, 'Could not stop the mock server')
      return false
    }
  },

  reload: async () => {
    set({ busy: true })
    try {
      const status = await reloadMockServer()
      set({ status, busy: false, error: null })
      toast.success(`Reloaded ${status.routeCount} mock routes`)
      return true
    } catch (error) {
      set({ busy: false })
      showError(error, 'Could not reload the mock routes')
      return false
    }
  },

  clearLog: async () => {
    try {
      await clearMockLog()
      set({ log: [], status: { ...get().status, requestCount: 0 } })
    } catch (error) {
      showError(error, 'Could not clear the mock log')
    }
  },

  reset: () =>
    set({
      mocks: [],
      status: IDLE_STATUS,
      log: [],
      loading: false,
      busy: false,
      error: null,
    }),
}))
