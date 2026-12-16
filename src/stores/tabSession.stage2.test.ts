import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpResponseMeta, LoadedRequest, RequestFile } from '@/types'
import { readBodyChunk } from '@/lib/tauri/http'
import { closeSse, closeWebSocket } from '@/lib/tauri/stream'
import { IpcError } from '@/lib/tauri/client'
import { toast } from 'sonner'
import { useRequestStore } from './requestStore'
import { useResponseStore } from './responseStore'
import {
  activateTab,
  beginTabResponse,
  closeTab,
  closeTabsUnderPath,
  failTabResponse,
  reloadTabPreview,
  remapOpenTabs,
  succeedTabResponse,
} from './tabSession'
import { RESPONSE_PREVIEW_BUDGET, useTabsStore, type RequestTab } from './tabsStore'
import { useStreamStore } from './streamStore'

vi.mock('@/lib/tauri/http', () => ({
  readBodyChunk: vi.fn(),
}))

vi.mock('@/lib/tauri/stream', () => ({
  connectWebSocket: vi.fn(),
  sendWebSocketMessage: vi.fn(),
  closeWebSocket: vi.fn(),
  connectSse: vi.fn(),
  closeSse: vi.fn(),
  setSseAutoReconnect: vi.fn(),
  closeAllStreams: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}))

const readBodyChunkMock = vi.mocked(readBodyChunk)
const closeWebSocketMock = vi.mocked(closeWebSocket)
const closeSseMock = vi.mocked(closeSse)
const toastErrorMock = vi.mocked(toast.error)

function makeRequest(url: string): RequestFile {
  return {
    version: 1,
    transport: 'http',
    method: 'GET',
    url,
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
  }
}

function makeLoaded(path: string, url: string): LoadedRequest {
  const file = path.slice(path.lastIndexOf('/') + 1)
  return {
    path,
    name: file.replace(/\.ferro\.json$/i, ''),
    hash: `hash-${path}`,
    modifiedAt: 1,
    request: makeRequest(url),
  }
}

function makeMeta(requestId: string, preview = 'ok', totalBytes = 2): HttpResponseMeta {
  return {
    requestId,
    status: 200,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [],
    url: 'https://api.test/response',
    finalUrl: 'https://api.test/response',
    redirected: false,
    timing: { ttfbMs: 1, totalMs: 2 },
    size: { bodyBytes: totalBytes, headersBytes: 10 },
    contentType: 'text/plain',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview,
      previewTruncated: false,
      totalBytes,
    },
    receivedAt: 1_700_000_000_000,
  }
}

function appendFile(path: string, url = `https://api.test/${path}`): RequestTab {
  return useTabsStore.getState().appendFileTab(makeLoaded(path, url))
}

function tabById(tabId: string): RequestTab | undefined {
  return useTabsStore.getState().tabs.find((tab) => tab.id === tabId)
}

function succeedWithUpdatedAt(tabId: string, meta: HttpResponseMeta, updatedAt: number): void {
  succeedTabResponse(tabId, meta)
  useTabsStore.getState().patchResponse(tabId, (response) => ({ ...response, updatedAt }))
}

