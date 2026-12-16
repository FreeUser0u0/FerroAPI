import { DEFAULT_THEME, isThemeId, THEME_IDS, type ThemeAppearance, type ThemeId } from '@/types'

export interface ThemeSwatches {
  background: string
  surface: string
  border: string
  text: string
  muted: string
  accent: string
  get: string
  post: string
}

export interface ThemeMeta {
  id: ThemeId
  label: string
  appearance: ThemeAppearance
  description: string
  swatches: ThemeSwatches
}

/**
 * Palette metadata for the theme picker. Swatches mirror the token values in
 * `src/index.css` so preview cards render each palette accurately regardless of
 * which theme is currently active on the document.
 */
export const THEME_META: Record<ThemeId, ThemeMeta> = {
  'ferro-dark': {
    id: 'ferro-dark',
    label: 'Ferro Dark',
    appearance: 'dark',
    description: 'Warm amber on graphite.',
    swatches: {
      background: 'oklch(0.16 0.006 265)',
      surface: 'oklch(0.19 0.007 265)',
      border: 'oklch(0.3 0.01 265)',
      text: 'oklch(0.95 0.005 265)',
      muted: 'oklch(0.7 0.01 265)',
      accent: 'oklch(0.74 0.14 55)',
      get: 'oklch(0.78 0.16 155)',
      post: 'oklch(0.8 0.16 75)',
    },
  },
  'ferro-light': {
    id: 'ferro-light',
    label: 'Ferro Light',
    appearance: 'light',
    description: 'Warm paper tones with crisp ink.',
    swatches: {
      background: 'oklch(0.985 0.004 85)',
      surface: 'oklch(0.965 0.006 85)',
      border: 'oklch(0.85 0.012 85)',
      text: 'oklch(0.24 0.015 265)',
      muted: 'oklch(0.43 0.015 265)',
      accent: 'oklch(0.5 0.15 48)',
      get: 'oklch(0.47 0.14 155)',
      post: 'oklch(0.48 0.13 65)',
    },
  },
  dracula: {
    id: 'dracula',
    label: 'Dracula',
    appearance: 'dark',
    description: 'Purple, pink, and green on charcoal.',
    swatches: {
      background: 'oklch(0.288 0.022 277.5)',
      surface: 'oklch(0.255 0.019 280.5)',
      border: 'oklch(0.403 0.032 277.8)',
      text: 'oklch(0.977 0.008 106.5)',
      muted: 'oklch(0.808 0.037 275.2)',
      accent: 'oklch(0.742 0.149 301.9)',
      get: 'oklch(0.871 0.22 148)',
      post: 'oklch(0.834 0.124 66.6)',
    },
  },
  nord: {
    id: 'nord',
    label: 'Nord',
    appearance: 'dark',
    description: 'Arctic blues with frosty accents.',
    swatches: {
      background: 'oklch(0.324 0.023 264.2)',
      surface: 'oklch(0.293 0.02 264.2)',
      border: 'oklch(0.452 0.035 264.1)',
      text: 'oklch(0.951 0.007 260.7)',
      muted: 'oklch(0.806 0.029 263.4)',
      accent: 'oklch(0.775 0.062 217.5)',
      get: 'oklch(0.768 0.075 131.1)',
      post: 'oklch(0.757 0.091 52)',
    },
  },
  'tokyo-night': {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    appearance: 'dark',
    description: 'Neon city lights on deep navy.',
    swatches: {
      background: 'oklch(0.226 0.021 280.5)',
      surface: 'oklch(0.204 0.016 284.9)',
      border: 'oklch(0.387 0.054 273.9)',
      text: 'oklch(0.846 0.061 274.8)',
      muted: 'oklch(0.728 0.061 273.1)',
      accent: 'oklch(0.719 0.132 264.2)',
      get: 'oklch(0.795 0.139 130.1)',
      post: 'oklch(0.784 0.106 75.4)',
    },
  },
  'github-dark': {
    id: 'github-dark',
    label: 'GitHub Dark',
    appearance: 'dark',
    description: 'Familiar GitHub contrast for long sessions.',
    swatches: {
      background: 'oklch(0.176 0.014 258.4)',
      surface: 'oklch(0.22 0.016 256.8)',
      border: 'oklch(0.33 0.015 252.3)',
      text: 'oklch(0.943 0.011 243.7)',
      muted: 'oklch(0.662 0.018 250.9)',
      accent: 'oklch(0.715 0.152 253.3)',
      get: 'oklch(0.772 0.188 145.5)',
      post: 'oklch(0.79 0.139 85.2)',
    },
  },
  'github-light': {
    id: 'github-light',
    label: 'GitHub Light',
    appearance: 'light',
    description: 'Clean GitHub light palette.',
    swatches: {
      background: 'oklch(1 0 89.9)',
      surface: 'oklch(0.978 0.003 247.9)',
      border: 'oklch(0.876 0.012 248)',
      text: 'oklch(0.254 0.011 254)',
      muted: 'oklch(0.495 0.022 250.8)',
      accent: 'oklch(0.54 0.191 257.5)',
      get: 'oklch(0.524 0.14 148)',
      post: 'oklch(0.554 0.117 75)',
    },
  },
  'catppuccin-mocha': {
    id: 'catppuccin-mocha',
    label: 'Catppuccin Mocha',
    appearance: 'dark',
    description: 'Soft pastel tones on a cozy dark base.',
    swatches: {
      background: 'oklch(0.243 0.03 283.9)',
      surface: 'oklch(0.216 0.025 284.1)',
      border: 'oklch(0.404 0.032 280.2)',
      text: 'oklch(0.879 0.043 272.3)',
      muted: 'oklch(0.751 0.04 273.9)',
      accent: 'oklch(0.787 0.119 304.8)',
      get: 'oklch(0.858 0.109 142.7)',
      post: 'oklch(0.824 0.101 52.6)',
    },
  },
}

export const THEMES: readonly ThemeMeta[] = THEME_IDS.map((id) => THEME_META[id])

export function getThemeMeta(id: ThemeId): ThemeMeta {
  return THEME_META[id] ?? THEME_META[DEFAULT_THEME]
}

export function normalizeThemeId(value: unknown): ThemeId {
  return isThemeId(value) ? value : DEFAULT_THEME
}
