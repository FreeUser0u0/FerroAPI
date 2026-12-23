import type { CookieList } from '@/types'
import { invokeCommand } from './client'

export function listCookies(): Promise<CookieList> {
  return invokeCommand<CookieList>('cookies_list')
}

/** Removes one cookie by its exact domain, name and path. Returns false when absent. */
export function deleteCookie(domain: string, name: string, path: string): Promise<boolean> {
  return invokeCommand<boolean>('cookies_delete', { domain, name, path })
}

/** Removes every cookie from the in-memory jar and returns how many were removed. */
export function clearCookies(): Promise<number> {
  return invokeCommand<number>('cookies_clear')
}
