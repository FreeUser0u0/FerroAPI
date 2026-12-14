import { create } from 'zustand'
import type { AuthConfig, HttpMethod, KeyValuePair, RequestBody, RequestFile } from '@/types'
import { splitUrl } from '@/lib/urlQuery'

export function createEmptyRequest(): RequestFile {
  return {
    version: 1,
    method: 'GET',
    url: '',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
  }
}

function cloneRequest(request: RequestFile): RequestFile {
  return structuredClone(request)
}

export function isRequestDirty(draft: RequestFile, baseline: RequestFile): boolean {
  return JSON.stringify(draft) !== JSON.stringify(baseline)
}

interface RequestState {
  draft: RequestFile
  baseline: RequestFile
  sending: boolean
  requestId: string | null
  dirty: boolean
  setMethod: (method: HttpMethod) => void
  setUrl: (input: string) => void
  setParams: (params: KeyValuePair[]) => void
  setHeaders: (headers: KeyValuePair[]) => void
  setAuth: (auth: AuthConfig) => void
  setBody: (body: RequestBody) => void
  beginSend: (requestId: string) => void
  finishSend: () => void
  reset: () => void
}

const initialDraft = createEmptyRequest()
const initialBaseline = cloneRequest(initialDraft)

export const useRequestStore = create<RequestState>()((set) => ({
  draft: initialDraft,
  baseline: initialBaseline,
  sending: false,
  requestId: null,
  dirty: false,

  setMethod: (method) =>
    set((state) => {
      const draft = { ...state.draft, method }
      return { draft, dirty: isRequestDirty(draft, state.baseline) }
    }),

  setUrl: (input) =>
    set((state) => {
      const { url, params } = splitUrl(input)
      const draft = { ...state.draft, url, params }
      return { draft, dirty: isRequestDirty(draft, state.baseline) }
    }),

  setParams: (params) =>
    set((state) => {
      const draft = { ...state.draft, params }
      return { draft, dirty: isRequestDirty(draft, state.baseline) }
    }),

  setHeaders: (headers) =>
    set((state) => {
      const draft = { ...state.draft, headers }
      return { draft, dirty: isRequestDirty(draft, state.baseline) }
    }),

  setAuth: (auth) =>
    set((state) => {
      const draft = { ...state.draft, auth }
      return { draft, dirty: isRequestDirty(draft, state.baseline) }
    }),

  setBody: (body) =>
    set((state) => {
      const draft = { ...state.draft, body }
      return { draft, dirty: isRequestDirty(draft, state.baseline) }
    }),

  beginSend: (requestId) => set({ sending: true, requestId }),

  finishSend: () => set({ sending: false }),

  reset: () =>
    set(() => {
      const draft = createEmptyRequest()
      return {
        draft,
        baseline: cloneRequest(draft),
        sending: false,
        requestId: null,
        dirty: false,
      }
    }),
}))
