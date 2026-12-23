import { invoke } from '@tauri-apps/api/core'
import { save } from '@tauri-apps/plugin-dialog'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
    CodeEditor: (props: { value: string; readOnly?: boolean; ariaLabel?: string }) =>
      React.createElement('textarea', {
        'aria-label': props.ariaLabel ?? 'Code editor',
        readOnly: props.readOnly,
        value: props.value,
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
    requestId: 'test-request-id',
    status: 201,
    statusText: 'Created',
    httpVersion: 'HTTP/1.1',
    headers: [
      { name: 'content-type', value: 'application/json; charset=utf-8' },
      { name: 'x-request-id', value: 'req-42' },
    ],
    url: 'https://api.test/users?page=2',
    finalUrl: 'https://api.test/users?page=2',
    redirected: false,
    timing: { ttfbMs: 80, totalMs: 120 },
    size: { bodyBytes: 2048, headersBytes: 320 },
    contentType: 'application/json; charset=utf-8',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview: '{"ok":true}',
      previewTruncated: false,
      totalBytes: 2048,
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

describe('App request flow', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    saveMock.mockReset()
    useRequestStore.getState().reset()
    useResponseStore.getState().reset()
    useUiStore.getState().reset()

    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
  })

  it('sends the draft with its parsed params and renders the response', async () => {
    invokeMock.mockResolvedValue(makeResponseMeta())

    render(<App />)

    typeUrl('https://api.test/users?page=2')
    clickSend()

    expect(await screen.findByLabelText('Status 201 Created')).toBeInTheDocument()
    expect(screen.getByText('120 ms')).toBeInTheDocument()
    expect(await screen.findByLabelText('Response body')).toHaveValue('{\n  "ok": true\n}')

    const responseRegion = screen.getByRole('region', { name: 'Response viewer' })
    fireEvent.click(within(responseRegion).getByRole('tab', { name: /Headers/ }))

    expect(within(responseRegion).getByText('x-request-id')).toBeInTheDocument()
    expect(within(responseRegion).queryByText('set-cookie')).not.toBeInTheDocument()
    expect(responseRegion.textContent).not.toMatch(/set-cookie/i)

    expect(invokeMock).toHaveBeenCalledWith(
      'http_send',
      expect.objectContaining({
        input: expect.objectContaining({
          requestId: expect.any(String),
          request: expect.objectContaining({
            method: 'GET',
            url: 'https://api.test/users',
            params: [{ key: 'page', value: '2', enabled: true }],
          }),
        }),
      }),
    )
  })

  it('shows current body copy without phase labels', () => {
    render(<App />)

    expect(screen.queryByText(/^Phase \d$/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Body' }))
    expect(
      screen.getByText(
        'Binary and multipart file bodies are read from the open workspace. Paths are stored relative to the workspace root.',
      ),
    ).toBeInTheDocument()
  })

  it('shows the IpcError code and message when sending fails', async () => {
    invokeMock.mockRejectedValue({
      code: 'TIMEOUT',
      message: 'The request timed out',
      detail: '30000 ms',
    })

    render(<App />)

    typeUrl('https://api.test/slow')
    clickSend()

    const responseRegion = screen.getByRole('region', { name: 'Response viewer' })

    expect(await within(responseRegion).findByText('TIMEOUT')).toBeInTheDocument()
    expect(within(responseRegion).getByText('The request timed out')).toBeInTheDocument()
    expect(within(responseRegion).getByText('30000 ms')).toBeInTheDocument()
  })

  it('keeps query params and the URL field in sync', () => {
    render(<App />)

    typeUrl('https://api.test/users?page=2')

    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users?page=2')

    fireEvent.change(screen.getByLabelText('Query parameter value 1'), {
      target: { value: '3' },
    })

    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users?page=3')

    fireEvent.click(screen.getByLabelText('Enable Query parameter 1'))

    expect(screen.getByLabelText('Request URL')).toHaveValue('https://api.test/users')
  })

  it('sends on Ctrl+Enter', async () => {
    invokeMock.mockResolvedValue(makeResponseMeta({ status: 200, statusText: 'OK' }))

    render(<App />)

    typeUrl('https://api.test/users')
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    expect(await screen.findByLabelText('Status 200 OK')).toBeInTheDocument()
  })

  it('cancels the in-flight request on Escape', async () => {
    let resolveSend: (meta: HttpResponseMeta) => void = () => undefined
    const pending = new Promise<HttpResponseMeta>((resolve) => {
      resolveSend = resolve
    })
    invokeMock.mockReturnValueOnce(pending).mockResolvedValueOnce(true)

    render(<App />)

    typeUrl('https://api.test/slow')
    clickSend()

    fireEvent.keyDown(window, { key: 'Escape' })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('http_cancel', {
        requestId: expect.any(String),
      })
    })

    resolveSend(makeResponseMeta({ status: 200, statusText: 'OK' }))

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    })
  })

  it('saves the response body through the dialog and IPC', async () => {
    const meta = makeResponseMeta()
    invokeMock
      .mockResolvedValueOnce(meta)
      .mockResolvedValueOnce({ path: 'C:\\temp\\response.json', bytes: 2048 })
    saveMock.mockResolvedValue('C:\\temp\\response.json')

    render(<App />)

    typeUrl('https://api.test/users?page=2')
    clickSend()

    expect(await screen.findByLabelText('Status 201 Created')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save response body' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('http_response_save', {
        requestId: 'test-request-id',
        destPath: 'C:\\temp\\response.json',
      })
    })

    expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: 'response.json' }))
  })
})
