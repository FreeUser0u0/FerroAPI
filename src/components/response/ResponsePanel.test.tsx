import { render, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpResponseMeta } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { readBodyChunk } from '@/lib/tauri/http'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useTabsStore } from '@/stores/tabsStore'
import { toast } from 'sonner'
import { ResponsePanel } from './ResponsePanel'

vi.mock('@/lib/tauri/http', () => ({
  readBodyChunk: vi.fn(),
  saveResponse: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}))

vi.mock('@/components/request/CodeEditor', async () => {
  const React = await import('react')

  return {
    CodeEditor: (props: { value: string; ariaLabel?: string }) =>
      React.createElement('textarea', {
        'aria-label': props.ariaLabel ?? 'Code editor',
        readOnly: true,
        value: props.value,
      }),
  }
})

const readBodyChunkMock = vi.mocked(readBodyChunk)
const toastErrorMock = vi.mocked(toast.error)

function makeMeta(preview: string): HttpResponseMeta {
  return {
    requestId: 'request-1',
    status: 200,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [],
    url: 'https://api.test/body',
    finalUrl: 'https://api.test/body',
    redirected: false,
    timing: { ttfbMs: 1, totalMs: 2 },
    size: { bodyBytes: 4096, headersBytes: 10 },
    contentType: 'text/plain',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview,
      previewTruncated: false,
      totalBytes: 4096,
    },
    receivedAt: 1_700_000_000_000,
  }
}

function setEvictedResponse(): void {
  const tabId = useTabsStore.getState().activeTabId
  useTabsStore.getState().patchResponse(tabId, (response) => ({
    ...response,
    meta: makeMeta(''),
    bodyEvicted: true,
    updatedAt: 1,
  }))
  const tab = useTabsStore.getState().tabs.find((candidate) => candidate.id === tabId)
  if (tab) {
    useResponseStore.setState(tab.response)
  }
}

function activeResponse() {
  const { activeTabId, tabs } = useTabsStore.getState()
  return tabs.find((tab) => tab.id === activeTabId)?.response
}

describe('ResponsePanel', () => {
  beforeEach(() => {
    readBodyChunkMock.mockReset()
    toastErrorMock.mockReset()
    useTabsStore.getState().reset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
  })

  it('reloads an evicted response preview on demand', async () => {
    setEvictedResponse()
    readBodyChunkMock.mockResolvedValue({
      requestId: 'request-1',
      offset: 0,
      data: 'restored response body',
      encoding: 'utf8',
      eof: true,
    })

    render(<ResponsePanel />)

    expect(screen.getByText('Preview removed to save memory')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload preview' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }))

    await waitFor(() => {
      expect(readBodyChunkMock).toHaveBeenCalledWith('request-1', 0, 4096)
    })
    await waitFor(() => {
      expect(screen.queryByText('Preview removed to save memory')).not.toBeInTheDocument()
    })
    expect(screen.getByLabelText('Response body')).toHaveValue('restored response body')
    expect(activeResponse()?.bodyEvicted).toBe(false)
    expect(activeResponse()?.meta?.body.preview).toBe('restored response body')
  })

  it('keeps the evicted notice when the cached response expired', async () => {
    setEvictedResponse()
    readBodyChunkMock.mockRejectedValue(
      new IpcError({ code: 'NOT_FOUND', message: 'The response expired' }),
    )

    render(<ResponsePanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }))

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('NOT_FOUND: The response expired')
    })
    expect(screen.getByText('Preview removed to save memory')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload preview' })).toBeEnabled()
    expect(activeResponse()?.bodyEvicted).toBe(true)
  })
})
