import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { BodyKind, HttpResponseMeta } from '@/types'
import { StatusRow } from './StatusRow'

function makeMeta(contentType: string | null, bodyKind: BodyKind = 'text'): HttpResponseMeta {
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
    contentType,
    body: {
      kind: bodyKind,
      encoding: 'utf8',
      preview: bodyKind === 'empty' ? '' : 'body',
      previewTruncated: false,
      totalBytes: bodyKind === 'empty' ? 0 : 512,
    },
    receivedAt: 1,
  }
}

describe('StatusRow icons', () => {
  it('shows a content-type icon while keeping status labels intact', () => {
    const { container } = render(<StatusRow meta={makeMeta('application/json; charset=utf-8')} />)

    expect(screen.getByLabelText('Status 200 OK')).toBeInTheDocument()
    expect(screen.getByText('application/json')).toBeInTheDocument()
    expect(screen.getByText('Content type')).toBeInTheDocument()

    const indicator = screen.getByTitle('application/json; charset=utf-8')
    expect(indicator.querySelector('svg[data-icon]')).toHaveAttribute('data-icon', 'json')
    expect(container.querySelectorAll('svg[aria-hidden="true"]').length).toBeGreaterThan(1)
  })

  it('falls back to the body kind when the content type is missing', () => {
    const { rerender } = render(<StatusRow meta={makeMeta(null, 'text')} />)
    let indicator = screen.getByText('unknown').parentElement
    expect(indicator?.querySelector('svg[data-icon]')).toHaveAttribute('data-icon', 'text')

    rerender(<StatusRow meta={makeMeta(null, 'binary')} />)
    indicator = screen.getByText('unknown').parentElement
    expect(indicator?.querySelector('svg[data-icon]')).toHaveAttribute('data-icon', 'binary')
  })
})
