import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CookieEntry, CookieList } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { clearCookies, deleteCookie, listCookies } from '@/lib/tauri/cookies'
import { useCookieStore } from './cookieStore'

vi.mock('@/lib/tauri/cookies', () => ({
  listCookies: vi.fn(),
  deleteCookie: vi.fn(),
  clearCookies: vi.fn(),
}))

const listMock = vi.mocked(listCookies)
const deleteMock = vi.mocked(deleteCookie)
const clearMock = vi.mocked(clearCookies)

function cookie(overrides: Partial<CookieEntry> = {}): CookieEntry {
  return {
    name: 'session',
    domain: 'api.test',
    path: '/',
    secure: true,
    httpOnly: true,
    session: false,
    expiresAt: 1_800_000_000_000,
    value: '********',
    ...overrides,
  }
}

function list(cookies: CookieEntry[], total = cookies.length): CookieList {
  return { cookies, total }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolveFn!: (value: T) => void
  let rejectFn!: (reason?: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

describe('useCookieStore', () => {
  beforeEach(() => {
    listMock.mockReset()
    deleteMock.mockReset()
    clearMock.mockReset()
    useCookieStore.getState().reset()
  })

  it('loads cookies on refresh and exposes loading state', async () => {
    const initial = deferred<CookieList>()
    listMock.mockReturnValueOnce(initial.promise)
    const pending = useCookieStore.getState().refresh()
    expect(useCookieStore.getState().loading).toBe(true)

    initial.resolve(list([cookie(), cookie({ name: 'theme', domain: 'cdn.test', path: '/app' })]))
    await pending

    expect(useCookieStore.getState()).toMatchObject({
      cookies: [cookie(), cookie({ name: 'theme', domain: 'cdn.test', path: '/app' })],
      total: 2,
      loading: false,
      loaded: true,
      error: null,
    })
  })

  it('filters malformed entries and repairs an invalid total', async () => {
    listMock.mockResolvedValue({
      cookies: [
        cookie({ name: 'good' }),
        { ...cookie({ name: '' }) },
        { ...cookie(), secure: 'yes' },
        { ...cookie(), expiresAt: 'tomorrow' },
        null,
      ],
      total: 1,
    } as unknown as CookieList)

    await useCookieStore.getState().refresh()

    expect(useCookieStore.getState().cookies.map((entry) => entry.name)).toEqual(['good'])
    expect(useCookieStore.getState().total).toBe(1)
    expect(useCookieStore.getState().error).toBeNull()
  })

  it('reports an unexpected backend shape instead of crashing', async () => {
    listMock.mockResolvedValue({ nope: true } as unknown as CookieList)
    await useCookieStore.getState().refresh()
    expect(useCookieStore.getState()).toMatchObject({
      cookies: [],
      total: 0,
      loading: false,
      loaded: true,
      error: 'The Rust core returned an unexpected cookie list.',
    })
  })

  it('maps IPC errors to a readable message and recovers on retry', async () => {
    listMock.mockRejectedValueOnce(new IpcError({ code: 'INTERNAL', message: 'Jar failed' }))
    await useCookieStore.getState().refresh()
    expect(useCookieStore.getState().error).toBe('INTERNAL: Jar failed')
    expect(useCookieStore.getState().loading).toBe(false)

    listMock.mockResolvedValueOnce(list([cookie()]))
    await useCookieStore.getState().refresh()
    expect(useCookieStore.getState().error).toBeNull()
    expect(useCookieStore.getState().cookies).toHaveLength(1)
  })

  it('ignores stale responses from superseded refreshes', async () => {
    const firstResponse = deferred<CookieList>()
    const secondResponse = deferred<CookieList>()
    listMock.mockReturnValueOnce(firstResponse.promise).mockReturnValueOnce(secondResponse.promise)

    const first = useCookieStore.getState().refresh()
    const second = useCookieStore.getState().refresh()

    secondResponse.resolve(list([cookie({ name: 'newest' })]))
    await second
    firstResponse.resolve(list([cookie({ name: 'stale' })]))
    await first

    expect(useCookieStore.getState().cookies.map((entry) => entry.name)).toEqual(['newest'])
    expect(useCookieStore.getState().loading).toBe(false)
  })

  it('deletes one cookie by domain, name and path, then refreshes', async () => {
    deleteMock.mockResolvedValue(true)
    listMock.mockResolvedValue(list([cookie({ name: 'remaining' })]))

    const removed = await useCookieStore
      .getState()
      .remove({ domain: 'api.test', name: 'session', path: '/app' })

    expect(removed).toBe(true)
    expect(deleteMock).toHaveBeenCalledWith('api.test', 'session', '/app')
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(useCookieStore.getState().cookies.map((entry) => entry.name)).toEqual(['remaining'])
  })

  it('reports delete failures and returns false', async () => {
    deleteMock.mockRejectedValue(new IpcError({ code: 'INTERNAL', message: 'No delete' }))

    await expect(
      useCookieStore.getState().remove({ domain: 'api.test', name: 'session', path: '/' }),
    ).resolves.toBe(false)
    expect(useCookieStore.getState().error).toBe('INTERNAL: No delete')
    expect(listMock).not.toHaveBeenCalled()
  })

  it('clears the jar and refreshes', async () => {
    clearMock.mockResolvedValue(2)
    listMock.mockResolvedValue(list([]))

    await expect(useCookieStore.getState().clear()).resolves.toBe(true)
    expect(clearMock).toHaveBeenCalledTimes(1)
    expect(useCookieStore.getState().cookies).toEqual([])
    expect(useCookieStore.getState().error).toBeNull()
  })

  it('reports clear failures and returns false', async () => {
    clearMock.mockRejectedValue(new Error('boom'))
    await expect(useCookieStore.getState().clear()).resolves.toBe(false)
    expect(useCookieStore.getState().error).toBe('boom')
  })

  it('reset restores initial state and invalidates in-flight refreshes', async () => {
    const initial = deferred<CookieList>()
    listMock.mockReturnValueOnce(initial.promise)

    const pending = useCookieStore.getState().refresh()
    useCookieStore.getState().reset()
    initial.resolve(list([cookie()]))
    await pending

    expect(useCookieStore.getState()).toMatchObject({
      cookies: [],
      total: 0,
      loading: false,
      error: null,
      loaded: false,
    })
  })
})
