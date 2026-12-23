import { create } from 'zustand'
import type { RequestHistoryEntry } from '@/types'
import {
  MAX_HISTORY_ENTRIES,
  loadHistoryFromStorage,
  normalizeHistoryEntries,
  saveHistoryToStorage,
} from '@/lib/history'

interface HistoryState {
  entries: RequestHistoryEntry[]
  loading: boolean
  error: string | null
  persistenceError: string | null
  refresh: () => Promise<void>
  record: (entry: RequestHistoryEntry) => void
  clear: () => void
  reset: () => void
}

const PERSISTENCE_ERROR = 'History could not be saved to local storage for this session.'

export const useHistoryStore = create<HistoryState>()((set, get) => ({
  entries: [],
  loading: true,
  error: null,
  persistenceError: null,

  refresh: async () => {
    set({ loading: true })
    // Yield once so the loading state is observable even for synchronous storage reads.
    await Promise.resolve()

    // Storage could not accept the latest session state; keep that state authoritative.
    if (get().persistenceError !== null) {
      set({ loading: false })
      return
    }

    const result = loadHistoryFromStorage()
    set({ entries: result.entries, loading: false, error: result.error })
  },

  record: (entry) => {
    const [normalizedEntry] = normalizeHistoryEntries([entry])
    if (!normalizedEntry) {
      return
    }

    const next = normalizeHistoryEntries([
      normalizedEntry,
      ...get().entries.filter((existing) => existing.id !== normalizedEntry.id),
    ]).slice(0, MAX_HISTORY_ENTRIES)
    const saved = saveHistoryToStorage(next)
    set({ entries: next, persistenceError: saved ? null : PERSISTENCE_ERROR })
  },

  clear: () => {
    const saved = saveHistoryToStorage([])
    set({ entries: [], error: null, persistenceError: saved ? null : PERSISTENCE_ERROR })
  },

  reset: () => set({ entries: [], loading: true, error: null, persistenceError: null }),
}))
