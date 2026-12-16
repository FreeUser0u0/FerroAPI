import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamBatch, StreamConnectInput } from '@/types'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useStreamStore } from '@/stores/streamStore'
import { useTabsStore } from '@/stores/tabsStore'
import { useUiStore } from '@/stores/uiStore'
import App from './App'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type StreamHandler = (event: { payload: StreamBatch }) => void

let streamHandler: StreamHandler | null = null

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function asRecord(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return {}
  }

  return args as Record<string, unknown>
}

function installBackend(): void {
  invokeMock.mockImplementation((command, args) => {
    switch (command) {
      case 'stream_ws_connect': {
        const input = asRecord(args).input as StreamConnectInput
        return Promise.resolve({
          connectionId: input.connectionId,
          kind: 'websocket',
          url: input.request.url,
          status: 101,
          statusText: 'Switching Protocols',
          headers: [],
          contentType: null,
          openedAt: 1,
        })
      }
      case 'stream_sse_connect': {
        const input = asRecord(args).input as StreamConnectInput
        return Promise.resolve({
          connectionId: input.connectionId,
          kind: 'sse',
          url: input.request.url,
          status: 200,
          statusText: 'OK',
          headers: [{ name: 'content-type', value: 'text/event-stream' }],
          contentType: 'text/event-stream',
          openedAt: 1,
        })
      }
      case 'stream_ws_send':
        return Promise.resolve(true)
      case 'stream_ws_close':
      case 'stream_sse_close':
      case 'stream_set_auto_reconnect':
        return Promise.resolve(true)
      case 'stream_close_all':
        return Promise.resolve(0)
      default:
        return Promise.reject(new Error(`Unexpected command: ${command}`))
    }
  })
}

function fireStreamBatch(batch: StreamBatch): void {
  const handler = streamHandler
  if (!handler) {
    throw new Error('The stream event listener was not subscribed')
  }

  act(() => {
    handler({ payload: batch })
  })
}

function requestBuilder(): HTMLElement {
  return screen.getByRole('region', { name: 'Request builder' })
}

function liveViewer(): HTMLElement {
  return screen.getByRole('region', { name: 'Live connection viewer' })
}

function activeConnection() {
  return useStreamStore.getState().byTab[useTabsStore.getState().activeTabId]
}

