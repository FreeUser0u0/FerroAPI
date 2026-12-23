import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestHistoryEntry } from '@/types'
import {
  HISTORY_STORAGE_KEY,
  MAX_HISTORY_ENTRIES,
  formatHistoryTimestamp,
  loadHistoryFromStorage,
  normalizeHistoryEntries,
  redactUrl,
  saveHistoryToStorage,
} from './history'

function entry(overrides: Partial<RequestHistoryEntry> = {}): RequestHistoryEntry {
  return {
    id: 'entry-1',
    method: 'GET',
    url: 'https://api.test/users',
    workspaceRoot: 'C:\\Dev\\workspace',
    requestPath: 'requests/users.ferro.json',
    requestName: 'users',
    status: 200,
    statusText: 'OK',
    durationMs: 42,
    errorCode: null,
    timestamp: 1_700_000_000_000,
    ...overrides,
  }
}

describe('redactUrl', () => {
  it('removes credentials, query values and fragments', () => {
    expect(
      redactUrl('https://alice:hunter2@api.test:8443/users?token=secret-value&page=2#access'),
    ).toBe('https://api.test:8443/users?token=***&page=***')
  })

  it('keeps query keys and marks empty or flag parameters', () => {
    expect(redactUrl('https://api.test/search?q&empty=&flag')).toBe(
      'https://api.test/search?q=***&empty=***&flag=***',
    )
  })

  it('handles templated URLs that cannot be parsed by URL', () => {
    expect(redactUrl('{{baseUrl}}/users?apiKey={{secret}}')).toBe('{{baseUrl}}/users?apiKey=***')
    expect(redactUrl('https://{{user}}:{{pass}}@api.test/me#frag')).toBe('https://api.test/me')
  })

  it('strips control characters, trims and keeps safe URLs intact', () => {
    expect(redactUrl('  https://api.test/users\n')).toBe('https://api.test/users')
    expect(redactUrl('https://api.test/users\u0000?x=1')).toBe('https://api.test/users?x=***')
    expect(redactUrl('   ')).toBe('')
  })

  it('bounds very long URLs with an ellipsis', () => {
    const long = `https://api.test/${'a'.repeat(1000)}`
    const redacted = redactUrl(long)
    expect(redacted.length).toBe(512)
    expect(redacted.endsWith('…')).toBe(true)
  })
})

describe('normalizeHistoryEntries', () => {
  it('sorts newest first, removes duplicate ids and caps entries', () => {
    const entries = [
      entry({ id: 'old', timestamp: 100 }),
      entry({ id: 'new', timestamp: 300 }),
      entry({ id: 'middle', timestamp: 200 }),
      entry({ id: 'new', timestamp: 300 }),
    ]
    expect(normalizeHistoryEntries(entries).map((item) => item.id)).toEqual([
      'new',
      'middle',
      'old',
    ])

    const many = Array.from({ length: MAX_HISTORY_ENTRIES + 5 }, (_, index) =>
      entry({ id: `entry-${index}`, timestamp: index + 1 }),
    )
    expect(normalizeHistoryEntries(many)).toHaveLength(MAX_HISTORY_ENTRIES)
    expect(normalizeHistoryEntries(many)[0]?.id).toBe(`entry-${MAX_HISTORY_ENTRIES + 4}`)
  })

  it('drops invalid entries and clears unsafe request paths without dropping the safe fields', () => {
    const entries = normalizeHistoryEntries([
      null,
      'nope',
      entry({ id: '' }),
      entry({ id: 'bad-method', method: 'TRACE' as RequestHistoryEntry['method'] }),
      entry({ id: 'bad-url', url: '' }),
      entry({ id: 'bad-time', timestamp: Number.NaN }),
      entry({ id: 'unsafe-path', requestPath: '../escape.ferro.json' }),
      entry({ id: 'abs-path', requestPath: '/absolute.ferro.json' }),
      entry({ id: 'bad-status', status: 99 }),
    ])

    expect(entries.map((item) => item.id)).toEqual(['unsafe-path', 'abs-path', 'bad-status'])
    expect(entries[0]).toMatchObject({
      id: 'unsafe-path',
      url: 'https://api.test/users',
      requestPath: null,
    })
    expect(entries[1]).toMatchObject({ id: 'abs-path', requestPath: null })
    expect(entries[2]).toMatchObject({ id: 'bad-status', status: null })
  })

  it('keeps only safe fields and re-redacts URLs from untrusted storage', () => {
    const stored = {
      ...entry({
        url: 'https://user:pass@api.test/users?token=leak#frag',
        errorCode: 'NETWORK' as RequestHistoryEntry['errorCode'],
        status: null,
        durationMs: 12.6,
      }),
      headers: [{ key: 'Authorization', value: 'Bearer secret-token' }],
      body: '{"password":"hunter2"}',
      auth: { type: 'bearer', token: 'secret-token' },
    }

    const [sanitized] = normalizeHistoryEntries([stored])
    expect(sanitized).toMatchObject({
      url: 'https://api.test/users?token=***',
      errorCode: 'NETWORK',
      status: null,
      durationMs: 13,
    })
    const serialized = JSON.stringify(sanitized)
    expect(serialized).not.toContain('secret-token')
    expect(serialized).not.toContain('hunter2')
    expect(serialized).not.toContain('headers')
    expect(serialized).not.toContain('body')
    expect(Object.keys(sanitized ?? {}).sort()).toEqual(
      [
        'durationMs',
        'errorCode',
        'id',
        'method',
        'requestName',
        'requestPath',
        'status',
        'statusText',
        'timestamp',
        'url',
        'workspaceRoot',
      ].sort(),
    )
  })

  it('rejects invalid failure codes without losing the entry', () => {
    const [sanitized] = normalizeHistoryEntries([
      entry({
        status: null,
        statusText: null,
        errorCode: 'not-a-code' as RequestHistoryEntry['errorCode'],
      }),
    ])
    expect(sanitized?.errorCode).toBeNull()
  })
})

