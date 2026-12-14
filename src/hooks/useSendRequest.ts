import { useCallback } from 'react'
import { toast } from 'sonner'
import { IpcError } from '@/lib/tauri/client'
import { cancelRequest, sendRequest } from '@/lib/tauri/http'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore, type ResponseFailure } from '@/stores/responseStore'
import { finishTabSend } from '@/stores/tabSession'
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

    const tabId = useTabsStore.getState().activeTabId
    const requestId = crypto.randomUUID()
    const request = { ...draft, url: draft.url.trim() }

    useRequestStore.getState().beginSend(requestId)
    useResponseStore.getState().start()

    try {
      const meta = await sendRequest({ requestId, request })
      if (useTabsStore.getState().activeTabId === tabId) {
        useResponseStore.getState().succeed(meta)
      }
    } catch (error) {
      const failure = toResponseFailure(error)
      if (useTabsStore.getState().activeTabId === tabId) {
        useResponseStore.getState().fail(failure)
      }
      reportFailure(failure)
    } finally {
      finishTabSend(tabId)
    }
  }, [])

  const cancel = useCallback(async () => {
    const { sending, requestId } = useRequestStore.getState()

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