describe('per-tab responses and tab remapping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useStreamStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
  })

  it('keeps each tab response while the active facade follows the selection', () => {
    const first = appendFile('requests/first.ferro.json')
    const second = appendFile('requests/second.ferro.json')

    activateTab(first.id)
    beginTabResponse(first.id)
    succeedTabResponse(first.id, makeMeta('request-first', 'first body'))

    expect(useResponseStore.getState().meta?.requestId).toBe('request-first')
    expect(useResponseStore.getState().meta?.body.preview).toBe('first body')

    activateTab(second.id)
    expect(useResponseStore.getState().meta).toBeNull()

    beginTabResponse(second.id)
    succeedTabResponse(second.id, makeMeta('request-second', 'second body'))

    activateTab(first.id)
    expect(useResponseStore.getState().meta?.requestId).toBe('request-first')
    expect(tabById(first.id)?.response.meta?.body.preview).toBe('first body')
    expect(tabById(second.id)?.response.meta?.body.preview).toBe('second body')

    failTabResponse(second.id, { code: 'TIMEOUT', message: 'The request timed out' })
    expect(tabById(second.id)?.response.meta).toBeNull()
    expect(tabById(second.id)?.response.error?.code).toBe('TIMEOUT')
    expect(useResponseStore.getState().meta?.requestId).toBe('request-first')
  })

  it('evicts the oldest inactive preview when the budget is exceeded', () => {
    const size = Math.ceil(RESPONSE_PREVIEW_BUDGET / 4) + 1024
    const preview = 'x'.repeat(size)
    const first = appendFile('a.ferro.json')
    const second = appendFile('b.ferro.json')
    const third = appendFile('c.ferro.json')
    const fourth = appendFile('d.ferro.json')

    activateTab(first.id)
    beginTabResponse(first.id)
    succeedWithUpdatedAt(first.id, makeMeta('request-a', preview, size), 1)

    activateTab(second.id)
    beginTabResponse(second.id)
    succeedWithUpdatedAt(second.id, makeMeta('request-b', preview, size), 2)

    activateTab(third.id)
    beginTabResponse(third.id)
    succeedWithUpdatedAt(third.id, makeMeta('request-c', preview, size), 3)

    expect(tabById(first.id)?.response.bodyEvicted).toBe(false)

    activateTab(fourth.id)
    beginTabResponse(fourth.id)
    succeedTabResponse(fourth.id, makeMeta('request-d', preview, size))

    expect(tabById(first.id)?.response.bodyEvicted).toBe(true)
    expect(tabById(first.id)?.response.meta?.body.preview).toBe('')
    expect(tabById(second.id)?.response.bodyEvicted).toBe(false)
    expect(tabById(third.id)?.response.bodyEvicted).toBe(false)
    expect(tabById(fourth.id)?.response.bodyEvicted).toBe(false)
  })

  it('reloads an evicted preview from the backend cache', async () => {
    const size = RESPONSE_PREVIEW_BUDGET + 1024
    const first = appendFile('a.ferro.json')
    const second = appendFile('b.ferro.json')

    activateTab(first.id)
    beginTabResponse(first.id)
    succeedWithUpdatedAt(first.id, makeMeta('request-a', 'x'.repeat(size), size), 1)

    activateTab(second.id)
    beginTabResponse(second.id)
    succeedTabResponse(second.id, makeMeta('request-b', 'y'.repeat(size), size))

    expect(tabById(first.id)?.response.bodyEvicted).toBe(true)

    activateTab(first.id)
    readBodyChunkMock.mockResolvedValue({
      requestId: 'request-a',
      offset: 0,
      data: 'restored preview',
      encoding: 'utf8',
      eof: true,
    })

    expect(await reloadTabPreview(first.id)).toBe(true)

    expect(readBodyChunkMock).toHaveBeenCalledWith('request-a', 0, 1024 * 1024)
    expect(tabById(first.id)?.response.bodyEvicted).toBe(false)
    expect(tabById(first.id)?.response.meta?.body.preview).toBe('restored preview')
    expect(useResponseStore.getState().meta?.body.preview).toBe('restored preview')

    readBodyChunkMock.mockRejectedValue(
      new IpcError({ code: 'NOT_FOUND', message: 'The response expired' }),
    )
    useTabsStore.getState().patchResponse(first.id, (response) => ({
      ...response,
      bodyEvicted: true,
      meta: response.meta
        ? { ...response.meta, body: { ...response.meta.body, preview: '' } }
        : null,
    }))

    expect(await reloadTabPreview(first.id)).toBe(false)
    expect(toastErrorMock).toHaveBeenCalledWith('NOT_FOUND: The response expired')
    expect(tabById(first.id)?.response.bodyEvicted).toBe(true)

    useTabsStore.getState().patchResponse(second.id, (response) => ({
      ...response,
      meta: response.meta
        ? {
            ...response.meta,
            body: { ...response.meta.body, kind: 'binary', encoding: 'base64', preview: '' },
          }
        : null,
    }))
    expect(await reloadTabPreview(second.id)).toBe(false)
    expect(readBodyChunkMock).toHaveBeenCalledTimes(2)
  })

  it('rebases open tabs and their names after a rename or move', () => {
    const nested = appendFile('requests/users.ferro.json')
    const other = appendFile('admin/health.ferro.json')

    remapOpenTabs('requests', 'archive/requests')

    expect(tabById(nested.id)?.path).toBe('archive/requests/users.ferro.json')
    expect(tabById(nested.id)?.name).toBe('users')
    expect(tabById(other.id)?.path).toBe('admin/health.ferro.json')

    remapOpenTabs('archive/requests/users.ferro.json', 'archive/requests/accounts.ferro.json')

    expect(tabById(nested.id)?.path).toBe('archive/requests/accounts.ferro.json')
    expect(tabById(nested.id)?.name).toBe('accounts')
  })

  it('closes tabs under a deleted folder and stops their streams', async () => {
    const first = appendFile('requests/first.ferro.json')
    const second = appendFile('requests/second.ferro.json')
    appendFile('admin/health.ferro.json')
    activateTab(first.id)

    const stream = useStreamStore.getState().begin(first.id, 'websocket', true)
    useStreamStore.getState().opened(first.id, {
      connectionId: stream.connectionId,
      kind: 'websocket',
      url: 'wss://api.test/socket',
      status: 101,
      statusText: 'Switching Protocols',
      headers: [],
      contentType: null,
      openedAt: 1,
    })
    closeWebSocketMock.mockResolvedValue(true)

    closeTabsUnderPath('requests')

    expect(tabById(first.id)).toBeUndefined()
    expect(tabById(second.id)).toBeUndefined()
    expect(useTabsStore.getState().tabs.map((tab) => tab.path)).toEqual([
      null,
      'admin/health.ferro.json',
    ])

    await vi.waitFor(() => {
      expect(useStreamStore.getState().byTab[first.id]).toBeUndefined()
    })
    expect(closeWebSocketMock).toHaveBeenCalledWith(stream.connectionId)

    closeSseMock.mockResolvedValue(true)
    const sse = useStreamStore.getState().begin(useTabsStore.getState().activeTabId, 'sse', true)
    useStreamStore.getState().opened(useTabsStore.getState().activeTabId, {
      connectionId: sse.connectionId,
      kind: 'sse',
      url: 'https://api.test/events',
      status: 200,
      statusText: 'OK',
      headers: [],
      contentType: 'text/event-stream',
      openedAt: 2,
    })
    closeTab(useTabsStore.getState().activeTabId)

    await vi.waitFor(() => {
      expect(useStreamStore.getState().byTab).toEqual({})
    })
    expect(closeSseMock).toHaveBeenCalledWith(sse.connectionId)
  })
})
