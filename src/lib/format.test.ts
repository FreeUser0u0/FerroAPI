import { describe, expect, it } from 'vitest'
import {
  baseContentType,
  bodyLanguageForContentType,
  contentTypeLabel,
  fileExtensionForContentType,
  formatBytes,
  formatDuration,
  formatHeadersForCopy,
  isHtmlContentType,
  isJsonContentType,
  isXmlContentType,
  prettyJson,
  statusTone,
} from './format'

describe('formatBytes', () => {
  it('formats bytes, kilobytes, megabytes and gigabytes', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1024 * 1024)).toBe('1 MB')
    expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB')
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1 GB')
  })

  it('handles invalid values defensively', () => {
    expect(formatBytes(-10)).toBe('0 B')
    expect(formatBytes(Number.NaN)).toBe('0 B')
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 B')
  })
})

describe('formatDuration', () => {
  it('uses milliseconds below one second', () => {
    expect(formatDuration(0)).toBe('0 ms')
    expect(formatDuration(12.6)).toBe('13 ms')
    expect(formatDuration(999)).toBe('999 ms')
  })

  it('uses seconds above one second and trims trailing zeros', () => {
    expect(formatDuration(1000)).toBe('1 s')
    expect(formatDuration(1500)).toBe('1.5 s')
    expect(formatDuration(12_500)).toBe('12.5 s')
  })

  it('handles invalid values defensively', () => {
    expect(formatDuration(-1)).toBe('0 ms')
    expect(formatDuration(Number.NaN)).toBe('0 ms')
  })
})

describe('prettyJson', () => {
  it('pretty-prints valid JSON', () => {
    expect(prettyJson('{"ok":true,"items":[1,2]}')).toBe(
      '{\n  "ok": true,\n  "items": [\n    1,\n    2\n  ]\n}',
    )
  })

  it('returns null for invalid JSON', () => {
    expect(prettyJson('{nope')).toBeNull()
    expect(prettyJson('')).toBeNull()
  })
})

describe('content type helpers', () => {
  it('extracts the base MIME type', () => {
    expect(baseContentType('application/json; charset=utf-8')).toBe('application/json')
    expect(baseContentType(null)).toBe('')
    expect(contentTypeLabel('text/plain; charset=utf-8')).toBe('text/plain')
    expect(contentTypeLabel(null)).toBe('unknown')
  })

  it('detects JSON, HTML and XML content types', () => {
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true)
    expect(isJsonContentType('application/problem+json')).toBe(true)
    expect(isJsonContentType('text/json')).toBe(true)
    expect(isJsonContentType('text/plain')).toBe(false)

    expect(isHtmlContentType('text/html; charset=utf-8')).toBe(true)
    expect(isHtmlContentType('application/xhtml+xml')).toBe(true)

    expect(isXmlContentType('application/xml')).toBe(true)
    expect(isXmlContentType('application/atom+xml')).toBe(true)
    expect(isXmlContentType('application/xhtml+xml')).toBe(false)
  })

  it('maps content types to editor languages and save extensions', () => {
    expect(bodyLanguageForContentType('application/json')).toBe('json')
    expect(bodyLanguageForContentType('text/html')).toBe('html')
    expect(bodyLanguageForContentType('application/atom+xml')).toBe('xml')
    expect(bodyLanguageForContentType('text/plain')).toBe('text')
    expect(bodyLanguageForContentType(null)).toBe('text')

    expect(fileExtensionForContentType('application/json')).toBe('json')
    expect(fileExtensionForContentType('text/html')).toBe('html')
    expect(fileExtensionForContentType('application/xml')).toBe('xml')
    expect(fileExtensionForContentType('text/plain')).toBe('txt')
    expect(fileExtensionForContentType('application/octet-stream')).toBe('bin')
  })
})

describe('formatHeadersForCopy', () => {
  it('keeps duplicate header rows in order', () => {
    const text = formatHeadersForCopy([
      { name: 'set-cookie', value: 'a=1' },
      { name: 'set-cookie', value: 'b=2' },
      { name: 'content-type', value: 'application/json' },
    ])

    expect(text).toBe('set-cookie: a=1\nset-cookie: b=2\ncontent-type: application/json')
  })
})

describe('statusTone', () => {
  it('maps status classes to tones', () => {
    expect(statusTone(200)).toBe('success')
    expect(statusTone(204)).toBe('success')
    expect(statusTone(301)).toBe('redirect')
    expect(statusTone(404)).toBe('warning')
    expect(statusTone(500)).toBe('danger')
    expect(statusTone(0)).toBe('neutral')
  })
})
