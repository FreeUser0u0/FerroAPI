import type { ResponseHeader } from '@/types'

export type StatusTone = 'success' | 'redirect' | 'warning' | 'danger' | 'neutral'
export type BodyLanguage = 'json' | 'html' | 'xml' | 'text'

function formatCompact(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '')
}

function trimTrailingZeros(value: string): string {
  if (!value.includes('.')) {
    return value
  }

  return value.replace(/0+$/, '').replace(/\.$/, '')
}

/** Formats a byte count using B, KB, MB or GB with at most one decimal. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }

  if (bytes < 1024) {
    return `${Math.round(bytes)} B`
  }

  const kilobytes = bytes / 1024
  if (kilobytes < 1024) {
    return `${formatCompact(kilobytes)} KB`
  }

  const megabytes = kilobytes / 1024
  if (megabytes < 1024) {
    return `${formatCompact(megabytes)} MB`
  }

  return `${formatCompact(megabytes / 1024)} GB`
}

/** Formats milliseconds as `ms` under one second and seconds above that. */
export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    return '0 ms'
  }

  if (milliseconds < 1000) {
    return `${Math.round(milliseconds)} ms`
  }

  const seconds = milliseconds / 1000
  const digits = seconds < 10 ? 2 : 1
  return `${trimTrailingZeros(seconds.toFixed(digits))} s`
}

/** Pretty-prints valid JSON, or returns null when the text is not JSON. */
export function prettyJson(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return JSON.stringify(parsed, null, 2)
  } catch {
    return null
  }
}

/** Returns the lower-cased MIME type without parameters, or an empty string. */
export function baseContentType(contentType: string | null): string {
  if (!contentType) {
    return ''
  }

  return contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
}

export function contentTypeLabel(contentType: string | null): string {
  return baseContentType(contentType) || 'unknown'
}

export function isJsonContentType(contentType: string | null): boolean {
  const mime = baseContentType(contentType)
  return mime === 'application/json' || mime === 'text/json' || mime.endsWith('+json')
}

export function isHtmlContentType(contentType: string | null): boolean {
  const mime = baseContentType(contentType)
  return mime === 'text/html' || mime === 'application/xhtml+xml'
}

export function isXmlContentType(contentType: string | null): boolean {
  const mime = baseContentType(contentType)
  return (
    mime === 'application/xml' ||
    mime === 'text/xml' ||
    (mime.endsWith('+xml') && mime !== 'application/xhtml+xml')
  )
}

/** Picks a CodeMirror language mode for a response content type. */
export function bodyLanguageForContentType(contentType: string | null): BodyLanguage {
  if (isJsonContentType(contentType)) {
    return 'json'
  }

  if (isHtmlContentType(contentType)) {
    return 'html'
  }

  if (isXmlContentType(contentType)) {
    return 'xml'
  }

  return 'text'
}

/** File extension used as the default when saving a response body. */
export function fileExtensionForContentType(contentType: string | null): string {
  const language = bodyLanguageForContentType(contentType)
  if (language !== 'text') {
    return language
  }

  return baseContentType(contentType).startsWith('text/') ? 'txt' : 'bin'
}

/** Serializes headers line by line, preserving duplicate names. */
export function formatHeadersForCopy(headers: readonly ResponseHeader[]): string {
  return headers.map((header) => `${header.name}: ${header.value}`).join('\n')
}

export function statusTone(status: number): StatusTone {
  if (status >= 200 && status < 300) {
    return 'success'
  }

  if (status >= 300 && status < 400) {
    return 'redirect'
  }

  if (status >= 400 && status < 500) {
    return 'warning'
  }

  if (status >= 500) {
    return 'danger'
  }

  return 'neutral'
}
