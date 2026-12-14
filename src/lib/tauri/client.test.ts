import { invoke } from '@tauri-apps/api/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IpcError, invokeCommand } from './client'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

const invokeMock = vi.mocked(invoke)

describe('invokeCommand', () => {
  beforeEach(() => {
    invokeMock.mockReset()
  })

  it('returns the command result', async () => {
    invokeMock.mockResolvedValue({ ok: true })

    await expect(invokeCommand('test', { a: 1 })).resolves.toEqual({ ok: true })
    expect(invokeMock).toHaveBeenCalledWith('test', { a: 1 })
  })

  it('maps structured backend errors to IpcError', async () => {
    invokeMock.mockRejectedValue({
      code: 'TIMEOUT',
      message: 'Request timed out',
      detail: '30000 ms',
    })

    const error = await invokeCommand('test').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(IpcError)
    expect((error as IpcError).code).toBe('TIMEOUT')
    expect((error as IpcError).message).toBe('Request timed out')
    expect((error as IpcError).detail).toBe('30000 ms')
  })

  it('wraps unknown failures as INTERNAL', async () => {
    invokeMock.mockRejectedValue('boom')

    const error = await invokeCommand('test').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(IpcError)
    expect((error as IpcError).code).toBe('INTERNAL')
  })
})
