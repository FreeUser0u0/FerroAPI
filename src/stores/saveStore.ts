import { create } from 'zustand'

interface SaveUiState {
  scratchSaveTabId: string | null
  conflictTabId: string | null
  openScratchSave: (tabId: string) => void
  closeScratchSave: () => void
  openConflict: (tabId: string) => void
  closeConflict: () => void
  reset: () => void
}

const initial = {
  scratchSaveTabId: null,
  conflictTabId: null,
} satisfies Pick<SaveUiState, 'scratchSaveTabId' | 'conflictTabId'>

export const useSaveStore = create<SaveUiState>()((set) => ({
  ...initial,

  openScratchSave: (tabId) => set({ scratchSaveTabId: tabId }),
  closeScratchSave: () => set({ scratchSaveTabId: null }),
  openConflict: (tabId) => set({ conflictTabId: tabId }),
  closeConflict: () => set({ conflictTabId: null }),
  reset: () => set(() => ({ ...initial })),
}))
