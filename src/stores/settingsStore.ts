import { toast } from 'sonner'
import { create } from 'zustand'
import { DEFAULT_SETTINGS, type AppSettings, type MockHost } from '@/types'
import { normalizeThemeId } from '@/lib/themes'
import { IpcError } from '@/lib/tauri/client'
import { getSettings, saveSettings } from '@/lib/tauri/settings'
import { useThemeStore } from '@/stores/themeStore'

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

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Coerce IPC payloads into a complete AppSettings object. Older settings files
 * omit newer fields such as `theme`, and malformed payloads fall back to defaults.
 */
export function normalizeSettings(value: unknown): AppSettings {
  if (typeof value !== 'object' || value === null) {
    return { ...DEFAULT_SETTINGS }
  }

  const raw = value as Record<string, unknown>
  const mockHost: MockHost = raw.mockHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'

  return {
    version: readNumber(raw.version, DEFAULT_SETTINGS.version),
    mockHost,
    mockPort: readNumber(raw.mockPort, DEFAULT_SETTINGS.mockPort),
    loadTestRequests: readNumber(raw.loadTestRequests, DEFAULT_SETTINGS.loadTestRequests),
    loadTestConcurrency: readNumber(raw.loadTestConcurrency, DEFAULT_SETTINGS.loadTestConcurrency),
    loadTestTimeoutMs: readNumber(raw.loadTestTimeoutMs, DEFAULT_SETTINGS.loadTestTimeoutMs),
    theme: normalizeThemeId(raw.theme),
  }
}

export const useSettingsStore = create<SettingsState>()((set, get) => ({
  settings: { ...DEFAULT_SETTINGS },
  loaded: false,
  loading: false,
  saving: false,

  load: async () => {
    if (get().loading) {
      return
    }
    const themeBeforeLoad = useThemeStore.getState().theme
    set({ loading: true })
    try {
      const settings = normalizeSettings(await getSettings())
      set({ settings, loaded: true, loading: false })
      const themeStore = useThemeStore.getState()
      // Do not clobber a live preview if the user changed the theme while loading.
      if (themeStore.theme === themeBeforeLoad) {
        themeStore.setTheme(settings.theme)
      }
    } catch (error) {
      set({ loading: false, loaded: true })
      showError(error, 'Could not load settings')
    }
  },

  save: async (settings) => {
    set({ saving: true })
    try {
      const saved = normalizeSettings(await saveSettings(settings))
      set({ settings: saved, saving: false, loaded: true })
      useThemeStore.getState().setTheme(saved.theme)
      toast.success('Settings saved')
      return true
    } catch (error) {
      set({ saving: false })
      showError(error, 'Could not save settings')
      return false
    }
  },

  reset: () => {
    useThemeStore.getState().reset()
    set({ settings: { ...DEFAULT_SETTINGS }, loaded: false, loading: false, saving: false })
  },
}))
