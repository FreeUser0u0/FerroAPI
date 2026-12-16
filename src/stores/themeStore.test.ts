import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settingsStore'
import { useThemeStore } from '@/stores/themeStore'
import { DEFAULT_SETTINGS, type AppSettings } from '@/types'

const { getSettingsMock, saveSettingsMock, toastMock } = vi.hoisted(() => ({
  getSettingsMock: vi.fn(),
  saveSettingsMock: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/tauri/settings', () => ({
  getSettings: getSettingsMock,
  saveSettings: saveSettingsMock,
}))

describe('theme store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.className = ''
    document.documentElement.style.colorScheme = ''
    useThemeStore.getState().reset()
  })

  it('defaults to Ferro Dark and applies it to the document', () => {
    expect(useThemeStore.getState()).toMatchObject({ theme: 'ferro-dark', mode: 'dark' })
    expect(document.documentElement.dataset.theme).toBe('ferro-dark')
    expect(document.documentElement).toHaveClass('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
  })

  it('applies theme attributes and updates the appearance mode', () => {
    useThemeStore.getState().setTheme('github-light')

    expect(useThemeStore.getState()).toMatchObject({ theme: 'github-light', mode: 'light' })
    expect(document.documentElement.dataset.theme).toBe('github-light')
    expect(document.documentElement).not.toHaveClass('dark')
    expect(document.documentElement.style.colorScheme).toBe('light')

    useThemeStore.getState().setTheme('dracula')

    expect(useThemeStore.getState()).toMatchObject({ theme: 'dracula', mode: 'dark' })
    expect(document.documentElement.dataset.theme).toBe('dracula')
    expect(document.documentElement).toHaveClass('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
  })

  it('falls back to the default theme for an unknown theme id', () => {
    useThemeStore.getState().setTheme('nord')
    useThemeStore.getState().setTheme('solarized' as never)

    expect(useThemeStore.getState()).toMatchObject({ theme: 'ferro-dark', mode: 'dark' })
    expect(document.documentElement.dataset.theme).toBe('ferro-dark')
  })
})

describe('settings theme persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.getState().reset()
  })

  it('normalizes legacy payloads missing a theme and applies the default theme', async () => {
    useThemeStore.getState().setTheme('nord')
    getSettingsMock.mockResolvedValue({
      version: 1,
      mockHost: '127.0.0.1',
      mockPort: 9090,
      loadTestRequests: 250,
      loadTestConcurrency: 5,
      loadTestTimeoutMs: 12000,
    })

    await useSettingsStore.getState().load()

    const state = useSettingsStore.getState()
    expect(state.loaded).toBe(true)
    expect(state.settings).toMatchObject({
      mockPort: 9090,
      loadTestRequests: 250,
      theme: 'ferro-dark',
    })
    expect(useThemeStore.getState().theme).toBe('ferro-dark')
    expect(document.documentElement.dataset.theme).toBe('ferro-dark')
  })

  it('applies the persisted theme after loading settings', async () => {
    getSettingsMock.mockResolvedValue({ ...DEFAULT_SETTINGS, theme: 'tokyo-night' })

    await useSettingsStore.getState().load()

    expect(useSettingsStore.getState().settings.theme).toBe('tokyo-night')
    expect(useThemeStore.getState()).toMatchObject({ theme: 'tokyo-night', mode: 'dark' })
    expect(document.documentElement.dataset.theme).toBe('tokyo-night')
    expect(document.documentElement).toHaveClass('dark')
  })

  it('applies the saved theme after saving and reports success', async () => {
    const next: AppSettings = { ...DEFAULT_SETTINGS, mockPort: 9001, theme: 'ferro-light' }
    saveSettingsMock.mockResolvedValue(next)

    const saved = await useSettingsStore.getState().save(next)

    expect(saved).toBe(true)
    expect(saveSettingsMock).toHaveBeenCalledWith(next)
    expect(useSettingsStore.getState().settings).toMatchObject({
      mockPort: 9001,
      theme: 'ferro-light',
    })
    expect(useThemeStore.getState()).toMatchObject({ theme: 'ferro-light', mode: 'light' })
    expect(document.documentElement.dataset.theme).toBe('ferro-light')
    expect(document.documentElement).not.toHaveClass('dark')
    expect(document.documentElement.style.colorScheme).toBe('light')
    expect(toastMock.success).toHaveBeenCalledWith('Settings saved')
  })

  it('does not overwrite a live theme preview when a settings load finishes', async () => {
    let resolveSettings: (value: AppSettings) => void = () => undefined
    getSettingsMock.mockReturnValue(
      new Promise<AppSettings>((resolve) => {
        resolveSettings = resolve
      }),
    )

    const loadPromise = useSettingsStore.getState().load()
    useThemeStore.getState().setTheme('dracula')
    resolveSettings({ ...DEFAULT_SETTINGS, theme: 'nord' })
    await loadPromise

    expect(useSettingsStore.getState().settings.theme).toBe('nord')
    expect(useThemeStore.getState().theme).toBe('dracula')
    expect(document.documentElement.dataset.theme).toBe('dracula')
  })

  it('keeps the current theme and reports an error when loading fails', async () => {
    useThemeStore.getState().setTheme('nord')
    getSettingsMock.mockRejectedValue(new Error('settings unavailable'))

    await useSettingsStore.getState().load()

    expect(useSettingsStore.getState().loaded).toBe(true)
    expect(useThemeStore.getState().theme).toBe('nord')
    expect(toastMock.error).toHaveBeenCalledWith('Could not load settings')
  })

  it('resets the active theme together with settings', () => {
    useThemeStore.getState().setTheme('github-light')

    useSettingsStore.getState().reset()

    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS)
    expect(useThemeStore.getState()).toMatchObject({ theme: 'ferro-dark', mode: 'dark' })
    expect(document.documentElement.dataset.theme).toBe('ferro-dark')
    expect(document.documentElement).toHaveClass('dark')
  })
})
