import { create } from 'zustand'
import type {
  BodyViewMode,
  HttpResponseMeta,
  ResponseFailure,
  ResponseTab,
  TabResponseState,
} from '@/types'
import { emptyResponseState, useTabsStore } from './tabsStore'

export type { BodyViewMode, ResponseFailure, ResponseTab } from '@/types'

interface ResponseState extends TabResponseState {
  start: () => void
  succeed: (meta: HttpResponseMeta) => void
  fail: (error: ResponseFailure) => void
  setActiveTab: (tab: ResponseTab) => void
  setViewMode: (mode: BodyViewMode) => void
  reset: () => void
}

const initial = emptyResponseState()

function updateActive(update: (response: TabResponseState) => TabResponseState): void {
  const { activeTabId, patchResponse } = useTabsStore.getState()
  patchResponse(activeTabId, update)

  const tab = useTabsStore.getState().tabs.find((candidate) => candidate.id === activeTabId)
  if (tab) {
    useResponseStore.setState(tab.response)
  }
}

export const useResponseStore = create<ResponseState>()((set) => ({
  ...initial,

  start: () =>
    updateActive((response) => ({
      ...response,
      meta: null,
      loading: true,
      error: null,
      activeTab: 'body',
      viewMode: 'pretty',
      bodyEvicted: false,
      updatedAt: Date.now(),
    })),

  succeed: (meta) =>
    updateActive((response) => ({
      ...response,
      meta,
      loading: false,
      error: null,
      bodyEvicted: false,
      updatedAt: Date.now(),
    })),

  fail: (error) =>
    updateActive((response) => ({
      ...response,
      meta: null,
      loading: false,
      error,
      bodyEvicted: false,
      updatedAt: Date.now(),
    })),

  setActiveTab: (activeTab) => {
    updateActive((response) => ({ ...response, activeTab }))
    set({ activeTab })
  },

  setViewMode: (viewMode) => {
    updateActive((response) => ({ ...response, viewMode }))
    set({ viewMode })
  },

  reset: () => {
    updateActive(() => emptyResponseState())
    set(emptyResponseState())
  },
}))
