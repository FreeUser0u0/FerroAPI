import { toast } from 'sonner'
import type { HttpResponseMeta, LoadedRequest, ResponseFailure, SavedRequest } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { readBodyChunk } from '@/lib/tauri/http'
import { loadRequest } from '@/lib/tauri/workspace'
import { isPathInside } from '@/lib/workspaceTree'
import { useRequestStore } from './requestStore'
import { useResponseStore } from './responseStore'
import { disconnectStream } from './streamController'
import { useStreamStore } from './streamStore'
import { useUiStore } from './uiStore'
import {
  cloneRequest,
  isRequestDirty,
  newScratchTab,
  useTabsStore,
  type RequestTab,
} from './tabsStore'

const REQUEST_SUFFIX = '.ferro.json'
/** Matches the bounded preview produced by the HTTP client. */
const RESPONSE_PREVIEW_BYTES = 1024 * 1024

function reportIpcError(error: unknown, fallback: string, appendDetail = false): void {
  if (error instanceof IpcError) {
    const message = `${error.code}: ${error.message}`
    if (appendDetail && error.detail) {
      toast.error(message, { description: error.detail })
    } else {
      toast.error(message)
    }
  } else {
    toast.error(fallback)
  }
}

function getTab(tabId: string): RequestTab | null {
  return useTabsStore.getState().tabs.find((tab) => tab.id === tabId) ?? null
}

function syncFacade(tab: RequestTab): void {
  useRequestStore.setState({
    draft: cloneRequest(tab.draft),
    baseline: cloneRequest(tab.baseline),
    dirty: tab.dirty,
    sending: tab.sending,
    requestId: tab.requestId,
  })
  useResponseStore.setState(tab.response)
}

function syncActiveResponse(tabId: string): void {
  if (useTabsStore.getState().activeTabId !== tabId) {
    return
  }

  const tab = getTab(tabId)
  if (tab) {
    useResponseStore.setState(tab.response)
  }
}

function closeTabStream(tabId: string): void {
  if (!useStreamStore.getState().byTab[tabId]) {
    return
  }

  void disconnectStream(tabId).finally(() => {
    useStreamStore.getState().remove(tabId)
  })
}

export function getActiveTab(): RequestTab | null {
  const state = useTabsStore.getState()
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? null
}

function requestNameFromPath(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1)
  return base.endsWith(REQUEST_SUFFIX) ? base.slice(0, -REQUEST_SUFFIX.length) : base
}

/**
 * Moves open file tabs after a rename or move so they keep pointing at the
 * same request on disk. Paths under `from` are rebased onto `to`.
 */
export function remapOpenTabs(from: string, to: string): void {
  const state = useTabsStore.getState()
  let changed = false

  const tabs = state.tabs.map((tab) => {
    if (!tab.path || !isPathInside(from, tab.path)) {
      return tab
    }

    const suffix = tab.path.slice(from.length)
    const path = `${to}${suffix}`
    changed = true
    return { ...tab, path, name: requestNameFromPath(path) }
  })

  if (changed) {
    useTabsStore.setState({ tabs })
  }
}

/** Reload a response preview that was evicted from the frontend cache. */
export async function reloadTabPreview(tabId: string): Promise<boolean> {
  const tab = getTab(tabId)
  const meta = tab?.response.meta
  if (!meta || meta.body.kind !== 'text') {
    return false
  }

  try {
    const length = Math.max(1, Math.min(meta.body.totalBytes, RESPONSE_PREVIEW_BYTES))
    const chunk = await readBodyChunk(meta.requestId, 0, length)
    useTabsStore.getState().patchResponse(tabId, (response) =>
      response.meta
        ? {
            ...response,
            bodyEvicted: false,
            updatedAt: Date.now(),
            meta: {
              ...response.meta,
              body: { ...response.meta.body, preview: chunk.data },
            },
          }
        : response,
    )
    syncActiveResponse(tabId)
    return true
  } catch (error) {
    reportIpcError(error, 'Could not reload the response preview')
    return false
  }
}

/** Switches the active tab and mirrors its draft into the request store facade. */
export function activateTab(tabId: string): void {
  const state = useTabsStore.getState()
  const tab = state.tabs.find((candidate) => candidate.id === tabId)
  if (!tab) {
    return
  }

  const changed = state.activeTabId !== tabId
  if (changed) {
    useTabsStore.setState({ activeTabId: tabId })
  }

  useUiStore.getState().setActiveTabId(tabId)

  if (changed) {
    syncFacade(tab)
  }
}

