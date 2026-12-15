import { toast } from 'sonner'
import { create } from 'zustand'
import type { EnvironmentSummary } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { activateEnvironment, listEnvironments } from '@/lib/tauri/environment'
import { useWorkspaceStore } from './workspaceStore'

interface EnvironmentState {
  environments: EnvironmentSummary[]
  active: string | null
  defaultEnvironment: string | null
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  activate: (name: string | null) => Promise<boolean>
  reset: () => void
}

let requestSequence = 0

function beginRequest(): number {
  requestSequence += 1
  return requestSequence
}

function isCurrentRequest(sequence: number, root: string): boolean {
  return sequence === requestSequence && useWorkspaceStore.getState().info?.root === root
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

export const useEnvironmentStore = create<EnvironmentState>()((set, get) => ({
  environments: [],
  active: null,
  defaultEnvironment: null,
  loading: false,
  error: null,

  refresh: async () => {
    const root = useWorkspaceStore.getState().info?.root
    if (!root) {
      get().reset()
      return
    }

    const sequence = beginRequest()
    set({ loading: true, error: null })

    try {
      const result = await listEnvironments()
      if (!isCurrentRequest(sequence, root)) {
        return
      }

      set({
        environments: result.environments,
        active: result.active,
        defaultEnvironment: result.default,
        loading: false,
        error: null,
      })
    } catch (error) {
      if (!isCurrentRequest(sequence, root)) {
        return
      }

      // The sidebar loads quietly: list failures are shown inline, never as a toast.
      set({
        loading: false,
        error: describeError(error, 'Could not load environments'),
      })
    }
  },

  activate: async (name) => {
    const root = useWorkspaceStore.getState().info?.root
    if (!root) {
      return false
    }

    const sequence = beginRequest()
    // Any in-flight list request is now stale; its result must not replace this selection.
    set({ loading: false })

    try {
      const applied = await activateEnvironment(name)
      if (!isCurrentRequest(sequence, root)) {
        return true
      }

      set({ active: applied, error: null })
      return true
    } catch (error) {
      if (isCurrentRequest(sequence, root)) {
        showError(error, 'Could not activate the environment')
      }
      return false
    }
  },

  reset: () => {
    beginRequest()
    set({
      environments: [],
      active: null,
      defaultEnvironment: null,
      loading: false,
      error: null,
    })
  },
}))
