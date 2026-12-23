import { HTTP_METHODS, type ErrorCode, type HttpMethod, type RequestHistoryEntry } from '@/types'

export const HISTORY_STORAGE_KEY = 'ferroapi.request-history.v1'
export const MAX_HISTORY_ENTRIES = 100
const MAX_URL_LENGTH = 512
const REDACTED_VALUE = '***'
const ERROR_CODE_PATTERN = /^[A-Z][A-Z_]{0,31}$/

function stripControlChars(input: string): string {
  let output = ''
  for (const char of input) {
    const code = char.charCodeAt(0)
    if (code > 0x1f && code !== 0x7f) {
      output += char
    }
  }
  return output
}

function sanitizeQuery(query: string): string {
  if (query === '') {
    return ''
  }

  const parts = query.split('&').filter((part) => part !== '')
  if (parts.length === 0) {
    return '?'
  }

  const sanitized = parts.map((part) => {
    const equals = part.indexOf('=')
    const rawKey = equals === -1 ? part : part.slice(0, equals)
    const key = stripControlChars(rawKey)
    return `${key}=${REDACTED_VALUE}`
  })
  return `?${sanitized.join('&')}`
}

function redactManually(input: string): string {
  let result = input
  const hashIndex = result.indexOf('#')
  if (hashIndex !== -1) {
    result = result.slice(0, hashIndex)
  }

  const queryIndex = result.indexOf('?')
  let base = result
  let query = ''
  if (queryIndex !== -1) {
    base = result.slice(0, queryIndex)
    query = result.slice(queryIndex + 1)
  }

  const schemeIndex = base.indexOf('://')
  if (schemeIndex !== -1) {
    const authorityStart = schemeIndex + 3
    const pathIndex = base.indexOf('/', authorityStart)
    const authorityEnd = pathIndex === -1 ? base.length : pathIndex
    const authority = base.slice(authorityStart, authorityEnd)
    const atIndex = authority.lastIndexOf('@')
    if (atIndex !== -1) {
      const safeAuthority = authority.slice(atIndex + 1)
      base = `${base.slice(0, authorityStart)}${safeAuthority}${base.slice(authorityEnd)}`
    }
  }

  return `${base}${sanitizeQuery(query)}`
}

/**
 * Removes credentials, query values and fragments before a URL is shown or stored.
 * Works for real URLs and for templated URLs that `new URL` cannot parse.
 */
export function redactUrl(raw: string): string {
  const trimmed = stripControlChars(raw).trim()
  if (trimmed === '') {
    return ''
  }

  let result: string
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const query = sanitizeQuery(parsed.search.startsWith('?') ? parsed.search.slice(1) : '')
      result = `${parsed.protocol}//${parsed.host}${parsed.pathname || '/'}${query}`
    } catch {
      result = redactManually(trimmed)
    }
  } else {
    result = redactManually(trimmed)
  }

  if (result.length > MAX_URL_LENGTH) {
    return `${result.slice(0, MAX_URL_LENGTH - 1)}…`
  }
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHttpMethod(value: unknown): value is HttpMethod {
  return typeof value === 'string' && (HTTP_METHODS as readonly string[]).includes(value)
}

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    return null
  }
  return value
}

function safeRequestPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    return null
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    return null
  }
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null
  }
  return value
}

function normalizeEntry(value: unknown): RequestHistoryEntry | null {
  if (!isRecord(value)) {
    return null
  }

  const id = boundedString(value.id, 128)
  const method = value.method
  if (!id || !isHttpMethod(method)) {
    return null
  }

  const url = typeof value.url === 'string' ? redactUrl(value.url) : ''
  if (url === '') {
    return null
  }

  const timestamp =
    typeof value.timestamp === 'number' && Number.isFinite(value.timestamp) && value.timestamp > 0
      ? value.timestamp
      : null
  if (timestamp === null) {
    return null
  }

  const workspaceRoot =
    typeof value.workspaceRoot === 'string' && value.workspaceRoot.length <= 1024
      ? value.workspaceRoot
      : null
  const status =
    typeof value.status === 'number' &&
    Number.isInteger(value.status) &&
    value.status >= 100 &&
    value.status <= 599
      ? value.status
      : null
  const durationMs =
    typeof value.durationMs === 'number' &&
    Number.isFinite(value.durationMs) &&
    value.durationMs >= 0
      ? Math.round(value.durationMs)
      : null
  const rawError =
    typeof value.errorCode === 'string' && ERROR_CODE_PATTERN.test(value.errorCode)
      ? value.errorCode
      : null

  return {
    id,
    method,
    url,
    workspaceRoot,
    requestPath: safeRequestPath(value.requestPath),
    requestName: boundedString(value.requestName, 128),
    status,
    statusText: boundedString(value.statusText, 64),
    durationMs,
    errorCode: rawError as ErrorCode | null,
    timestamp,
  }
}

/** Validates, safely re-redacts, de-duplicates, sorts newest first and bounds entries. */
export function normalizeHistoryEntries(entries: readonly unknown[]): RequestHistoryEntry[] {
  const seen = new Set<string>()
  const valid: RequestHistoryEntry[] = []

  for (const raw of entries) {
    const entry = normalizeEntry(raw)
    if (!entry || seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    valid.push(entry)
  }

  valid.sort((left, right) => right.timestamp - left.timestamp)
  return valid.slice(0, MAX_HISTORY_ENTRIES)
}

export interface LoadedHistory {
  entries: RequestHistoryEntry[]
  error: string | null
}

function clearCorruptHistory(): void {
  try {
    localStorage.removeItem(HISTORY_STORAGE_KEY)
  } catch {
    // Storage may be unavailable; ignoring corrupt data is enough for this session.
  }
}

/** Reads and validates persisted history. Corrupted storage degrades to an empty list. */
export function loadHistoryFromStorage(): LoadedHistory {
  let raw: string | null
  try {
    raw = localStorage.getItem(HISTORY_STORAGE_KEY)
  } catch {
    return { entries: [], error: 'History could not be read from local storage.' }
  }

  if (raw === null) {
    return { entries: [], error: null }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    clearCorruptHistory()
    return { entries: [], error: null }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.entries)
      ? parsed.entries
      : null
  if (!list) {
    clearCorruptHistory()
    return { entries: [], error: null }
  }

  return { entries: normalizeHistoryEntries(list), error: null }
}

/** Persists history as a bounded wrapper. Returns false when storage rejects the write. */
export function saveHistoryToStorage(entries: readonly RequestHistoryEntry[]): boolean {
  try {
    localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify({ version: 1, entries: entries.slice(0, MAX_HISTORY_ENTRIES) }),
    )
    return true
  } catch {
    return false
  }
}

/** Compact timestamp label for dense history rows. */
export function formatHistoryTimestamp(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) {
    return 'Unknown time'
  }

  const current = new Date(now)
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  const time = date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  if (sameDay) {
    return time
  }

  const day = date.toLocaleDateString([], { month: 'short', day: 'numeric' })
  return `${day}, ${time}`
}
