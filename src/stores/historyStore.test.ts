import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestHistoryEntry } from '@/types'
import { HISTORY_STORAGE_KEY, loadHistoryFromStorage } from '@/lib/history'
import { useHistoryStore } from './historyStore'

function entry(overrides: Partial<RequestHistoryEntry> = {}): RequestHistoryEntry {
  return {
    id: 'entry-1',
    method: 'POST',
    url: 'https://api.test/orders?token=secret',
    workspaceRoot: 'C:\\Dev\\workspace',
    requestPath: 'requests/orders.ferro.json',
    requestName: 'orders',
    status: 201,
    statusText: 'Created',
    durationMs: 55,
    errorCode: null,
    timestamp: 1_700_000_000_000,
    ...overrides,
  }
}

describe('useHistoryStore', () => {
  beforeEach(() => {
    localStorage.clear()
    useHistoryStore.getState().reset()
  })

  it('starts in a loading state and refreshes from storage', async () => {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify({ version: 1, entries: [entry()] }))
    expect(useHistoryStore.getState().loading).toBe(true)

    const pending = useHistoryStore.getState().refresh()
    expect(useHistoryStore.getState().loading).toBe(true)
    await pending

    expect(useHistoryStore.getState().loading).toBe(false)
    expect(useHistoryStore.getState().error).toBeNull()
    expect(useHistoryStore.getState().entries).toEqual([
      entry({ url: 'https://api.test/orders?token=***' }),
    ])
  })

  it('records newest first, redacts URLs, drops invalid and duplicate ids and persists', () => {
    const store = useHistoryStore.getState()
    store.record(entry({ id: 'first', timestamp: 100 }))
    store.record(entry({ id: 'second', timestamp: 200, method: 'DELETE', status: 204 }))
    store.record(
      entry({
        id: 'second',
        timestamp: 250,
        method: 'DELETE',
        status: 204,
        url: 'https://api.test/orders?fresh=ok',
      }),
    )
    store.record({ ...entry({ id: 'bad' }), method: 'NOPE' as RequestHistoryEntry['method'] })
    store.record({
      ...entry({ id: 'with-secret', timestamp: 300 }),
      headers: [{ key: 'Authorization', value: 'Bearer nope' }],
    } as unknown as RequestHistoryEntry)

    const entries = useHistoryStore.getState().entries
    expect(entries.map((item) => item.id)).toEqual(['with-secret', 'second', 'first'])
    expect(entries[0]?.url).toBe('https://api.test/orders?token=***')
    expect(JSON.stringify(entries)).not.toContain('Bearer nope')
    expect(loadHistoryFromStorage().entries.map((item) => item.id)).toEqual([
      'with-secret',
      'second',
      'first',
    ])
    expect(useHistoryStore.getState().persistenceError).toBeNull()
  })

  it('clears entries and persisted storage', () => {
    useHistoryStore.getState().record(entry())
    expect(useHistoryStore.getState().entries).toHaveLength(1)

    useHistoryStore.getState().clear()

    expect(useHistoryStore.getState().entries).toEqual([])
    expect(useHistoryStore.getState().error).toBeNull()
    expect(loadHistoryFromStorage().entries).toEqual([])
    expect(localStorage.getItem(HISTORY_STORAGE_KEY)).toBe(
      JSON.stringify({ version: 1, entries: [] }),
    )
  })

  it('keeps session entries when persistence fails and reports the failure', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })

    useHistoryStore.getState().record(entry())
    expect(useHistoryStore.getState().entries).toHaveLength(1)
    expect(useHistoryStore.getState().persistenceError).toBe(
      'History could not be saved to local storage for this session.',
    )

    useHistoryStore.getState().clear()
    expect(useHistoryStore.getState().entries).toEqual([])
    expect(useHistoryStore.getState().persistenceError).toBe(
      'History could not be saved to local storage for this session.',
    )
    setItem.mockRestore()
  })

  it('keeps unsaved session entries and clears when refreshed', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    useHistoryStore.getState().record(entry({ id: 'session-only' }))
    setItem.mockRestore()

    await useHistoryStore.getState().refresh()

    expect(useHistoryStore.getState().entries.map((item) => item.id)).toEqual(['session-only'])
    expect(useHistoryStore.getState().persistenceError).toBe(
      'History could not be saved to local storage for this session.',
    )
    expect(useHistoryStore.getState().loading).toBe(false)

    useHistoryStore.getState().clear()
    await useHistoryStore.getState().refresh()
    expect(useHistoryStore.getState().entries).toEqual([])
    expect(useHistoryStore.getState().persistenceError).toBeNull()
  })

  it('resets to the initial state', () => {
    useHistoryStore.getState().record(entry())
    useHistoryStore.getState().reset()
    expect(useHistoryStore.getState()).toMatchObject({
      entries: [],
      loading: true,
      error: null,
      persistenceError: null,
    })
  })
})
