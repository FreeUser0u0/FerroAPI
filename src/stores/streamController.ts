import { toast } from 'sonner'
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
import type { StreamMessageKind } from '@/types'
import { useRequestStore } from './requestStore'
import { useStreamStore } from './streamStore'
import { useTabsStore } from './tabsStore'

const OPEN_STATUSES = new Set(['connecting', 'open', 'reconnecting'])

function activeTabId(): string {
  return useTabsStore.getState().activeTabId
}

function reportError(error: unknown, fallback: string): string {
  if (error instanceof IpcError) {
    const message = `${error.code}: ${error.message}`
    if (error.detail) {
      toast.error(message, { description: error.detail })
    } else {
      toast.error(message)
    }
    return error.message
  }

  const message = error instanceof Error ? error.message : fallback
  toast.error(fallback)
  return message
}

/** Open the live connection for the active tab, if its transport is not HTTP. */
export async function connectStream(tabId = activeTabId()): Promise<void> {
  const draft = useRequestStore.getState().draft
  const transport = draft.transport ?? 'http'
  if (transport === 'http') {
    return
  }

  const store = useStreamStore.getState()
  const existing = store.byTab[tabId]
  if (existing && OPEN_STATUSES.has(existing.status)) {
    return
  }

  if (draft.url.trim() === '') {
    toast.error('Enter a WebSocket or SSE URL before connecting')
    return
  }

  const autoReconnect = existing?.autoReconnect ?? true
  const connection = store.begin(tabId, transport, autoReconnect)
  const input = {
    connectionId: connection.connectionId,
    request: { ...draft, url: draft.url.trim() },
    autoReconnect,
  }

  try {
    const opened =
      transport === 'websocket' ? await connectWebSocket(input) : await connectSse(input)
    useStreamStore.getState().opened(tabId, opened)
  } catch (error) {
    useStreamStore
      .getState()
      .failConnect(tabId, error instanceof Error ? error.message : 'Connect failed')
    reportError(error, 'Could not open the live connection')
  }
}

export async function disconnectStream(tabId = activeTabId()): Promise<void> {
  const connection = useStreamStore.getState().byTab[tabId]
  if (!connection) {
    return
  }

  try {
    if (connection.kind === 'websocket') {
      await closeWebSocket(connection.connectionId)
    } else {
      await closeSse(connection.connectionId)
    }
  } catch (error) {
    reportError(error, 'Could not close the live connection')
  } finally {
    useStreamStore.getState().markClosed(tabId, 'Connection closed')
  }
}

export async function reconnectStream(tabId = activeTabId()): Promise<void> {
  await disconnectStream(tabId)
  await connectStream(tabId)
}

export async function setStreamAutoReconnect(
  tabId = activeTabId(),
  autoReconnect = false,
): Promise<void> {
  const connection = useStreamStore.getState().byTab[tabId]
  if (!connection) {
    return
  }

  useStreamStore.getState().setAutoReconnect(tabId, autoReconnect)
  if (connection.kind !== 'sse') {
    return
  }

  try {
    await setSseAutoReconnect(connection.connectionId, autoReconnect)
  } catch (error) {
    useStreamStore.getState().setAutoReconnect(tabId, !autoReconnect)
    reportError(error, 'Could not update auto-reconnect')
  }
}

/** Close every live backend connection and drop frontend stream state. */
export async function closeAllStreamConnections(): Promise<void> {
  try {
    await closeAllStreams()
  } catch {
    // Closing the workspace already stops the backend connections.
  } finally {
    useStreamStore.getState().reset()
  }
}

export async function sendStreamMessage(
  data: string,
  kind: StreamMessageKind,
  tabId = activeTabId(),
): Promise<boolean> {
  const connection = useStreamStore.getState().byTab[tabId]
  if (!connection || connection.status !== 'open') {
    toast.error('Connect before sending a message')
    return false
  }

  try {
    const queued = await sendWebSocketMessage(connection.connectionId, {
      kind,
      data,
      encoding: kind === 'binary' ? 'base64' : 'utf8',
    })
    if (!queued) {
      toast.error('The outgoing message queue is full')
    }
    return queued
  } catch (error) {
    reportError(error, 'Could not send the message')
    return false
  }
}
