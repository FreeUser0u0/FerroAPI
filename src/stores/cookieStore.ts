import { create } from 'zustand'
import type { CookieEntry, CookieList } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { clearCookies, deleteCookie, listCookies } from '@/lib/tauri/cookies'

export interface CookieIdentity {
  domain: string
  name: string
  path: string
}

interface CookieState {
  cookies: CookieEntry[]
  total: number
  loading: boolean
  error: string | null
  /** True once a list request has completed at least once. */
  loaded: boolean
  refresh: () => Promise<void>
  remove: (cookie: CookieIdentity) => Promise<boolean>
  clear: () => Promise<boolean>
  reset: () => void
}

let requestSequence = 0

function describeError(error: unknown, fallback: string): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : fallback
}

function isBoundedText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
}

function isCookieEntry(value: unknown): value is CookieEntry {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as Partial<CookieEntry>
  return (
    isBoundedText(candidate.name, 256) &&
    isBoundedText(candidate.domain, 512) &&
    isBoundedText(candidate.path, 512) &&
    typeof candidate.secure === 'boolean' &&
    typeof candidate.httpOnly === 'boolean' &&
    typeof candidate.session === 'boolean' &&
    (candidate.expiresAt === null ||
      (typeof candidate.expiresAt === 'number' && Number.isFinite(candidate.expiresAt))) &&
    typeof candidate.value === 'string'
  )
}

function readCookieList(result: unknown): CookieList | null {
  if (typeof result !== 'object' || result === null) {
    return null
  }

  const candidate = result as Partial<CookieList>
  if (!Array.isArray(candidate.cookies)) {
    return null
  }

  const cookies = candidate.cookies.filter(isCookieEntry)
  const total =
    typeof candidate.total === 'number' &&
    Number.isInteger(candidate.total) &&
    candidate.total >= cookies.length
      ? candidate.total
      : cookies.length

  return { cookies, total }
}

export const useCookieStore = create<CookieState>()((set) => ({
  cookies: [],
  total: 0,
  loading: false,
  error: null,
  loaded: false,

  refresh: async () => {
    requestSequence += 1
    const sequence = requestSequence
    set({ loading: true, error: null })

    try {
      const result = readCookieList(await listCookies())
      if (sequence !== requestSequence) {
        return
      }

      if (!result) {
        set({
          loading: false,
          loaded: true,
          error: 'The Rust core returned an unexpected cookie list.',
        })
        return
      }

      set({
        cookies: result.cookies,
        total: result.total,
        loading: false,
        loaded: true,
        error: null,
      })
    } catch (error) {
      if (sequence !== requestSequence) {
        return
      }

      set({
        loading: false,
        loaded: true,
        error: describeError(error, 'Could not read the cookie jar'),
      })
    }
  },

  remove: async (cookie) => {
    try {
      await deleteCookie(cookie.domain, cookie.name, cookie.path)
      await useCookieStore.getState().refresh()
      return true
    } catch (error) {
      set({ error: describeError(error, 'Could not delete the cookie') })
      return false
    }
  },

  clear: async () => {
    try {
      await clearCookies()
      await useCookieStore.getState().refresh()
      return true
    } catch (error) {
      set({ error: describeError(error, 'Could not clear the cookie jar') })
      return false
    }
  },

  reset: () => {
    requestSequence += 1
    set({ cookies: [], total: 0, loading: false, error: null, loaded: false })
  },
}))
