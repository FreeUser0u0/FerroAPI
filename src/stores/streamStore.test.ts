import { beforeEach, describe, expect, it } from 'vitest'
import type { StreamOpened } from '@/types'
import { MAX_STREAM_EVENTS, useStreamStore } from './streamStore'

function opened(connectionId: string): StreamOpened {
  return {
    connectionId,
    kind: 'websocket',
    url: 'wss://api.test/socket',
    status: 101,
    statusText: 'Switching Protocols',
    headers: [],
    contentType: null,
    openedAt: 1_700_000_000_000,
  }
}

describe('stream store', () => {
  beforeEach(() => {
    useStreamStore.getState().reset()
  })

  it('creates one connecting entry per tab and tracks the reconnect preference', () => {
    const first = useStreamStore.getState().begin('tab-a', 'websocket', false)
    const second = useStreamStore.getState().begin('tab-b', 'sse', true)

    expect(first.connectionId).not.toBe(second.connectionId)
    expect(first.status).toBe('connecting')
    expect(first.kind).toBe('websocket')
    expect(first.autoReconnect).toBe(false)
    expect(useStreamStore.getState().byTab['tab-b']?.autoReconnect).toBe(true)

    useStreamStore.getState().setAutoReconnect('tab-a', true)
    expect(useStreamStore.getState().byTab['tab-a']?.autoReconnect).toBe(true)

    useStreamStore.getState().setAutoReconnect('missing', true)
    expect(useStreamStore.getState().byTab['missing']).toBeUndefined()
  })

  it('records the handshake, failures and closure for a tab', () => {
    const connection = useStreamStore.getState().begin('tab-a', 'websocket', true)

    useStreamStore.getState().opened('tab-a', opened(connection.connectionId))

    let current = useStreamStore.getState().byTab['tab-a']
    expect(current?.status).toBe('open')
    expect(current?.url).toBe('wss://api.test/socket')
    expect(current?.opened?.status).toBe(101)
    expect(current?.error).toBeNull()

    useStreamStore.getState().failConnect('tab-a', 'Connection refused')
    current = useStreamStore.getState().byTab['tab-a']
    expect(current?.status).toBe('error')
    expect(current?.error).toBe('Connection refused')

    useStreamStore.getState().markClosed('tab-a')
    current = useStreamStore.getState().byTab['tab-a']
    expect(current?.status).toBe('closed')
    expect(current?.error).toBe('Connection refused')

    useStreamStore.getState().markClosed('tab-a', 'Closed by the server')
    expect(useStreamStore.getState().byTab['tab-a']?.error).toBe('Closed by the server')
  })

  it('applies batched messages and status events only to their connection', () => {
    const first = useStreamStore.getState().begin('tab-a', 'websocket', true)
    const second = useStreamStore.getState().begin('tab-b', 'sse', true)

    useStreamStore.getState().applyBatch({
      connectionId: first.connectionId,
      events: [
        {
          type: 'message',
          connectionId: first.connectionId,
          direction: 'in',
          kind: 'text',
          data: 'hello',
          encoding: 'utf8',
          bytes: 5,
          truncated: false,
          at: 100,
          event: 'greeting',
          eventId: '42',
          retry: 1500,
        },
        {
          type: 'status',
          connectionId: first.connectionId,
          status: 'reconnecting',
          at: 200,
          reason: 'The stream closed',
          attempt: 2,
        },
      ],
    })

    const firstState = useStreamStore.getState().byTab['tab-a']
    expect(firstState?.messages).toHaveLength(1)
    expect(firstState?.messages[0]).toMatchObject({
      direction: 'in',
      kind: 'text',
      data: 'hello',
      bytes: 5,
      event: 'greeting',
      eventId: '42',
      retry: 1500,
    })
    expect(firstState?.status).toBe('reconnecting')
    expect(firstState?.attempt).toBe(2)
    expect(firstState?.error).toBe('The stream closed')
    expect(firstState?.updatedAt).toBe(200)

    expect(useStreamStore.getState().byTab['tab-b']?.messages).toHaveLength(0)

    useStreamStore.getState().applyBatch({
      connectionId: 'unknown',
      events: [
        {
          type: 'status',
          connectionId: 'unknown',
          status: 'closed',
          at: 300,
        },
      ],
    })
    expect(useStreamStore.getState().byTab['tab-b']?.status).toBe('connecting')
    expect(useStreamStore.getState().byTab['tab-a']?.status).toBe('reconnecting')

    useStreamStore.getState().applyBatch({
      connectionId: second.connectionId,
      events: [
        {
          type: 'status',
          connectionId: second.connectionId,
          status: 'error',
          at: 400,
          message: 'The server rejected the stream',
        },
      ],
    })
    const secondState = useStreamStore.getState().byTab['tab-b']
    expect(secondState?.status).toBe('error')
    expect(secondState?.error).toBe('The server rejected the stream')
    expect(secondState?.attempt).toBeNull()
  })

  it('keeps the newest messages and reports the dropped count', () => {
    const connection = useStreamStore.getState().begin('tab-a', 'sse', true)
    const events = Array.from({ length: MAX_STREAM_EVENTS + 5 }, (_, index) => ({
      type: 'message' as const,
      connectionId: connection.connectionId,
      direction: 'in' as const,
      kind: 'text' as const,
      data: String(index),
      encoding: 'utf8' as const,
      bytes: 1,
      truncated: false,
      at: index,
    }))

    useStreamStore.getState().applyBatch({ connectionId: connection.connectionId, events })

    const current = useStreamStore.getState().byTab['tab-a']
    expect(current?.messages).toHaveLength(MAX_STREAM_EVENTS)
    expect(current?.messages[0]?.data).toBe('5')
    expect(current?.messages.at(-1)?.data).toBe(String(MAX_STREAM_EVENTS + 4))
    expect(current?.droppedMessages).toBe(5)

    useStreamStore.getState().clearMessages('tab-a')
    expect(useStreamStore.getState().byTab['tab-a']?.messages).toHaveLength(0)
    expect(useStreamStore.getState().byTab['tab-a']?.droppedMessages).toBe(0)

    useStreamStore.getState().remove('tab-a')
    expect(useStreamStore.getState().byTab['tab-a']).toBeUndefined()
  })
})
