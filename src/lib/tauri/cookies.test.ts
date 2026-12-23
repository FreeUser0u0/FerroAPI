import { invoke } from '@tauri-apps/api/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearCookies, deleteCookie, listCookies } from './cookies'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

const invokeMock = vi.mocked(invoke)

describe('cookie IPC helpers', () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it('lists cookies', async () => {
    invokeMock.mockResolvedValue({ cookies: [], total: 0 })
    await expect(listCookies()).resolves.toEqual({ cookies: [], total: 0 })
    expect(invokeMock).toHaveBeenCalledWith('cookies_list', undefined)
  })

  it('deletes one cookie by its exact identity', async () => {
    invokeMock.mockResolvedValue(true)
    await expect(deleteCookie('api.test', 'session', '/')).resolves.toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('cookies_delete', {
      domain: 'api.test',
      name: 'session',
      path: '/',
    })
  })

  it('clears the jar', async () => {
    invokeMock.mockResolvedValue(3)
    await expect(clearCookies()).resolves.toBe(3)
    expect(invokeMock).toHaveBeenCalledWith('cookies_clear', undefined)
  })
})
