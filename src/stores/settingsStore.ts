import { toast } from 'sonner'
import { create } from 'zustand'
import { DEFAULT_SETTINGS, type AppSettings } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { getSettings, saveSettings } from '@/lib/tauri/settings'

interface SettingsState {
  settings: AppSettings
  loaded: boolean
  loading: boolean
  saving: boolean
  load: () => Promise<void>
  save: (settings: AppSettings) => Promise<boolean>
  reset: () => void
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

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,
  loading: false,
  saving: false,

  load: async () => {
    if (get().loading) {
      return
    }
    set({ loading: true })
    try {
      const settings = await getSettings()
      set({ settings, loaded: true, loading: false })
    } catch (error) {
      set({ loading: false, loaded: true })
      showError(error, 'Could not load settings')
    }
  },

  save: async (settings) => {
    set({ saving: true })
    try {
      const saved = await saveSettings(settings)
      set({ settings: saved, saving: false, loaded: true })
      toast.success('Settings saved')
      return true
    } catch (error) {
      set({ saving: false })
      showError(error, 'Could not save settings')
      return false
    }
  },

  reset: () => set({ settings: DEFAULT_SETTINGS, loaded: false, loading: false, saving: false }),
}))
