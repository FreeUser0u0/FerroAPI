import { useCallback } from 'react'
import { toast } from 'sonner'
import { createRequest, loadRequest, saveRequest } from '@/lib/tauri/workspace'
import { IpcError } from '@/lib/tauri/client'
import { folderForSelection } from '@/lib/workspaceTree'
import { useSaveStore } from '@/stores/saveStore'
import { applySavedTab, getActiveTab, replaceTabFromLoad } from '@/stores/tabSession'
import { useTabsStore } from '@/stores/tabsStore'
import { refreshWorkspaceTreeSilently, useWorkspaceStore } from '@/stores/workspaceStore'

function reportError(error: unknown, fallback: string): void {
  if (error instanceof IpcError) {
    toast.error(`${error.code}: ${error.message}`, {
      ...(error.detail ? { description: error.detail } : {}),
    })
    return
  }

  toast.error(fallback)
}

function findTab(tabId: string) {
  return useTabsStore.getState().tabs.find((tab) => tab.id === tabId) ?? null
}

function setSaving(tabId: string, saving: boolean): void {
  useTabsStore.getState().setSaving(tabId, saving)
}

export interface SaveRequestController {
  saveActive: () => Promise<void>
  saveTab: (tabId: string, force?: boolean) => Promise<void>
  reloadTab: (tabId: string) => Promise<void>
  createScratchRequest: (tabId: string, name: string) => Promise<boolean>
  reloadConflict: () => Promise<void>
  overwriteConflict: () => Promise<void>
}

export function useSaveRequest(): SaveRequestController {
  const saveTab = useCallback(async (tabId: string, force = false): Promise<void> => {
    const tab = findTab(tabId)
    if (!tab || !tab.path || !tab.baseHash) {
      toast.error('This request is not linked to a workspace file')
      return
    }

    if (tab.saving) {
      return
    }

    setSaving(tabId, true)

    try {
      const saved = await saveRequest(tab.path, tab.draft, tab.baseHash, force)
      const current = findTab(tabId)
      if (!current) {
        return
      }

      applySavedTab(tabId, saved, tab.draft)
      useSaveStore.getState().closeConflict()
      toast.success(`Saved ${saved.name}`)
      await refreshWorkspaceTreeSilently()
    } catch (error) {
      if (error instanceof IpcError && error.code === 'CONFLICT') {
        useSaveStore.getState().openConflict(tabId)
        return
      }

      reportError(error, 'Could not save the request')
    } finally {
      setSaving(tabId, false)
    }
  }, [])

  const saveActive = useCallback(async (): Promise<void> => {
    const workspace = useWorkspaceStore.getState()
    const tab = getActiveTab()

    if (!workspace.info) {
      toast.error('Open a workspace to save requests')
      return
    }

    if (!tab) {
      return
    }

    if (!tab.path) {
      useSaveStore.getState().openScratchSave(tab.id)
      return
    }

    await saveTab(tab.id)
  }, [saveTab])

  const reloadTab = useCallback(async (tabId: string): Promise<void> => {
    const tab = findTab(tabId)
    if (!tab?.path) {
      return
    }

    try {
      const loaded = await loadRequest(tab.path)
      replaceTabFromLoad(tabId, loaded)
      useSaveStore.getState().closeConflict()
      toast.success(`Reloaded ${loaded.name}`)
    } catch (error) {
      reportError(error, 'Could not reload the request file')
    }
  }, [])

  const createScratchRequest = useCallback(
    async (tabId: string, name: string): Promise<boolean> => {
      const workspace = useWorkspaceStore.getState()
      const tab = findTab(tabId)

      if (!workspace.info) {
        toast.error('Open a workspace to save requests')
        return false
      }

      if (!tab) {
        useSaveStore.getState().closeScratchSave()
        return false
      }

      if (tab.path) {
        useSaveStore.getState().closeScratchSave()
        await saveTab(tab.id)
        return true
      }

      const folder = folderForSelection(workspace.tree?.nodes ?? [], workspace.selectedPath)
      setSaving(tabId, true)

      try {
        const saved = await createRequest(folder, name, tab.draft)
        applySavedTab(tabId, saved, tab.draft)
        useSaveStore.getState().closeScratchSave()
        toast.success(`Created ${saved.name}`)
        await refreshWorkspaceTreeSilently()
        return true
      } catch (error) {
        reportError(error, 'Could not create the request')
        return false
      } finally {
        setSaving(tabId, false)
      }
    },
    [saveTab],
  )

  const reloadConflict = useCallback(async (): Promise<void> => {
    const tabId = useSaveStore.getState().conflictTabId
    if (!tabId) {
      return
    }

    await reloadTab(tabId)
  }, [reloadTab])

  const overwriteConflict = useCallback(async (): Promise<void> => {
    const tabId = useSaveStore.getState().conflictTabId
    if (!tabId) {
      return
    }

    await saveTab(tabId, true)
  }, [saveTab])

  return {
    saveActive,
    saveTab,
    reloadTab,
    createScratchRequest,
    reloadConflict,
    overwriteConflict,
  }
}
