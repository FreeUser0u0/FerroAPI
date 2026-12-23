import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import type { HttpResponseMeta, LoadedRequest, RequestFile } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { readBodyChunk, sendRequest } from '@/lib/tauri/http'
import { HISTORY_STORAGE_KEY } from '@/lib/history'
import { useHistoryStore } from '@/stores/historyStore'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { connectStream, disconnectStream } from '@/stores/streamController'
import { openLoadedRequest } from '@/stores/tabSession'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useSendRequest } from './useSendRequest'

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}))

vi.mock('@/lib/tauri/http', () => ({
  sendRequest: vi.fn(),
  cancelRequest: vi.fn(),
  readBodyChunk: vi.fn(),
}))

vi.mock('@/stores/streamController', () => ({
  connectStream: vi.fn(),
  disconnectStream: vi.fn(),
}))

const sendMock = vi.mocked(sendRequest)
const readChunkMock = vi.mocked(readBodyChunk)
const connectMock = vi.mocked(connectStream)
const disconnectMock = vi.mocked(disconnectStream)
const toastErrorMock = vi.mocked(toast.error)

const ROOT = 'C:\\Dev\\workspace'
const REQUEST_PATH = 'requests/users.ferro.json'

function makeRequest(overrides: Partial<RequestFile> = {}): RequestFile {
  return {
    version: 1,
    transport: 'http',
    method: 'POST',
    url: ' https://api.test/users?token=secret-value#frag ',
    params: [],
    headers: [{ key: 'Authorization', value: 'Bearer super-secret-token', enabled: true }],
    auth: { type: 'bearer', token: 'auth-secret-token' },
    body: { type: 'json', raw: '{"password":"body-secret"}' },
    ...overrides,
  }
}

function makeLoadedRequest(overrides: Partial<RequestFile> = {}): LoadedRequest {
  return {
    path: REQUEST_PATH,
    name: 'users',
    hash: 'hash-1',
    modifiedAt: 1,
    request: makeRequest(overrides),
  }
}

