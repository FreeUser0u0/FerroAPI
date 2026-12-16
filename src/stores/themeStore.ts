import { create } from 'zustand'
import { getThemeMeta, normalizeThemeId } from '@/lib/themes'
import { DEFAULT_THEME, type ThemeAppearance, type ThemeId } from '@/types'

interface ThemeState {
  theme: ThemeId
  mode: ThemeAppearance
  setTheme: (theme: ThemeId) => void
  reset: () => void
}

function applyTheme(theme: ThemeId): ThemeAppearance {
  const meta = getThemeMeta(theme)
  const root = document.documentElement
  root.dataset.theme = meta.id
  root.classList.toggle('dark', meta.appearance === 'dark')
  root.style.colorScheme = meta.appearance
  return meta.appearance
}

export const useThemeStore = create<ThemeState>()((set) => ({
  theme: DEFAULT_THEME,
  mode: getThemeMeta(DEFAULT_THEME).appearance,

  setTheme: (theme) => {
    const normalized = normalizeThemeId(theme)
    const mode = applyTheme(normalized)
    set({ theme: normalized, mode })
  },

  reset: () => {
    const mode = applyTheme(DEFAULT_THEME)
    set({ theme: DEFAULT_THEME, mode })
  },
}))
