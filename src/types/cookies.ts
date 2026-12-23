/** One cookie exposed by the Rust jar. Values are always masked. */
export interface CookieEntry {
  name: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  /** True when no Max-Age or Expires attribute was provided. */
  session: boolean
  /** Unix epoch milliseconds, or null for session cookies. */
  expiresAt: number | null
  /** Always `********`. Raw cookie values never cross IPC. */
  value: string
}

export interface CookieList {
  cookies: CookieEntry[]
  total: number
}
