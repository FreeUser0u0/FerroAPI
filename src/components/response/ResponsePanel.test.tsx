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

  it('renders and copies redacted metadata without cookie headers or secrets', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    })
    const fakeSecret = 'FAKE_DESKTOP_SECRET_7b31'
    const meta = makeMeta('token=[REDACTED]')
    meta.headers = [
      { name: 'x-echo-secret', value: 'env=[REDACTED]' },
      { name: 'content-type', value: 'text/plain; x=[REDACTED]' },
    ]
    meta.url = 'https://api.test/echo?apiKey=[REDACTED]'
    meta.finalUrl = meta.url
    meta.contentType = 'text/plain; x=[REDACTED]'
    meta.statusText = 'OK [REDACTED]'

    const tabId = useTabsStore.getState().activeTabId
    useTabsStore.getState().patchResponse(tabId, (response) => ({
      ...response,
      meta,
      loading: false,
      error: null,
      activeTab: 'headers',
      updatedAt: 1,
    }))
    const tab = useTabsStore.getState().tabs.find((candidate) => candidate.id === tabId)
    if (tab) {
      useResponseStore.setState(tab.response)
    }

    render(<ResponsePanel />)

    expect(screen.getByText('x-echo-secret')).toBeInTheDocument()
    expect(screen.getByText('env=[REDACTED]')).toBeInTheDocument()
    expect(screen.queryByText(/set-cookie/i)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain(fakeSecret)

    fireEvent.click(screen.getByRole('button', { name: 'Copy response headers' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(1))
    const copiedHeaders = writeTextMock.mock.calls[0]?.[0] as string
    expect(copiedHeaders).toContain('x-echo-secret: env=[REDACTED]')
    expect(copiedHeaders).not.toMatch(/set-cookie/i)
    expect(copiedHeaders).not.toContain(fakeSecret)

    fireEvent.click(screen.getByRole('tab', { name: /Body/ }))
    expect(screen.getByLabelText('Response body')).toHaveValue('token=[REDACTED]')
    expect(document.body.textContent).not.toContain(fakeSecret)

    fireEvent.click(screen.getByRole('button', { name: 'Copy response body' }))
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledTimes(2))
    expect(writeTextMock.mock.calls[1]?.[0]).toBe('token=[REDACTED]')
  })
})