export function addScratchTab(): string {
  const tab = useTabsStore.getState().appendScratchTab()
  activateTab(tab.id)
  return tab.id
}

export function openLoadedRequest(loaded: LoadedRequest): string {
  const state = useTabsStore.getState()
  const existing = state.tabs.find((tab) => tab.path === loaded.path)

  if (existing) {
    activateTab(existing.id)
    return existing.id
  }

  const tab = state.appendFileTab(loaded)
  activateTab(tab.id)
  return tab.id
}

const openingPaths = new Set<string>()

/** Loads a request file into a tab, or focuses the existing tab. */
export async function openRequestPath(path: string): Promise<string | null> {
  const existing = useTabsStore.getState().tabs.find((tab) => tab.path === path)
  if (existing) {
    activateTab(existing.id)
    return existing.id
  }

  if (openingPaths.has(path)) {
    return null
  }

  openingPaths.add(path)
  try {
    const loaded = await loadRequest(path)
    return openLoadedRequest(loaded)
  } catch (error) {
    reportIpcError(error, 'Could not load the request file')
    return null
  } finally {
    openingPaths.delete(path)
  }
}

export function closeTab(tabId: string): void {
  const state = useTabsStore.getState()
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index === -1) {
    return
  }

  const wasActive = state.activeTabId === tabId
  let remaining = state.tabs.filter((tab) => tab.id !== tabId)

  closeTabStream(tabId)

  if (remaining.length === 0) {
    remaining = [newScratchTab()]
  }

  let nextActiveId = state.activeTabId
  if (wasActive) {
    const nextIndex = Math.min(index, remaining.length - 1)
    nextActiveId = remaining[nextIndex]?.id ?? remaining[0]?.id ?? ''
  }

  useTabsStore.setState({ tabs: remaining, activeTabId: nextActiveId })

  if (wasActive) {
    const nextTab = remaining.find((tab) => tab.id === nextActiveId)
    if (nextTab) {
      useUiStore.getState().setActiveTabId(nextTab.id)
      syncFacade(nextTab)
    }
  }
}

/** True when a tab backed by a workspace file has unsaved changes. */
export function hasDirtyFileTabs(): boolean {
  return useTabsStore.getState().tabs.some((tab) => tab.path !== null && tab.dirty)
}

/**
 * Drops every file tab when its workspace closes. File tabs hold
 * workspace-relative paths, so they must never outlive their workspace.
 * Scratch drafts are kept, and at least one scratch tab always remains.
 */
export function closeWorkspaceFileTabs(): void {
  const state = useTabsStore.getState()
  const hasFileTabs = state.tabs.some((tab) => tab.path !== null)
  if (!hasFileTabs) {
    return
  }

  const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId)
  const activeRemoved = activeTab ? activeTab.path !== null : false
  let remaining = state.tabs.filter((tab) => tab.path === null)

  for (const removed of state.tabs.filter((tab) => tab.path !== null)) {
    closeTabStream(removed.id)
  }

  if (remaining.length === 0) {
    remaining = [newScratchTab()]
  }

  const nextActiveId = activeRemoved
    ? (remaining[0]?.id ?? '')
    : remaining.some((tab) => tab.id === state.activeTabId)
      ? state.activeTabId
      : (remaining[0]?.id ?? '')

  useTabsStore.setState({ tabs: remaining, activeTabId: nextActiveId })

  if (activeRemoved || nextActiveId !== state.activeTabId) {
    const nextTab = remaining.find((tab) => tab.id === nextActiveId)
    if (nextTab) {
      useUiStore.getState().setActiveTabId(nextTab.id)
      syncFacade(nextTab)
    }
  }
}

