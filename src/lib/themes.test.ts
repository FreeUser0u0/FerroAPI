/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getThemeMeta, normalizeThemeId, THEME_META, THEMES } from '@/lib/themes'
import { DEFAULT_THEME, THEME_IDS } from '@/types'

const indexCss = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

const REQUIRED_TOKENS = [
  'surface-0',
  'surface-1',
  'surface-2',
  'border-subtle',
  'text-primary',
  'text-muted',
  'accent',
  'accent-foreground',
  'selection',
  'active-line',
  'active-line-gutter',
  'method-get',
  'method-post',
  'method-put',
  'method-patch',
  'method-delete',
  'method-head',
  'method-options',
  'status-success',
  'status-redirect',
  'status-warning',
  'status-danger',
  'status-neutral',
  'syntax-property',
  'syntax-string',
  'syntax-number',
  'syntax-keyword',
  'syntax-tag',
  'syntax-function',
  'syntax-type',
  'syntax-comment',
  'syntax-punctuation',
] as const

describe('theme catalog', () => {
  it('defines metadata for every theme id in a stable order', () => {
    expect(THEMES.map((theme) => theme.id)).toEqual([...THEME_IDS])
    expect(new Set(THEMES.map((theme) => theme.label)).size).toBe(THEME_IDS.length)

    for (const theme of THEMES) {
      expect(theme).toBe(THEME_META[theme.id])
      expect(theme.description.length).toBeGreaterThan(0)
      expect(['dark', 'light']).toContain(theme.appearance)
      for (const swatch of Object.values(theme.swatches)) {
        expect(swatch.length).toBeGreaterThan(0)
      }
    }
  })

  it('includes both light and dark appearances', () => {
    const appearances = new Set(THEME_IDS.map((id) => getThemeMeta(id).appearance))
    expect(appearances).toEqual(new Set(['dark', 'light']))
  })

  it('normalizes unknown theme ids to the default theme', () => {
    expect(normalizeThemeId('nord')).toBe('nord')
    expect(normalizeThemeId('solarized')).toBe(DEFAULT_THEME)
    expect(normalizeThemeId(undefined)).toBe(DEFAULT_THEME)
  })

  it('defines a complete [data-theme] token block for every theme', () => {
    for (const id of THEME_IDS) {
      const block = new RegExp(`\\[data-theme='${id}'\\]\\s*\\{([^}]*)\\}`).exec(indexCss)?.[1]
      expect(block, `missing CSS block for ${id}`).toBeTruthy()
      for (const token of REQUIRED_TOKENS) {
        expect(block, `${id} is missing --color-${token}`).toContain(`--color-${token}:`)
      }
    }
  })
})
