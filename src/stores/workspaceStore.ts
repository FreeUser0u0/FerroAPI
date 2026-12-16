import { open as openDialog } from '@tauri-apps/plugin-dialog'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { toast } from 'sonner'
import { create } from 'zustand'
import type {
  CreatedFolder,
  EntryChange,
  RequestFile,
  SavedRequest,
  WorkspaceInfo,
  WorkspaceTree,
} from '@/types'
import { IpcError } from '@/lib/tauri/client'
import {
  closeWorkspace,
  createFolder as createFolderCommand,
  createRequest as createRequestCommand,
  deleteEntry as deleteEntryCommand,
  duplicateEntry as duplicateEntryCommand,
  getWorkspaceTree,
  moveEntry as moveEntryCommand,
  onWorkspaceChanged,
  openWorkspace,
  renameEntry as renameEntryCommand,
  restoreWorkspace,
} from '@/lib/tauri/workspace'
import { findParentPath, folderForSelection, isPathInside } from '@/lib/workspaceTree'
import {
  closeTabsUnderPath,
  closeWorkspaceFileTabs,
  hasDirtyFileTabs,
  reconcileExternalChanges,
  remapOpenTabs,
} from './tabSession'
import { closeAllStreamConnections } from './streamController'
import { useSaveStore } from './saveStore'

const SHOW_EMPTY_FOLDERS_KEY = 'ferroapi.workspace.showEmptyFolders'

function readShowEmptyFolders(): boolean {
  try {
    return localStorage.getItem(SHOW_EMPTY_FOLDERS_KEY) === 'true'
  } catch {
    return false
  }
}

function persistShowEmptyFolders(show: boolean): void {
  try {
    localStorage.setItem(SHOW_EMPTY_FOLDERS_KEY, String(show))
  } catch {
    // Persistence is best effort; the preference still applies for this session.
  }
}

interface WorkspaceState {
  info: WorkspaceInfo | null
  tree: WorkspaceTree | null
  loading: boolean
  error: string | null
  selectedPath: string | null
  showEmptyFolders: boolean
  open: () => Promise<void>
  restore: () => Promise<void>
  refresh: () => Promise<void>
  close: () => Promise<void>
  createFolder: (name: string) => Promise<CreatedFolder | null>
  createRequest: (name: string, request: RequestFile) => Promise<SavedRequest | null>
  rename: (path: string, name: string) => Promise<EntryChange | null>
  duplicate: (path: string, name?: string) => Promise<EntryChange | null>
  move: (path: string, destination: string) => Promise<EntryChange | null>
  setShowEmptyFolders: (show: boolean) => Promise<void>
  delete: (path: string) => Promise<boolean>
  select: (path: string | null) => void
  reset: () => void
}

let unlisten: UnlistenFn | null = null
let watcherGeneration = 0
let changeTimer: ReturnType<typeof setTimeout> | null = null
let changesRunning = false
const pendingPaths = new Set<string>()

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

function stopWatcher(): void {
  watcherGeneration += 1

  if (unlisten) {
    unlisten()
    unlisten = null
  }

  if (changeTimer) {
    clearTimeout(changeTimer)
    changeTimer = null
  }

  pendingPaths.clear()
}

async function startWatcher(): Promise<void> {
  stopWatcher()
  const generation = watcherGeneration

  try {
    const stop = await onWorkspaceChanged((event) => {
      if (generation !== watcherGeneration) {
        return
      }

      queueWorkspaceChange(event.paths)
    })

    if (generation !== watcherGeneration) {
      stop()
      return
    }

    unlisten = stop
  } catch {
    if (generation === watcherGeneration) {
      useWorkspaceStore.setState({
        error: 'Live file watching is unavailable. Use Refresh to update the tree.',
      })
    }
  }
}

function queueWorkspaceChange(paths: readonly string[]): void {
  for (const path of paths) {
    if (path) {
      pendingPaths.add(path)
    }
  }

  if (changeTimer) {
    return
  }

  changeTimer = setTimeout(() => {
    changeTimer = null
    void processWorkspaceChanges()
  }, 250)
}