describe('live stream UI', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    listenMock.mockReset()
    streamHandler = null

    useStreamStore.getState().reset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useUiStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    listenMock.mockImplementation((event, handler) => {
      if (event === 'stream:event') {
        streamHandler = handler as unknown as StreamHandler
      }
      return Promise.resolve(() => undefined)
    })
  })

  it('connects, receives, sends and closes a WebSocket', async () => {
    installBackend()
    render(<App />)

    expect(screen.getByLabelText('Request transport')).toHaveValue('http')
    expect(screen.getByLabelText('HTTP method')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Request transport'), {
      target: { value: 'websocket' },
    })

    expect(screen.queryByLabelText('HTTP method')).not.toBeInTheDocument()
    expect(useRequestStore.getState().draft.transport).toBe('websocket')
    expect(within(requestBuilder()).getByRole('button', { name: 'Connect' })).toBeEnabled()
    expect(liveViewer()).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'wss://api.test/socket' },
    })
    fireEvent.click(within(requestBuilder()).getByRole('button', { name: 'Connect' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_ws_connect', {
        input: expect.objectContaining({
          connectionId: expect.any(String),
          autoReconnect: true,
          request: expect.objectContaining({
            transport: 'websocket',
            method: 'GET',
            url: 'wss://api.test/socket',
          }),
        }),
      })
    })
    await waitFor(() => {
      expect(activeConnection()?.status).toBe('open')
    })

    const connection = activeConnection()
    expect(connection?.connectionId).toBeTruthy()
    const connectionId = connection?.connectionId ?? ''

    expect(screen.getByLabelText('Request URL')).toBeDisabled()
    expect(screen.getByLabelText('Request transport')).toBeDisabled()
    expect(within(requestBuilder()).getByRole('button', { name: 'Disconnect' })).toBeEnabled()
    expect(within(liveViewer()).getByText('Open')).toBeInTheDocument()
    expect(within(liveViewer()).getByText('wss://api.test/socket')).toBeInTheDocument()

    await waitFor(() => {
      expect(streamHandler).not.toBeNull()
    })

    fireStreamBatch({
      connectionId,
      events: [
        {
          type: 'message',
          connectionId,
          direction: 'in',
          kind: 'text',
          data: 'hello from the server',
          encoding: 'utf8',
          bytes: 21,
          truncated: false,
          at: 10,
        },
        {
          type: 'message',
          connectionId,
          direction: 'in',
          kind: 'text',
          data: 'named event',
          encoding: 'utf8',
          bytes: 11,
          truncated: false,
          at: 11,
          event: 'greeting',
          eventId: '42',
          retry: 1500,
        },
      ],
    })

    expect(await within(liveViewer()).findByText('hello from the server')).toBeInTheDocument()
    expect(within(liveViewer()).getByText('event: greeting')).toBeInTheDocument()
    expect(within(liveViewer()).getByText('id: 42')).toBeInTheDocument()
    expect(within(liveViewer()).getByText('retry: 1500ms')).toBeInTheDocument()

    fireEvent.change(within(liveViewer()).getByLabelText('Outgoing message kind'), {
      target: { value: 'binary' },
    })
    fireEvent.change(within(liveViewer()).getByLabelText('WebSocket message'), {
      target: { value: 'aGk=' },
    })
    fireEvent.click(within(liveViewer()).getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_ws_send', {
        connectionId,
        message: { kind: 'binary', data: 'aGk=', encoding: 'base64' },
      })
    })
    await waitFor(() => {
      expect(within(liveViewer()).getByLabelText('WebSocket message')).toHaveValue('')
    })

    fireEvent.click(within(requestBuilder()).getByRole('button', { name: 'Disconnect' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_ws_close', { connectionId })
    })
    await waitFor(() => {
      expect(activeConnection()?.status).toBe('closed')
    })
    expect(screen.getByLabelText('Request URL')).toBeEnabled()
    expect(within(requestBuilder()).getByRole('button', { name: 'Connect' })).toBeEnabled()
    expect(within(liveViewer()).getByText('Closed')).toBeInTheDocument()
  })

  it('toggles SSE auto-reconnect live and disconnects when switching transport', async () => {
    installBackend()
    render(<App />)

    fireEvent.change(screen.getByLabelText('Request transport'), { target: { value: 'sse' } })
    fireEvent.change(screen.getByLabelText('Request URL'), {
      target: { value: 'https://api.test/events' },
    })
    fireEvent.click(within(requestBuilder()).getByRole('button', { name: 'Connect' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_sse_connect', {
        input: expect.objectContaining({
          autoReconnect: true,
          request: expect.objectContaining({ transport: 'sse', url: 'https://api.test/events' }),
        }),
      })
    })
    await waitFor(() => {
      expect(activeConnection()?.status).toBe('open')
    })

    const connectionId = activeConnection()?.connectionId ?? ''
    const toggle = within(liveViewer()).getByRole('checkbox', { name: 'Auto-reconnect' })
    expect(toggle).toBeChecked()

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_set_auto_reconnect', {
        connectionId,
        autoReconnect: false,
      })
    })
    expect(activeConnection()?.autoReconnect).toBe(false)
    expect(toggle).not.toBeChecked()

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_set_auto_reconnect', {
        connectionId,
        autoReconnect: true,
      })
    })
    expect(activeConnection()?.autoReconnect).toBe(true)
    expect(toggle).toBeChecked()

    fireStreamBatch({
      connectionId,
      events: [
        {
          type: 'status',
          connectionId,
          status: 'reconnecting',
          at: 20,
          reason: 'The stream closed',
          attempt: 2,
        },
      ],
    })

    expect(await within(liveViewer()).findByText('Reconnecting · attempt 2')).toBeInTheDocument()
    expect(within(liveViewer()).getByRole('alert')).toHaveTextContent('The stream closed')

    fireStreamBatch({
      connectionId,
      events: [
        {
          type: 'status',
          connectionId,
          status: 'open',
          at: 21,
        },
      ],
    })

    expect(within(liveViewer()).getByText('Open')).toBeInTheDocument()
    expect(within(liveViewer()).queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Request transport'), { target: { value: 'http' } })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('stream_sse_close', { connectionId })
    })
    await waitFor(() => {
      expect(activeConnection()).toBeUndefined()
    })
    expect(screen.getByRole('region', { name: 'Response viewer' })).toBeInTheDocument()
    expect(screen.getByLabelText('HTTP method')).toBeInTheDocument()
  })
})
