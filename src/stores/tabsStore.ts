import { create } from 'zustand'
import type { LoadedRequest, RequestFile, SavedRequest, TabResponseState } from '@/types'

export type ExternalChange = 'modified' | 'deleted'

export interface RequestTab {
  id: string
  name: string
  /** Workspace-relative path for file tabs; null for scratch tabs. */
  path: string | null
  baseHash: string | null
  draft: RequestFile
  baseline: RequestFile
  dirty: boolean
  externalChange: ExternalChange | null
  sending: boolean
  requestId: string | null
  saving: boolean
  response: TabResponseState
}

/** Approximate memory budget for cached response previews across tabs. */
export const RESPONSE_PREVIEW_BUDGET = 16 * 1024 * 1024

export function emptyResponseState(): TabResponseState {
  return {
    meta: null,
    loading: false,
    error: null,
    activeTab: 'body',
    viewMode: 'pretty',
    bodyEvicted: false,
    updatedAt: 0,
  }
}

function previewSize(response: TabResponseState): number {
  const preview = response.meta?.body.preview
  return preview ? preview.length : 0
}

function enforcePreviewBudget(tabs: RequestTab[], activeTabId: string): RequestTab[] {
  let total = tabs.reduce((sum, tab) => sum + previewSize(tab.response), 0)
  if (total <= RESPONSE_PREVIEW_BUDGET) {
    return tabs
  }

  const evictable = tabs
    .filter((tab) => tab.id !== activeTabId && previewSize(tab.response) > 0)
    .sort((left, right) => left.response.updatedAt - right.response.updatedAt)

  const toEvict = new Set<string>()
  for (const candidate of evictable) {
    if (total <= RESPONSE_PREVIEW_BUDGET) {
      break
    }
    total -= previewSize(candidate.response)
    toEvict.add(candidate.id)
  }

  if (toEvict.size === 0) {
    return tabs
  }

  return tabs.map((tab) => {
    const meta = tab.response.meta
    if (!toEvict.has(tab.id) || !meta) {
      return tab
    }
    return {
      ...tab,
      response: {
        ...tab.response,
        bodyEvicted: true,
        meta: { ...meta, body: { ...meta.body, preview: '' } },
      },
    }
  })
}

export function createEmptyRequest(): RequestFile {
  return {
    version: 1,
    transport: 'http',
    method: 'GET',
    url: '',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
  }
}

export function cloneRequest(request: RequestFile): RequestFile {
  return structuredClone(request)
}

export function isRequestDirty(draft: RequestFile, baseline: RequestFile): boolean {
  return JSON.stringify(draft) !== JSON.stringify(baseline)
}

let nextScratchNumber = 1

function scratchTab(): RequestTab {
  const draft = createEmptyRequest()
  const tab: RequestTab = {
    id: `untitled-${nextScratchNumber}`,
    name: 'Untitled',
    path: null,
    baseHash: null,
    draft,
    baseline: cloneRequest(draft),
    dirty: false,
    externalChange: null,
    sending: false,
    requestId: null,
    saving: false,
    response: emptyResponseState(),
  }

  nextScratchNumber += 1
  return tab
}

export function newScratchTab(): RequestTab {
  return scratchTab()
}

export function createFileTab(loaded: LoadedRequest): RequestTab {
  return {
    id: `file-${crypto.randomUUID()}`,
    name: loaded.name,
    path: loaded.path,
    baseHash: loaded.hash,
    draft: cloneRequest(loaded.request),
    baseline: cloneRequest(loaded.request),
    dirty: false,
    externalChange: null,
    sending: false,
    requestId: null,
    saving: false,
    response: emptyResponseState(),
  }
}

interface TabsState {
  tabs: RequestTab[]
  activeTabId: string
  setActiveTabId: (tabId: string) => void
  updateActiveDraft: (draft: RequestFile, dirty: boolean) => void
  appendScratchTab: () => RequestTab
  appendFileTab: (loaded: LoadedRequest) => RequestTab
  replaceFromLoad: (tabId: string, loaded: LoadedRequest) => RequestTab | null
  applySaved: (tabId: string, saved: SavedRequest, savedDraft: RequestFile) => RequestTab | null
  setExternalChange: (tabId: string, change: ExternalChange) => void
  clearExternalChange: (tabId: string) => void
  setSending: (tabId: string, sending: boolean, requestId: string | null) => void
  setSaving: (tabId: string, saving: boolean) => void
  patchResponse: (tabId: string, update: (response: TabResponseState) => TabResponseState) => void
  reset: () => void
}

const initialTab = newScratchTab()

export const useTabsStore = create<TabsState>()((set, get) => ({
  tabs: [initialTab],
  activeTabId: initialTab.id,

  setActiveTabId: (activeTabId) => set({ activeTabId }),

  updateActiveDraft: (draft, dirty) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === state.activeTabId ? { ...tab, draft, dirty } : tab,
      ),
    })),

  appendScratchTab: () => {
    const tab = newScratchTab()
    set((state) => ({ tabs: [...state.tabs, tab] }))
    return tab
  },

  appendFileTab: (loaded) => {
    const tab = createFileTab(loaded)
    set((state) => ({ tabs: [...state.tabs, tab] }))
    return tab
  },

  replaceFromLoad: (tabId, loaded) => {
    const state = get()
    const tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) {
      return null
    }

    const updated: RequestTab = {
      ...tab,
      path: loaded.path,
      name: loaded.name,
      baseHash: loaded.hash,
      draft: cloneRequest(loaded.request),
      baseline: cloneRequest(loaded.request),
      dirty: false,
      externalChange: null,
    }

    set({ tabs: state.tabs.map((candidate) => (candidate.id === tabId ? updated : candidate)) })
    return updated
  },

  applySaved: (tabId, saved, savedDraft) => {
    const state = get()
    const tab = state.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) {
      return null
    }

    const baseline = cloneRequest(savedDraft)
    const updated: RequestTab = {
      ...tab,
      path: saved.path,
      name: saved.name,
      baseHash: saved.hash,
      baseline,
      dirty: isRequestDirty(tab.draft, baseline),
      externalChange: null,
      saving: false,
    }

    set({ tabs: state.tabs.map((candidate) => (candidate.id === tabId ? updated : candidate)) })
    return updated
  },

  setExternalChange: (tabId, change) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, externalChange: change } : tab)),
    })),

  clearExternalChange: (tabId) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, externalChange: null } : tab)),
    })),

  setSending: (tabId, sending, requestId) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, sending, requestId } : tab)),
    })),

  setSaving: (tabId, saving) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, saving } : tab)),
    })),

  patchResponse: (tabId, update) =>
    set((state) => {
      const tabs = state.tabs.map((tab) =>
        tab.id === tabId ? { ...tab, response: update(tab.response) } : tab,
      )
      return { tabs: enforcePreviewBudget(tabs, state.activeTabId) }
    }),

  reset: () => {
    nextScratchNumber = 1
    const tab = newScratchTab()
    set({ tabs: [tab], activeTabId: tab.id })
  },
}))
