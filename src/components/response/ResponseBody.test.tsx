import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { HttpResponseMeta } from '@/types'
import { ResponseBody } from './ResponseBody'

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

function makeMeta(overrides: Partial<HttpResponseMeta>): HttpResponseMeta {
  return {
    requestId: 'request-1',
    status: 200,
    statusText: 'OK',
    httpVersion: 'HTTP/1.1',
    headers: [],
    url: 'https://api.test/items',
    finalUrl: 'https://api.test/items',
    redirected: false,
    timing: { ttfbMs: 5, totalMs: 12 },
    size: { bodyBytes: 512, headersBytes: 64 },
    contentType: 'text/plain',
    body: {
      kind: 'text',
      encoding: 'utf8',
      preview: 'ok',
      previewTruncated: false,
      totalBytes: 512,
    },
    receivedAt: 1,
    ...overrides,
  }
}

function renderBody(meta: HttpResponseMeta) {
  const props = {
    meta,
    viewMode: 'pretty' as const,
    onViewModeChange: vi.fn(),
    onSave: vi.fn(),
    saving: false,
    onCopy: vi.fn(),
  }

  const result = render(<ResponseBody {...props} />)
  return { ...result, props }
}

describe('ResponseBody icons', () => {
  it('shows a format icon beside the body view controls', () => {
    const meta = makeMeta({
      contentType: 'application/json; charset=utf-8',
      body: {
        kind: 'text',
        encoding: 'utf8',
        preview: '{"ok":true}',
        previewTruncated: false,
        totalBytes: 11,
      },
    })
    const { container, props } = renderBody(meta)

    expect(container.querySelector('svg[data-icon="json"]')).not.toBeNull()
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Copy body' }))
    fireEvent.click(screen.getByRole('button', { name: 'Raw' }))
    expect(props.onCopy).toHaveBeenCalledTimes(1)
    expect(props.onViewModeChange).toHaveBeenCalledWith('raw')
  })

  it('shows the content-type icon for a binary response and keeps saving available', () => {
    const meta = makeMeta({
      contentType: 'image/png',
      body: {
        kind: 'binary',
        encoding: 'base64',
        preview: '',
        previewTruncated: false,
        totalBytes: 2048,
      },
    })
    const { container, props } = renderBody(meta)

    expect(container.querySelector('svg[data-icon="image"]')).not.toBeNull()
    expect(screen.getByText('Binary response')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save response' }))
    expect(props.onSave).toHaveBeenCalledTimes(1)
  })

  it('uses the binary icon when a binary response has no content type', () => {
    const meta = makeMeta({
      contentType: null,
      body: {
        kind: 'binary',
        encoding: 'base64',
        preview: '',
        previewTruncated: false,
        totalBytes: 2048,
      },
    })
    const { container } = renderBody(meta)

    expect(container.querySelector('svg[data-icon="binary"]')).not.toBeNull()
  })

  it('marks an empty response body with the no-body icon', () => {
    const meta = makeMeta({
      contentType: null,
      body: {
        kind: 'empty',
        encoding: 'utf8',
        preview: '',
        previewTruncated: false,
        totalBytes: 0,
      },
    })
    const { container } = renderBody(meta)

    expect(container.querySelector('svg[data-icon="none"]')).not.toBeNull()
    expect(screen.getByText('Empty response body')).toBeInTheDocument()
  })
})