async function processWorkspaceChanges(): Promise<void> {
  if (changesRunning) {
    return
  }

  changesRunning = true

  try {
    while (pendingPaths.size > 0) {
      const batch = [...pendingPaths]
      pendingPaths.clear()
      const root = useWorkspaceStore.getState().info?.root

      if (!root) {
        return
      }

      // One tree scan per coalesced batch; failures keep the previous tree.
      try {
        const tree = await getWorkspaceTree(useWorkspaceStore.getState().showEmptyFolders)
        if (useWorkspaceStore.getState().info?.root === root) {
          useWorkspaceStore.setState({ tree })
        }
      } catch {
        // The next event or a manual refresh retries.
      }

      if (useWorkspaceStore.getState().info?.root !== root) {
        return
      }

      await reconcileExternalChanges(batch)
    }
  } finally {
    changesRunning = false
  }
}

/** Refreshes the tree without toggling the loading state; used after mutations. */
export async function refreshWorkspaceTreeSilently(): Promise<void> {
  const root = useWorkspaceStore.getState().info?.root
  if (!root) {
    return
  }

  try {
    const tree = await getWorkspaceTree(useWorkspaceStore.getState().showEmptyFolders)
    if (useWorkspaceStore.getState().info?.root === root) {
      useWorkspaceStore.setState({ tree })
    }
  } catch {
    // Keep the current tree; the side effect already happened on disk.
  }
}

/** Moves open tabs and the selection along with a renamed or moved entry. */
function remapEntry(change: EntryChange): void {
  if (change.from === change.to) {
    return
  }

  remapOpenTabs(change.from, change.to)
  const selected = useWorkspaceStore.getState().selectedPath
  if (selected && isPathInside(change.from, selected)) {
    useWorkspaceStore.setState({
      selectedPath: `${change.to}${selected.slice(change.from.length)}`,
    })
  }
}

