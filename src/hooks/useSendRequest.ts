import { useCallback } from 'react'
import { toast } from 'sonner'
import { IpcError } from '@/lib/tauri/client'
import { cancelRequest, sendRequest } from '@/lib/tauri/http'
import { useHistoryStore } from '@/stores/historyStore'
import { useRequestStore } from '@/stores/requestStore'
import type { HttpResponseMeta, RequestFile, RequestHistoryEntry } from '@/types'
import type { ResponseFailure } from '@/stores/responseStore'
import { connectStream, disconnectStream } from '@/stores/streamController'
import {
  beginTabResponse,
  failTabResponse,
  finishTabSend,
  succeedTabResponse,
} from '@/stores/tabSession'
import { useTabsStore } from '@/stores/tabsStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'

function toResponseFailure(error: unknown): ResponseFailure {
  if (error instanceof IpcError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.detail ? { detail: error.detail } : {}),
    }
  }

  return {
    code: 'INTERNAL',
    message: error instanceof Error ? error.message : 'Unexpected error',
  }
}

function reportFailure(failure: ResponseFailure): void {
  toast.error(
    `${failure.code}: ${failure.message}`,
    failure.detail ? { description: failure.detail } : undefined,
  )
}

type HistoryEntryDraft = Pick<
  RequestHistoryEntry,
  'method' | 'url' | 'workspaceRoot' | 'requestPath' | 'requestName' | 'timestamp'
>

function historyBase(request: RequestFile, tabId: string, timestamp: number): HistoryEntryDraft {
  const tabs = useTabsStore.getState()
  const tab = tabs.tabs.find((candidate) => candidate.id === tabId)
  const workspaceRoot = useWorkspaceStore.getState().info?.root ?? null

  return {
    method: request.method,
    url: request.url,
    workspaceRoot,
    requestPath: workspaceRoot && tab?.path ? tab.path : null,
    requestName: tab?.name ?? null,
    timestamp,
  }
}

function recordSuccessfulSend(request: RequestFile, tabId: string, meta: HttpResponseMeta): void {
  useHistoryStore.getState().record({
    id: crypto.randomUUID(),
    ...historyBase(request, tabId, meta.receivedAt > 0 ? meta.receivedAt : Date.now()),
    status: meta.status,
    statusText: meta.statusText,
    durationMs: meta.timing.totalMs,
    errorCode: null,
  })
}

function recordFailedSend(
  request: RequestFile,
  tabId: string,
  failure: ResponseFailure,
  startedAt: number,
): void {
  const now = Date.now()
  useHistoryStore.getState().record({
    id: crypto.randomUUID(),
    ...historyBase(request, tabId, now),
    status: null,
    statusText: null,
    durationMs: Math.max(0, now - startedAt),
    errorCode: failure.code,
  })
}

export interface SendRequestController {
  send: () => Promise<void>
  cancel: () => Promise<void>
}

export function useSendRequest(): SendRequestController {
  const send = useCallback(async () => {
    const { draft, sending } = useRequestStore.getState()

    if (sending) {
      return
    }

    if (draft.url.trim() === '') {
      toast.error('Enter a request URL before sending')
      return
    }

    if ((draft.transport ?? 'http') !== 'http') {
      await connectStream()
      return
    }

    const tabId = useTabsStore.getState().activeTabId
    const requestId = crypto.randomUUID()
    const request = { ...draft, url: draft.url.trim() }

    useRequestStore.getState().beginSend(requestId)
    beginTabResponse(tabId)
    const startedAt = Date.now()

    try {
      const meta = await sendRequest({ requestId, request })
      succeedTabResponse(tabId, meta)
      recordSuccessfulSend(request, tabId, meta)
    } catch (error) {
      const failure = toResponseFailure(error)
      failTabResponse(tabId, failure)
      recordFailedSend(request, tabId, failure, startedAt)
      reportFailure(failure)
    } finally {
      finishTabSend(tabId)
    }
  }, [])

  const cancel = useCallback(async () => {
    const { draft, sending, requestId } = useRequestStore.getState()

    if ((draft.transport ?? 'http') !== 'http') {
      await disconnectStream()
      return
    }

    if (!sending || !requestId) {
      return
    }

    try {
      const cancelled = await cancelRequest(requestId)

      if (cancelled) {
        toast.info('Cancelling request…')
      } else {
        toast.info('Request is no longer running')
      }
    } catch (error) {
      reportFailure(toResponseFailure(error))
    }
  }, [])

  return { send, cancel }
}
