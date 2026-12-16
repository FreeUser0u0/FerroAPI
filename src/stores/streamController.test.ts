import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamConnectInput, StreamOpened } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import {
  closeAllStreams,
  closeSse,
  closeWebSocket,
  connectSse,
  connectWebSocket,
  sendWebSocketMessage,
  setSseAutoReconnect,
} from '@/lib/tauri/stream'
import { toast } from 'sonner'
import { useRequestStore } from './requestStore'
import {
  closeAllStreamConnections,
  connectStream,
  disconnectStream,
  reconnectStream,
  sendStreamMessage,
  setStreamAutoReconnect,
} from './streamController'
import { useStreamStore } from './streamStore'
import { useTabsStore } from './tabsStore'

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

const connectWebSocketMock = vi.mocked(connectWebSocket)
const connectSseMock = vi.mocked(connectSse)
const closeWebSocketMock = vi.mocked(closeWebSocket)
const closeSseMock = vi.mocked(closeSse)
const setSseAutoReconnectMock = vi.mocked(setSseAutoReconnect)
const closeAllStreamsMock = vi.mocked(closeAllStreams)
const sendWebSocketMessageMock = vi.mocked(sendWebSocketMessage)
const toastErrorMock = vi.mocked(toast.error)

function makeOpened(connectionId: string, kind: 'websocket' | 'sse'): StreamOpened {
  return {
    connectionId,
    kind,
    url: kind === 'websocket' ? 'wss://api.test/socket' : 'https://api.test/events',
    status: kind === 'websocket' ? 101 : 200,
    statusText: kind === 'websocket' ? 'Switching Protocols' : 'OK',
    headers: [],
    contentType: kind === 'websocket' ? null : 'text/event-stream',
    openedAt: 1_700_000_000_000,
  }
}

function makeIpcError(message = 'Could not connect', detail?: string): IpcError {
  return new IpcError({
    code: 'CONNECT',
    message,
    ...(detail ? { detail } : {}),
  })
}

function activeTabId(): string {
  return useTabsStore.getState().activeTabId
}

function useTransport(transport: 'websocket' | 'sse', url: string): void {
  useRequestStore.getState().setTransport(transport)
  useRequestStore.getState().setUrl(url)
}

