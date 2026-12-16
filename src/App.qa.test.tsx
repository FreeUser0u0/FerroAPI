import { invoke } from '@tauri-apps/api/core'
import { save } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ChangeEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpResponseMeta } from '@/types'
import { useRequestStore } from '@/stores/requestStore'
import { useResponseStore } from '@/stores/responseStore'
import { useUiStore } from '@/stores/uiStore'
import App from './App'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: vi.fn(),
}))

vi.mock('@/components/request/CodeEditor', async () => {
  const React = await import('react')

  return {
    CodeEditor: (props: {
      value: string
      onChange?: (value: string) => void
      readOnly?: boolean
      ariaLabel?: string
    }) =>
      React.createElement('textarea', {
        'aria-label': props.ariaLabel ?? 'Code editor',
        readOnly: props.readOnly,
        value: props.value,
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) => props.onChange?.(event.target.value),
      }),
  }
})

const invokeMock = vi.mocked(invoke)
const saveMock = vi.mocked(save)

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function makeResponseMeta(overrides: Partial<HttpResponseMeta> = {}): HttpResponseMeta {
  return {
    requestId: 'qa-request-id',
    status: 200,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [{ name: 'content-type', value: 'text/plain' }],
    url: 'https://api.test/qa',
    finalUrl: 'https://api.test/qa',
    redirected: false,
    timing: { ttfbMs: 10, totalMs: 20 },
    size: { bodyBytes: 2, headersBytes: 20 },
    contentType: 'text/plain',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview: 'ok',
      previewTruncated: false,
      totalBytes: 2,
    },
    receivedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function typeUrl(value: string): void {
  fireEvent.change(screen.getByLabelText('Request URL'), { target: { value } })
}

function clickSend(): void {
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
}

describe('Phase 1 IPC seam QA', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    saveMock.mockReset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useUiStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
  })

  it('sends the exact SendRequestInput for a POST with header, auth and JSON body', async () => {
    invokeMock.mockResolvedValue(makeResponseMeta())

    render(<App />)

    fireEvent.change(screen.getByLabelText('HTTP method'), { target: { value: 'POST' } })
    typeUrl('https://api.test/qa')

    fireEvent.click(screen.getByRole('tab', { name: 'Headers' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add header' }))
    fireEvent.change(screen.getByLabelText('Request header key 1'), {
      target: { value: 'X-QA' },
    })
    fireEvent.change(screen.getByLabelText('Request header value 1'), {
      target: { value: 'yes' },
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Auth' }))
    fireEvent.change(screen.getByLabelText('Auth type'), { target: { value: 'bearer' } })
    fireEvent.change(screen.getByLabelText('Token'), { target: { value: 'qa-token' } })

    fireEvent.click(screen.getByRole('tab', { name: 'Body' }))
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    fireEvent.change(screen.getByLabelText('Request body'), {
      target: { value: '{"qa":true}' },
    })

    clickSend()

    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()

    expect(invokeMock).toHaveBeenCalledWith('http_send', {
      input: {
        requestId: expect.any(String),
        request: {
          version: 1,
          method: 'POST',
          url: 'https://api.test/qa',
          params: [],
          headers: [{ key: 'X-QA', value: 'yes', enabled: true }],
          auth: { type: 'bearer', token: 'qa-token' },
          body: { type: 'json', raw: '{"qa":true}' },
          transport: 'http',
        },
      },
    })
  })

  it('keeps a disabled query param in the draft but excludes it from the outgoing URL', async () => {
    invokeMock.mockResolvedValue(makeResponseMeta())

    render(<App />)

    typeUrl('https://api.test/search?keep=1&drop=2')
    fireEvent.click(screen.getByLabelText('Enable Query parameter 2'))

    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/search?keep=1')

    clickSend()

    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()

    expect(invokeMock).toHaveBeenCalledWith('http_send', {
      input: {
        requestId: expect.any(String),
        request: {
          version: 1,
          method: 'GET',
          url: 'https://api.test/search',
          params: [
            { key: 'keep', value: '1', enabled: true },
            { key: 'drop', value: '2', enabled: false },
          ],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          transport: 'http',
        },
      },
    })
  })

  it('shows the truncation notice for a truncated text preview', async () => {
    invokeMock.mockResolvedValue(
      makeResponseMeta({
        url: 'https://api.test/big',
        finalUrl: 'https://api.test/big',
        contentType: 'text/plain',
        size: { bodyBytes: 2 * 1024 * 1024, headersBytes: 20 },
        body: {
          kind: 'text',
          encoding: 'utf8',
          preview: 'first part',
          previewTruncated: true,
          totalBytes: 2 * 1024 * 1024,
        },
      }),
    )

    render(<App />)

    typeUrl('https://api.test/big')
    clickSend()

    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()
    expect(
      await screen.findByText(
        /Showing a truncated preview of 2 MB\. Save the response to get the full body\./,
      ),
    ).toBeInTheDocument()
    expect(screen.getByLabelText('Response body')).toHaveValue('first part')
  })

  it('renders a binary response and saves it through the dialog and IPC', async () => {
    invokeMock
      .mockResolvedValueOnce(
        makeResponseMeta({
          url: 'https://api.test/file',
          finalUrl: 'https://api.test/file',
          contentType: 'application/octet-stream',
          size: { bodyBytes: 4, headersBytes: 30 },
          body: {
            kind: 'binary',
            encoding: 'base64',
            preview: '//4B',
            previewTruncated: false,
            totalBytes: 4,
          },
        }),
      )
      .mockResolvedValueOnce({ path: 'C:\\temp\\response.bin', bytes: 4 })
    saveMock.mockResolvedValue('C:\\temp\\response.bin')

    render(<App />)

    typeUrl('https://api.test/file')
    clickSend()

    expect(await screen.findByText('Binary response')).toBeInTheDocument()
    expect(screen.queryByLabelText('Response body')).not.toBeInTheDocument()
    expect(screen.queryByText('//4B')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save response' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('http_response_save', {
        requestId: 'qa-request-id',
        destPath: 'C:\\temp\\response.bin',
      })
    })
    expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: 'response.bin' }))
  })

  it('does not call http_response_save when the save dialog is cancelled', async () => {
    invokeMock.mockResolvedValue(makeResponseMeta())
    saveMock.mockResolvedValue(null)

    render(<App />)

    typeUrl('https://api.test/qa')
    clickSend()

    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save response body' }))

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(1)
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save response body' })).toBeEnabled()
    })
    expect(invokeMock.mock.calls.some(([command]) => command === 'http_response_save')).toBe(false)
  })

  it('surfaces a NOT_FOUND save failure from the backend', async () => {
    invokeMock
      .mockResolvedValueOnce(makeResponseMeta())
      .mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'No cached response' })
    saveMock.mockResolvedValue('C:\\temp\\response.txt')

    render(<App />)

    typeUrl('https://api.test/qa')
    clickSend()

    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save response body' }))

    expect(await screen.findByText('NOT_FOUND: No cached response')).toBeInTheDocument()
  })
})
