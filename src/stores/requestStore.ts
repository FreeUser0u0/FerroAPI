import { create } from 'zustand'
import type {
  AuthConfig,
  HttpMethod,
  KeyValuePair,
  RequestBody,
  RequestFile,
  RequestTransport,
} from '@/types'
import { cloneRequest, createEmptyRequest, isRequestDirty, useTabsStore } from '@/stores/tabsStore'
import { splitUrl } from '@/lib/urlQuery'

export { createEmptyRequest, isRequestDirty } from '@/stores/tabsStore'

interface RequestState {
  draft: RequestFile
  baseline: RequestFile
  sending: boolean
  requestId: string | null
  dirty: boolean
  setTransport: (transport: RequestTransport) => void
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

function applyDraft(update: (draft: RequestFile) => RequestFile): void {
  const state = useRequestStore.getState()
  const draft = update(state.draft)
  const dirty = isRequestDirty(draft, state.baseline)

  useTabsStore.getState().updateActiveDraft(draft, dirty)
  useRequestStore.setState({ draft, dirty })
}

/**
 * Active-tab facade over the tabs store. The draft, baseline and dirty flag
 * mirror the active tab while every edit is persisted back to it.
 */
export const useRequestStore = create<RequestState>()((set) => ({
  draft: initialDraft,
  baseline: initialBaseline,
  sending: false,
  requestId: null,
  dirty: false,

  setTransport: (transport) =>
    applyDraft((draft) => ({
      ...draft,
      transport,
    })),

  setMethod: (method) =>
    applyDraft((draft) => ({
      ...draft,
      method,
    })),

  setUrl: (input) =>
    applyDraft((draft) => {
      const { url, params } = splitUrl(input)
      return { ...draft, url, params }
    }),

  setParams: (params) =>
    applyDraft((draft) => ({
      ...draft,
      params,
    })),

  setHeaders: (headers) =>
    applyDraft((draft) => ({
      ...draft,
      headers,
    })),

  setAuth: (auth) =>
    applyDraft((draft) => ({
      ...draft,
      auth,
    })),

  setBody: (body) =>
    applyDraft((draft) => ({
      ...draft,
      body,
    })),

  beginSend: (requestId) => {
    useTabsStore.getState().setSending(useTabsStore.getState().activeTabId, true, requestId)
    set({ sending: true, requestId })
  },

  finishSend: () => {
    useTabsStore.getState().setSending(useTabsStore.getState().activeTabId, false, null)
    set({ sending: false, requestId: null })
  },

  reset: () => {
    const draft = createEmptyRequest()
    const baseline = cloneRequest(draft)
    const tabs = useTabsStore.getState()

    tabs.setSending(tabs.activeTabId, false, null)
    tabs.updateActiveDraft(draft, false)
    useTabsStore.setState((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === state.activeTabId ? { ...tab, baseline, saving: false } : tab,
      ),
    }))

    set({
      draft,
      baseline,
      sending: false,
      requestId: null,
      dirty: false,
    })
  },
}))