describe('stream controller', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useStreamStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
  })

  it('does nothing for HTTP and asks for a URL before connecting a stream', async () => {
    await connectStream()

    expect(connectWebSocketMock).not.toHaveBeenCalled()
    expect(connectSseMock).not.toHaveBeenCalled()

    useTransport('websocket', '')
    await connectStream()

    expect(toastErrorMock).toHaveBeenCalledWith('Enter a WebSocket or SSE URL before connecting')
    expect(useStreamStore.getState().byTab[activeTabId()]).toBeUndefined()
  })

  it('opens a WebSocket, reports the connecting state and ignores duplicate connects', async () => {
    useTransport('websocket', 'wss://api.test/socket')
    let resolveOpened!: (opened: StreamOpened) => void
    let capturedInput: StreamConnectInput | null = null

    connectWebSocketMock.mockImplementation((input) => {
      capturedInput = input
      return new Promise((resolve) => {
        resolveOpened = resolve
      })
    })

    const pending = connectStream()
    const tabId = activeTabId()
    const connection = useStreamStore.getState().byTab[tabId]

    expect(connection?.status).toBe('connecting')
    expect(connection?.kind).toBe('websocket')
    expect(connection?.autoReconnect).toBe(true)
    expect(capturedInput).toMatchObject({
      connectionId: connection?.connectionId,
      autoReconnect: true,
      request: expect.objectContaining({
        transport: 'websocket',
        url: 'wss://api.test/socket',
      }),
    })

    await connectStream()
    expect(connectWebSocketMock).toHaveBeenCalledTimes(1)

    resolveOpened(makeOpened(connection?.connectionId ?? '', 'websocket'))
    await pending

    const opened = useStreamStore.getState().byTab[tabId]
    expect(opened?.status).toBe('open')
    expect(opened?.url).toBe('wss://api.test/socket')
    expect(opened?.opened?.status).toBe(101)
  })

  it('opens SSE and surfaces a typed connect failure', async () => {
    useTransport('sse', 'https://api.test/events')
    connectSseMock.mockResolvedValue(makeOpened('sse-1', 'sse'))

    await connectStream()

    expect(connectSseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: expect.any(String),
        autoReconnect: true,
        request: expect.objectContaining({ transport: 'sse', url: 'https://api.test/events' }),
      }),
    )
    expect(useStreamStore.getState().byTab[activeTabId()]?.status).toBe('open')

    useStreamStore.getState().reset()
    useRequestStore.getState().setTransport('sse')
    useRequestStore.getState().setUrl('https://api.test/broken')
    connectSseMock.mockRejectedValue(makeIpcError('Could not open the event stream', 'refused'))

    await connectStream()

    expect(useStreamStore.getState().byTab[activeTabId()]?.status).toBe('error')
    expect(useStreamStore.getState().byTab[activeTabId()]?.error).toBe(
      'Could not open the event stream',
    )
    expect(toastErrorMock).toHaveBeenCalledWith('CONNECT: Could not open the event stream', {
      description: 'refused',
    })
  })

  it('closes the transport that owns the connection and marks it closed', async () => {
    const websocket = useStreamStore.getState().begin(activeTabId(), 'websocket', true)
    useStreamStore.getState().opened(activeTabId(), makeOpened(websocket.connectionId, 'websocket'))
    closeWebSocketMock.mockResolvedValue(true)

    await disconnectStream()

    expect(closeWebSocketMock).toHaveBeenCalledWith(websocket.connectionId)
    expect(useStreamStore.getState().byTab[activeTabId()]?.status).toBe('closed')
    expect(useStreamStore.getState().byTab[activeTabId()]?.error).toBe('Connection closed')

    useStreamStore.getState().reset()
    const sse = useStreamStore.getState().begin(activeTabId(), 'sse', true)
    useStreamStore.getState().opened(activeTabId(), makeOpened(sse.connectionId, 'sse'))
    closeSseMock.mockResolvedValue(true)

    await disconnectStream()

    expect(closeSseMock).toHaveBeenCalledWith(sse.connectionId)
    expect(useStreamStore.getState().byTab[activeTabId()]?.status).toBe('closed')
  })

  it('reports close failures and still marks the connection closed', async () => {
    const connection = useStreamStore.getState().begin(activeTabId(), 'websocket', true)
    useStreamStore
      .getState()
      .opened(activeTabId(), makeOpened(connection.connectionId, 'websocket'))
    closeWebSocketMock.mockRejectedValue(makeIpcError('Could not close the connection'))

    await disconnectStream()

    expect(toastErrorMock).toHaveBeenCalledWith('CONNECT: Could not close the connection')
    expect(useStreamStore.getState().byTab[activeTabId()]?.status).toBe('closed')
  })

  it('reconnects with a fresh connection id', async () => {
    const previous = useStreamStore.getState().begin(activeTabId(), 'websocket', true)
    useStreamStore.getState().opened(activeTabId(), makeOpened(previous.connectionId, 'websocket'))
    useTransport('websocket', 'wss://api.test/socket')
    closeWebSocketMock.mockResolvedValue(true)
    connectWebSocketMock.mockImplementation(async (input) =>
      makeOpened(input.connectionId, 'websocket'),
    )

    await reconnectStream()

    expect(closeWebSocketMock).toHaveBeenCalledWith(previous.connectionId)
    expect(connectWebSocketMock).toHaveBeenCalledTimes(1)
    const current = useStreamStore.getState().byTab[activeTabId()]
    expect(current?.status).toBe('open')
    expect(current?.connectionId).not.toBe(previous.connectionId)
  })

  it('toggles SSE auto-reconnect live and rolls back on failure', async () => {
    const sse = useStreamStore.getState().begin(activeTabId(), 'sse', false)
    useStreamStore.getState().opened(activeTabId(), makeOpened(sse.connectionId, 'sse'))
    setSseAutoReconnectMock.mockResolvedValue(true)

    await setStreamAutoReconnect(activeTabId(), true)

    expect(setSseAutoReconnectMock).toHaveBeenCalledWith(sse.connectionId, true)
    expect(useStreamStore.getState().byTab[activeTabId()]?.autoReconnect).toBe(true)

    setSseAutoReconnectMock.mockRejectedValue(makeIpcError('Could not update auto-reconnect'))
    await setStreamAutoReconnect(activeTabId(), false)

    expect(useStreamStore.getState().byTab[activeTabId()]?.autoReconnect).toBe(true)
    expect(toastErrorMock).toHaveBeenCalledWith('CONNECT: Could not update auto-reconnect')

    useStreamStore.getState().reset()
    const websocket = useStreamStore.getState().begin(activeTabId(), 'websocket', false)
    useStreamStore.getState().opened(activeTabId(), makeOpened(websocket.connectionId, 'websocket'))

    await setStreamAutoReconnect(activeTabId(), true)

    expect(useStreamStore.getState().byTab[activeTabId()]?.autoReconnect).toBe(true)
    expect(setSseAutoReconnectMock).toHaveBeenCalledTimes(2)
  })

  it('sends only to open WebSockets with the correct encoding', async () => {
    expect(await sendStreamMessage('hello', 'text')).toBe(false)
    expect(toastErrorMock).toHaveBeenCalledWith('Connect before sending a message')
    expect(sendWebSocketMessageMock).not.toHaveBeenCalled()

    const connection = useStreamStore.getState().begin(activeTabId(), 'websocket', true)
    useStreamStore
      .getState()
      .opened(activeTabId(), makeOpened(connection.connectionId, 'websocket'))
    sendWebSocketMessageMock.mockResolvedValue(true)

    expect(await sendStreamMessage('hello', 'text')).toBe(true)
    expect(sendWebSocketMessageMock).toHaveBeenLastCalledWith(connection.connectionId, {
      kind: 'text',
      data: 'hello',
      encoding: 'utf8',
    })

    expect(await sendStreamMessage('aGk=', 'binary')).toBe(true)
    expect(sendWebSocketMessageMock).toHaveBeenLastCalledWith(connection.connectionId, {
      kind: 'binary',
      data: 'aGk=',
      encoding: 'base64',
    })

    sendWebSocketMessageMock.mockResolvedValue(false)
    expect(await sendStreamMessage('queued', 'text')).toBe(false)
    expect(toastErrorMock).toHaveBeenCalledWith('The outgoing message queue is full')

    sendWebSocketMessageMock.mockRejectedValue(makeIpcError('The connection is gone'))
    expect(await sendStreamMessage('lost', 'text')).toBe(false)
    expect(toastErrorMock).toHaveBeenCalledWith('CONNECT: The connection is gone')
  })

  it('closes every backend stream and clears frontend state even on failure', async () => {
    const connection = useStreamStore.getState().begin(activeTabId(), 'sse', true)
    useStreamStore.getState().opened(activeTabId(), makeOpened(connection.connectionId, 'sse'))
    closeAllStreamsMock.mockRejectedValue(makeIpcError('Could not close all streams'))

    await closeAllStreamConnections()

    expect(closeAllStreamsMock).toHaveBeenCalledTimes(1)
    expect(useStreamStore.getState().byTab).toEqual({})

    closeAllStreamsMock.mockResolvedValue(1)
    await closeAllStreamConnections()
    expect(useStreamStore.getState().byTab).toEqual({})
  })
})