describe('history storage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('round-trips bounded entries through local storage', () => {
    const entries = [entry({ id: 'a', timestamp: 5 }), entry({ id: 'b', timestamp: 9 })]
    expect(saveHistoryToStorage(entries)).toBe(true)

    const raw = localStorage.getItem(HISTORY_STORAGE_KEY)
    expect(raw).toBeTruthy()
    expect(JSON.parse(raw ?? '')).toMatchObject({ version: 1 })

    expect(loadHistoryFromStorage()).toEqual({
      entries: [entry({ id: 'b', timestamp: 9 }), entry({ id: 'a', timestamp: 5 })],
      error: null,
    })
  })

  it('handles corrupted JSON by clearing storage and returning an empty list', () => {
    localStorage.setItem(HISTORY_STORAGE_KEY, '{not json')
    expect(loadHistoryFromStorage()).toEqual({ entries: [], error: null })
    expect(localStorage.getItem(HISTORY_STORAGE_KEY)).toBeNull()
  })

  it('handles unexpected storage shapes safely', () => {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify({ version: 1, entries: 'nope' }))
    expect(loadHistoryFromStorage()).toEqual({ entries: [], error: null })
    expect(localStorage.getItem(HISTORY_STORAGE_KEY)).toBeNull()

    localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        entries: [
          { ...entry({ id: 'safe' }), url: 'https://api.test/x?secret=1', extra: 'drop me' },
        ],
      }),
    )
    expect(loadHistoryFromStorage()).toEqual({
      entries: [entry({ id: 'safe', url: 'https://api.test/x?secret=***' })],
      error: null,
    })
  })

  it('returns a readable error when storage cannot be read', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('blocked')
    })
    expect(loadHistoryFromStorage()).toEqual({
      entries: [],
      error: 'History could not be read from local storage.',
    })
  })

  it('reports failed writes without throwing', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota exceeded')
    })
    expect(saveHistoryToStorage([entry()])).toBe(false)
  })
})

describe('formatHistoryTimestamp', () => {
  it('shows time only for the same day and a short date otherwise', () => {
    const now = new Date(2026, 5, 12, 15, 0, 0).getTime()
    const today = new Date(2026, 5, 12, 9, 5, 30).getTime()
    const older = new Date(2026, 5, 10, 9, 5, 30).getTime()

    const todayLabel = formatHistoryTimestamp(today, now)
    expect(todayLabel).not.toMatch(/Jun/)
    expect(todayLabel).toMatch(/\d/)

    const olderLabel = formatHistoryTimestamp(older, now)
    expect(olderLabel).toMatch(/Jun/)
    expect(olderLabel).toMatch(/10/)
  })

  it('returns a fallback for invalid timestamps', () => {
    expect(formatHistoryTimestamp(Number.NaN)).toBe('Unknown time')
  })
})