function makeMeta(overrides: Partial<HttpResponseMeta> = {}): HttpResponseMeta {
  return {
    requestId: 'req-1',
    status: 201,
    statusText: 'Created',
    httpVersion: 'HTTP/1.1',
    headers: [{ name: 'content-type', value: 'application/json' }],
    url: 'https://api.test/users',
    finalUrl: 'https://api.test/users',
    redirected: false,
    timing: { ttfbMs: 10, totalMs: 42 },
    size: { bodyBytes: 2, headersBytes: 20 },
    contentType: 'application/json',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview: '{}',
      previewTruncated: false,
      totalBytes: 2,
    },
    receivedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function openFileTab(overrides: Partial<RequestFile> = {}): void {
  openLoadedRequest(makeLoadedRequest(overrides))
}

describe('useSendRequest history recording', () => {
  beforeEach(() => {
    localStorage.clear()
    sendMock.mockReset()
    readChunkMock.mockReset()
    connectMock.mockReset()
    disconnectMock.mockReset()
    toastErrorMock.mockReset()

    useWorkspaceStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useHistoryStore.getState().reset()
    useUiStore.getState().reset()

    useWorkspaceStore.setState({
      info: { root: ROOT, name: 'workspace', initialized: false },
    })
  })

  it('records a bounded safe history entry after a successful send', async () => {
    openFileTab()
    sendMock.mockResolvedValue(makeMeta())

    const { result } = renderHook(() => useSendRequest())
    await act(async () => {
      await result.current.send()
    })

    expect(sendMock).toHaveBeenCalledWith({
      requestId: expect.any(String),
      request: expect.objectContaining({
        method: 'POST',
        url: 'https://api.test/users?token=secret-value#frag',
      }),
    })
    expect(useResponseStore.getState().meta).toMatchObject({ status: 201, statusText: 'Created' })
    expect(useTabsStore.getState().tabs[0]?.sending).toBe(false)

    const entries = useHistoryStore.getState().entries
    expect(entries).toHaveLength(1)
    expect(entries[0]).toEqual({
      id: expect.any(String),
      method: 'POST',
      url: 'https://api.test/users?token=***',
      workspaceRoot: ROOT,
      requestPath: REQUEST_PATH,
      requestName: 'users',
      status: 201,
      statusText: 'Created',
      durationMs: 42,
      errorCode: null,
      timestamp: 1_700_000_000_000,
    })

    const stored = localStorage.getItem(HISTORY_STORAGE_KEY) ?? ''
    expect(stored).toContain('https://api.test/users?token=***')
    expect(stored).not.toContain('secret-value')
    expect(stored).not.toContain('super-secret-token')
    expect(stored).not.toContain('auth-secret-token')
    expect(stored).not.toContain('body-secret')
    expect(stored).not.toContain('Bearer')
    expect(stored).not.toContain('Authorization')
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('records a safe failed entry and reports the error when the send rejects', async () => {
    openFileTab()
    sendMock.mockRejectedValue(
      new IpcError({ code: 'TIMEOUT', message: 'Request timed out', detail: '30000 ms' }),
    )

    const { result } = renderHook(() => useSendRequest())
    await act(async () => {
      await result.current.send()
    })

    expect(useResponseStore.getState().error).toEqual({
      code: 'TIMEOUT',
      message: 'Request timed out',
      detail: '30000 ms',
    })
    expect(toastErrorMock).toHaveBeenCalledWith('TIMEOUT: Request timed out', {
      description: '30000 ms',
    })
    expect(useTabsStore.getState().tabs[0]?.sending).toBe(false)

    const [entry] = useHistoryStore.getState().entries
    expect(entry).toMatchObject({
      method: 'POST',
      url: 'https://api.test/users?token=***',
      workspaceRoot: ROOT,
      requestPath: REQUEST_PATH,
      requestName: 'users',
      status: null,
      statusText: null,
      errorCode: 'TIMEOUT',
    })
    expect(entry?.durationMs).toBeGreaterThanOrEqual(0)
    expect(entry?.timestamp).toBeGreaterThan(0)
    expect(localStorage.getItem(HISTORY_STORAGE_KEY) ?? '').not.toContain('Bearer')
  })

  it('records a scratch request without a file path or query values', async () => {
    useRequestStore.getState().setUrl('https://api.test/scratch?key=secret-value')
    expect(useRequestStore.getState().draft.params).toEqual([
      { key: 'key', value: 'secret-value', enabled: true },
    ])
    sendMock.mockResolvedValue(makeMeta({ status: 200, statusText: 'OK' }))

    const { result } = renderHook(() => useSendRequest())
    await act(async () => {
      await result.current.send()
    })

    expect(useHistoryStore.getState().entries[0]).toMatchObject({
      method: 'GET',
      url: 'https://api.test/scratch',
      requestPath: null,
      status: 200,
      statusText: 'OK',
      errorCode: null,
    })
    expect(JSON.stringify(useHistoryStore.getState().entries)).not.toContain('secret-value')
  })

  it('does not record history for a blank URL or a stream transport', async () => {
    sendMock.mockResolvedValue(makeMeta())
    connectMock.mockResolvedValue(undefined)

    const { result } = renderHook(() => useSendRequest())

    await act(async () => {
      await result.current.send()
    })
    expect(toastErrorMock).toHaveBeenCalledWith('Enter a request URL before sending')
    expect(sendMock).not.toHaveBeenCalled()

    openFileTab({ transport: 'sse', url: 'https://api.test/events' })
    await act(async () => {
      await result.current.send()
    })

    expect(connectMock).toHaveBeenCalledTimes(1)
    expect(sendMock).not.toHaveBeenCalled()
    expect(useHistoryStore.getState().entries).toEqual([])
  })
})