/** Closes every tab under a deleted file or folder path. */
export function closeTabsUnderPath(path: string): void {
  const state = useTabsStore.getState()
  const isUnderPath = (tab: RequestTab): boolean =>
    tab.path !== null && isPathInside(path, tab.path)
  if (!state.tabs.some(isUnderPath)) {
    return
  }

  const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId)
  const activeRemoved = activeTab ? isUnderPath(activeTab) : false
  let remaining = state.tabs.filter((tab) => !isUnderPath(tab))

  for (const removed of state.tabs.filter(isUnderPath)) {
    closeTabStream(removed.id)
  }

  if (remaining.length === 0) {
    remaining = [newScratchTab()]
  }

  const nextActiveId = activeRemoved ? (remaining[0]?.id ?? '') : state.activeTabId
  useTabsStore.setState({ tabs: remaining, activeTabId: nextActiveId })

  if (activeRemoved) {
    const nextTab = remaining.find((tab) => tab.id === nextActiveId)
    if (nextTab) {
      useUiStore.getState().setActiveTabId(nextTab.id)
      syncFacade(nextTab)
    }
  }
}

export function replaceTabFromLoad(tabId: string, loaded: LoadedRequest): RequestTab | null {
  const updated = useTabsStore.getState().replaceFromLoad(tabId, loaded)
  if (updated && useTabsStore.getState().activeTabId === tabId) {
    syncFacade(updated)
  }
  return updated
}

export function applySavedTab(
  tabId: string,
  saved: SavedRequest,
  savedDraft: LoadedRequest['request'],
): RequestTab | null {
  const updated = useTabsStore.getState().applySaved(tabId, saved, savedDraft)
  if (updated && useTabsStore.getState().activeTabId === tabId) {
    useRequestStore.setState({
      baseline: cloneRequest(savedDraft),
      dirty: isRequestDirty(useRequestStore.getState().draft, savedDraft),
    })
  }
  return updated
}

/** Clears sending state for a tab even when the user switched away mid-flight. */
export function finishTabSend(tabId: string): void {
  const tab = getTab(tabId)
  if (!tab) {
    return
  }

  useTabsStore.getState().setSending(tabId, false, null)
  if (useTabsStore.getState().activeTabId === tabId) {
    useRequestStore.setState({ sending: false, requestId: null })
  }
}

/** Start a new response for a specific tab without losing other tabs' results. */
export function beginTabResponse(tabId: string): void {
  useTabsStore.getState().patchResponse(tabId, (response) => ({
    ...response,
    meta: null,
    loading: true,
    error: null,
    activeTab: 'body',
    viewMode: 'pretty',
    bodyEvicted: false,
    updatedAt: Date.now(),
  }))
  syncActiveResponse(tabId)
}

export function succeedTabResponse(tabId: string, meta: HttpResponseMeta): void {
  useTabsStore.getState().patchResponse(tabId, (response) => ({
    ...response,
    meta,
    loading: false,
    error: null,
    bodyEvicted: false,
    updatedAt: Date.now(),
  }))
  syncActiveResponse(tabId)
}

export function failTabResponse(tabId: string, error: ResponseFailure): void {
  useTabsStore.getState().patchResponse(tabId, (response) => ({
    ...response,
    meta: null,
    loading: false,
    error,
    bodyEvicted: false,
    updatedAt: Date.now(),
  }))
  syncActiveResponse(tabId)
}

function matchesChangedPath(changedPaths: readonly string[], tabPath: string): boolean {
  return changedPaths.some((changedPath) => isPathInside(changedPath, tabPath))
}

/**
 * Reloads open file tabs touched by the watcher. Clean tabs are replaced
 * silently; dirty tabs keep their draft and get a banner instead.
 */
export async function reconcileExternalChanges(changedPaths: readonly string[]): Promise<void> {
  if (changedPaths.length === 0) {
    return
  }

  const candidates = useTabsStore
    .getState()
    .tabs.filter((tab) => tab.path !== null && matchesChangedPath(changedPaths, tab.path))

  for (const candidate of candidates) {
    const path = candidate.path
    if (!path) {
      continue
    }

    try {
      const loaded = await loadRequest(path)
      const current = getTab(candidate.id)
      if (!current) {
        continue
      }

      if (current.baseHash === loaded.hash) {
        if (current.externalChange) {
          useTabsStore.getState().clearExternalChange(current.id)
        }
        continue
      }

      if (current.dirty) {
        useTabsStore.getState().setExternalChange(current.id, 'modified')
      } else {
        replaceTabFromLoad(current.id, loaded)
      }
    } catch (error) {
      if (
        error instanceof IpcError &&
        (error.code === 'NOT_FOUND' || error.code === 'PATH_NOT_ALLOWED')
      ) {
        const current = getTab(candidate.id)
        if (current) {
          useTabsStore.getState().setExternalChange(current.id, 'deleted')
        }
      }
    }
  }
}
