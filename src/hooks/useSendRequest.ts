import { useCallback } from 'react'
import { toast } from 'sonner'
import { IpcError } from '@/lib/tauri/client'
import { cancelRequest, sendRequest } from '@/lib/tauri/http'
import { useRequestStore } from '@/stores/requestStore'
import type { ResponseFailure } from '@/stores/responseStore'
import { connectStream, disconnectStream } from '@/stores/streamController'
import {
  beginTabResponse,
  failTabResponse,
  finishTabSend,
  succeedTabResponse,
} from '@/stores/tabSession'
import { useTabsStore } from '@/stores/tabsStore'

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

    try {
      const meta = await sendRequest({ requestId, request })
      succeedTabResponse(tabId, meta)
    } catch (error) {
      const failure = toResponseFailure(error)
      failTabResponse(tabId, failure)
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
