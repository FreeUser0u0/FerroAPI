import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { StreamBatch, StreamConnectInput, StreamOpened, WsOutgoing } from '@/types'
import { invokeCommand } from './client'

export function connectWebSocket(input: StreamConnectInput): Promise<StreamOpened> {
  return invokeCommand<StreamOpened>('stream_ws_connect', { input })
}

export function sendWebSocketMessage(connectionId: string, message: WsOutgoing): Promise<boolean> {
  return invokeCommand<boolean>('stream_ws_send', { connectionId, message })
}

export function closeWebSocket(connectionId: string): Promise<boolean> {
  return invokeCommand<boolean>('stream_ws_close', { connectionId })
}

export function connectSse(input: StreamConnectInput): Promise<StreamOpened> {
  return invokeCommand<StreamOpened>('stream_sse_connect', { input })
}

export function closeSse(connectionId: string): Promise<boolean> {
  return invokeCommand<boolean>('stream_sse_close', { connectionId })
}

export function setSseAutoReconnect(
  connectionId: string,
  autoReconnect: boolean,
): Promise<boolean> {
  return invokeCommand<boolean>('stream_set_auto_reconnect', { connectionId, autoReconnect })
}

export function closeAllStreams(): Promise<number> {
  return invokeCommand<number>('stream_close_all')
}

/** Subscribe to batched live connection events. */
export function onStreamEvent(handler: (batch: StreamBatch) => void): Promise<UnlistenFn> {
  return listen<StreamBatch>('stream:event', (event) => handler(event.payload))
}
