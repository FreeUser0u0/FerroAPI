export const THEME_IDS = [
  'ferro-dark',
  'ferro-light',
  'dracula',
  'nord',
  'tokyo-night',
  'github-dark',
  'github-light',
  'catppuccin-mocha',
] as const

export type ThemeId = (typeof THEME_IDS)[number]
export type ThemeAppearance = 'dark' | 'light'
export type MockHost = '127.0.0.1' | '0.0.0.0'

export interface AppSettings {
  version: number
  mockHost: MockHost
  mockPort: number
  loadTestRequests: number
  loadTestConcurrency: number
  loadTestTimeoutMs: number
  theme: ThemeId
}

export const DEFAULT_THEME: ThemeId = 'ferro-dark'

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  mockHost: '127.0.0.1',
  mockPort: 8787,
  loadTestRequests: 100,
  loadTestConcurrency: 10,
  loadTestTimeoutMs: 30000,
  theme: DEFAULT_THEME,
}

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value)
}
