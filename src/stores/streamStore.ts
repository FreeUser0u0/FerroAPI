import { create } from 'zustand'
import type {
  BodyEncoding,
  StreamBatch,
  StreamDirection,
  StreamEventPayload,
  StreamKind,
  StreamMessageKind,
  StreamOpened,
  StreamStatus,
} from '@/types'

/** Live event log cap per connection; older messages are dropped. */
export const MAX_STREAM_EVENTS = 400

export interface StreamLogEntry {
  id: number
  direction: StreamDirection
  kind: StreamMessageKind
  data: string
  encoding: BodyEncoding
  bytes: number
  truncated: boolean
  at: number
  event?: string
  eventId?: string
  retry?: number
}

export interface StreamConnection {
  tabId: string
  connectionId: string
  kind: StreamKind
  url: string
  status: StreamStatus
  opened: StreamOpened | null
  autoReconnect: boolean
  attempt: number | null
  error: string | null
  messages: StreamLogEntry[]
  droppedMessages: number
  updatedAt: number
}

interface StreamState {
  byTab: Record<string, StreamConnection>
  begin: (tabId: string, kind: StreamKind, autoReconnect: boolean) => StreamConnection
  setAutoReconnect: (tabId: string, autoReconnect: boolean) => void
  opened: (tabId: string, opened: StreamOpened) => void
  failConnect: (tabId: string, message: string) => void
  applyBatch: (batch: StreamBatch) => void
  markClosed: (tabId: string, message?: string) => void
  remove: (tabId: string) => void
  clearMessages: (tabId: string) => void
  reset: () => void
}

let nextEventId = 1

function connectionFor(
  byTab: Record<string, StreamConnection>,
  connectionId: string,
): StreamConnection | null {
  return Object.values(byTab).find((connection) => connection.connectionId === connectionId) ?? null
}

function appendMessage(
  connection: StreamConnection,
  event: Extract<StreamEventPayload, { type: 'message' }>,
): StreamConnection {
  const entry: StreamLogEntry = {
    id: nextEventId++,
    direction: event.direction,
    kind: event.kind,
    data: event.data,
    encoding: event.encoding,
    bytes: event.bytes,
    truncated: event.truncated,
    at: event.at,
    ...(event.event ? { event: event.event } : {}),
    ...(event.eventId ? { eventId: event.eventId } : {}),
    ...(event.retry !== undefined ? { retry: event.retry } : {}),
  }

  const messages = [...connection.messages, entry]
  const overflow = Math.max(0, messages.length - MAX_STREAM_EVENTS)
  return {
    ...connection,
    messages: overflow > 0 ? messages.slice(overflow) : messages,
    droppedMessages: connection.droppedMessages + overflow,
    updatedAt: event.at,
  }
}

function applyStatus(
  connection: StreamConnection,
  event: Extract<StreamEventPayload, { type: 'status' }>,
): StreamConnection {
  return {
    ...connection,
    status: event.status,
    attempt: event.attempt ?? null,
    error: event.message ?? event.reason ?? null,
    updatedAt: event.at,
  }
}

export const useStreamStore = create<StreamState>()((set) => ({
  byTab: {},

  begin: (tabId, kind, autoReconnect) => {
    const connection: StreamConnection = {
      tabId,
      connectionId: crypto.randomUUID(),
      kind,
      url: '',
      status: 'connecting',
      opened: null,
      autoReconnect,
      attempt: null,
      error: null,
      messages: [],
      droppedMessages: 0,
      updatedAt: Date.now(),
    }

    set((state) => ({ byTab: { ...state.byTab, [tabId]: connection } }))
    return connection
  },

  setAutoReconnect: (tabId, autoReconnect) =>
    set((state) => {
      const connection = state.byTab[tabId]
      if (!connection) {
        return state
      }
      return { byTab: { ...state.byTab, [tabId]: { ...connection, autoReconnect } } }
    }),

  opened: (tabId, opened) =>
    set((state) => {
      const connection = state.byTab[tabId]
      if (!connection) {
        return state
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...connection,
            url: opened.url,
            opened,
            status: 'open',
            error: null,
            attempt: null,
            updatedAt: opened.openedAt,
          },
        },
      }
    }),

  failConnect: (tabId, message) =>
    set((state) => {
      const connection = state.byTab[tabId]
      if (!connection) {
        return state
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...connection,
            status: 'error',
            error: message,
            updatedAt: Date.now(),
          },
        },
      }
    }),

  applyBatch: (batch) =>
    set((state) => {
      const connection = connectionFor(state.byTab, batch.connectionId)
      if (!connection) {
        return state
      }

      let updated = connection
      for (const event of batch.events) {
        updated =
          event.type === 'message' ? appendMessage(updated, event) : applyStatus(updated, event)
      }

      return { byTab: { ...state.byTab, [connection.tabId]: updated } }
    }),

  markClosed: (tabId, message) =>
    set((state) => {
      const connection = state.byTab[tabId]
      if (!connection) {
        return state
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: {
            ...connection,
            status: 'closed',
            error: message ?? connection.error,
            updatedAt: Date.now(),
          },
        },
      }
    }),

  remove: (tabId) =>
    set((state) => {
      if (!state.byTab[tabId]) {
        return state
      }
      const byTab = { ...state.byTab }
      delete byTab[tabId]
      return { byTab }
    }),

  clearMessages: (tabId) =>
    set((state) => {
      const connection = state.byTab[tabId]
      if (!connection) {
        return state
      }
      return {
        byTab: {
          ...state.byTab,
          [tabId]: { ...connection, messages: [], droppedMessages: 0 },
        },
      }
    }),

  reset: () => set({ byTab: {} }),
}))
