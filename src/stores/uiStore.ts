import { create } from 'zustand'

const MIN_SIDEBAR_WIDTH = 220
const MAX_SIDEBAR_WIDTH = 420

interface UiState {
  activeTabId: string
  sidebarWidth: number
  requestPanelSize: number
  responsePanelSize: number
  blockingModalCount: number
  setActiveTabId: (activeTabId: string) => void
  setSidebarWidth: (width: number) => void
  setPanelSizes: (requestPanelSize: number, responsePanelSize: number) => void
  pushBlockingModal: () => void
  popBlockingModal: () => void
  reset: () => void
}

const initial = {
  activeTabId: 'untitled-1',
  sidebarWidth: 288,
  requestPanelSize: 55,
  responsePanelSize: 45,
  blockingModalCount: 0,
}

export const useUiStore = create<UiState>()((set) => ({
  ...initial,

  setActiveTabId: (activeTabId) => set({ activeTabId }),

  setSidebarWidth: (width) =>
    set({
      sidebarWidth: Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width))),
    }),

  setPanelSizes: (requestPanelSize, responsePanelSize) => {
    if (!Number.isFinite(requestPanelSize) || !Number.isFinite(responsePanelSize)) {
      return
    }

    set({ requestPanelSize, responsePanelSize })
  },

  pushBlockingModal: () => set((state) => ({ blockingModalCount: state.blockingModalCount + 1 })),

  popBlockingModal: () =>
    set((state) => ({ blockingModalCount: Math.max(0, state.blockingModalCount - 1) })),

  reset: () => set(() => initial),
}))