export const useWorkspaceStore = create<WorkspaceState>()((set, get) => ({
  info: null,
  tree: null,
  loading: false,
  error: null,
  selectedPath: null,
  showEmptyFolders: readShowEmptyFolders(),

  open: async () => {
    if (get().loading) {
      return
    }

    let path: string | null = null

    try {
      const selection = await openDialog({
        directory: true,
        multiple: false,
        title: 'Open workspace folder',
      })
      path = typeof selection === 'string' ? selection : null
    } catch (error) {
      set({ error: describeError(error, 'Could not open the folder picker') })
      showError(error, 'Could not open the folder picker')
      return
    }

    if (!path) {
      return
    }

    stopWatcher()
    set({ loading: true, error: null })

    let info: WorkspaceInfo
    try {
      info = await openWorkspace(path)
    } catch (error) {
      set({
        info: null,
        tree: null,
        selectedPath: null,
        loading: false,
        error: describeError(error, 'Could not open the workspace'),
      })
      showError(error, 'Could not open the workspace')
      return
    }

    set({ info, tree: null, selectedPath: null })
    await startWatcher()

    try {
      const tree = await getWorkspaceTree(get().showEmptyFolders)
      if (get().info?.root === info.root) {
        set({ tree })
      }
    } catch (error) {
      if (get().info?.root === info.root) {
        set({ error: describeError(error, 'Could not read the workspace tree') })
        showError(error, 'Could not read the workspace tree')
      }
    } finally {
      set({ loading: false })
    }
  },

  restore: async () => {
    if (get().loading) {
      return
    }

    set({ loading: true, error: null })

    try {
      const info = await restoreWorkspace()
      if (!info) {
        set({ loading: false })
        return
      }

      set({ info })
      await startWatcher()

      try {
        const tree = await getWorkspaceTree(get().showEmptyFolders)
        if (get().info?.root === info.root) {
          set({ tree })
        }
      } catch (error) {
        if (get().info?.root === info.root) {
          set({ error: describeError(error, 'Could not read the workspace tree') })
        }
      }
    } catch (error) {
      set({ error: describeError(error, 'Could not restore the workspace') })
    } finally {
      set({ loading: false })
    }
  },

  refresh: async () => {
    const root = get().info?.root
    if (!root) {
      return
    }

    set({ loading: true, error: null })

    try {
      const tree = await getWorkspaceTree(get().showEmptyFolders)
      if (get().info?.root === root) {
        set({ tree })
      }
    } catch (error) {
      if (get().info?.root === root) {
        set({ error: describeError(error, 'Could not refresh the workspace tree') })
        showError(error, 'Could not refresh the workspace tree')
      }
    } finally {
      set({ loading: false })
    }
  },

  close: async () => {
    if (!get().info) {
      return
    }

    // File tabs hold workspace-relative paths and must never outlive the workspace.
    if (hasDirtyFileTabs()) {
      toast.error('Save or close unsaved file tabs before closing the workspace')
      return
    }

    stopWatcher()

    try {
      await closeWorkspace()
    } catch (error) {
      showError(error, 'Could not close the workspace')
    }

    closeWorkspaceFileTabs()
    await closeAllStreamConnections()
    useSaveStore.getState().reset()
    set({ info: null, tree: null, selectedPath: null, loading: false, error: null })
  },

  createFolder: async (name) => {
    const state = get()
    if (!state.info) {
      return null
    }

    const parent = folderForSelection(state.tree?.nodes ?? [], state.selectedPath)

    try {
      const folder = await createFolderCommand(parent, name)
      await refreshWorkspaceTreeSilently()
      set({ selectedPath: folder.path, error: null })
      return folder
    } catch (error) {
      set({ error: describeError(error, 'Could not create the folder') })
      showError(error, 'Could not create the folder')
      return null
    }
  },

  createRequest: async (name, request) => {
    const state = get()
    if (!state.info) {
      return null
    }

    const folder = folderForSelection(state.tree?.nodes ?? [], state.selectedPath)

    try {
      const saved = await createRequestCommand(folder, name, request)
      await refreshWorkspaceTreeSilently()
      set({ error: null })
      return saved
    } catch (error) {
      set({ error: describeError(error, 'Could not create the request') })
      showError(error, 'Could not create the request')
      return null
    }
  },

  rename: async (path, name) => {
    if (!get().info) {
      return null
    }

    try {
      const change = await renameEntryCommand(path, name)
      remapEntry(change)
      await refreshWorkspaceTreeSilently()
      set({ error: null })
      return change
    } catch (error) {
      set({ error: describeError(error, 'Could not rename the entry') })
      showError(error, 'Could not rename the entry')
      return null
    }
  },

  duplicate: async (path, name) => {
    if (!get().info) {
      return null
    }

    try {
      const change = await duplicateEntryCommand(path, name)
      await refreshWorkspaceTreeSilently()
      set({ error: null, selectedPath: change.to })
      return change
    } catch (error) {
      set({ error: describeError(error, 'Could not duplicate the entry') })
      showError(error, 'Could not duplicate the entry')
      return null
    }
  },

  move: async (path, destination) => {
    if (!get().info) {
      return null
    }

    try {
      const change = await moveEntryCommand(path, destination)
      remapEntry(change)
      await refreshWorkspaceTreeSilently()
      set({ error: null })
      return change
    } catch (error) {
      set({ error: describeError(error, 'Could not move the entry') })
      showError(error, 'Could not move the entry')
      return null
    }
  },

  setShowEmptyFolders: async (show) => {
    set({ showEmptyFolders: show })
    persistShowEmptyFolders(show)
    await refreshWorkspaceTreeSilently()
  },

  delete: async (path) => {
    const state = get()
    if (!state.info) {
      return false
    }

    try {
      await deleteEntryCommand(path)
    } catch (error) {
      set({ error: describeError(error, 'Could not delete the entry') })
      showError(error, 'Could not delete the entry')
      return false
    }

    const parent = state.tree ? findParentPath(state.tree.nodes, path) : null
    closeTabsUnderPath(path)

    if (state.selectedPath && isPathInside(path, state.selectedPath)) {
      set({ selectedPath: parent })
    }

    await refreshWorkspaceTreeSilently()
    set({ error: null })
    return true
  },

  select: (selectedPath) => set({ selectedPath }),

  reset: () => {
    stopWatcher()
    set({ info: null, tree: null, loading: false, error: null, selectedPath: null })
  },
}))
