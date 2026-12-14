import { create } from 'zustand'
import type { ErrorCode, HttpResponseMeta } from '@/types'

export type ResponseTab = 'body' | 'headers'
export type BodyViewMode = 'pretty' | 'raw'

export interface ResponseFailure {
  code: ErrorCode
  message: string
  detail?: string
}

interface ResponseState {
  meta: HttpResponseMeta | null
  loading: boolean
  error: ResponseFailure | null
  activeTab: ResponseTab
  viewMode: BodyViewMode
  start: () => void
  succeed: (meta: HttpResponseMeta) => void
  fail: (error: ResponseFailure) => void
  setActiveTab: (tab: ResponseTab) => void
  setViewMode: (mode: BodyViewMode) => void
  reset: () => void
}

const initial = {
  meta: null,
  loading: false,
  error: null,
  activeTab: 'body',
  viewMode: 'pretty',
} satisfies Pick<ResponseState, 'meta' | 'loading' | 'error' | 'activeTab' | 'viewMode'>

export const useResponseStore = create<ResponseState>()((set) => ({
  ...initial,

  start: () =>
    set({
      meta: null,
      loading: true,
      error: null,
      activeTab: 'body',
      viewMode: 'pretty',
    }),

  succeed: (meta) =>
    set({
      meta,
      loading: false,
      error: null,
      activeTab: 'body',
      viewMode: 'pretty',
    }),

  fail: (error) =>
    set({
      meta: null,
      loading: false,
      error,
      activeTab: 'body',
      viewMode: 'pretty',
    }),

  setActiveTab: (activeTab) => set({ activeTab }),

  setViewMode: (viewMode) => set({ viewMode }),

  reset: () => set(() => initial),
}))
