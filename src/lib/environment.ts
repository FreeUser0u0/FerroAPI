import type { EnvironmentValue, RequestFile } from '@/types'
import { validateEntryName } from './workspaceTree'

const ENVIRONMENT_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

/** Environment keys follow the template variable grammar from the environment contract. */
export function isValidEnvironmentKey(key: string): boolean {
  return ENVIRONMENT_KEY.test(key)
}

/** Validates an environment display name, including the reserved `.secrets` suffix. */
export function validateEnvironmentName(name: string): string | null {
  const entryError = validateEntryName(name)
  if (entryError) {
    return entryError
  }

  if (/\.secrets$/i.test(name)) {
    return 'Environment names cannot end with .secrets.'
  }

  return null
}

export interface InvalidEnvironmentKey {
  section: 'public' | 'secret'
  index: number
}

/** Returns the first row with an empty or malformed key, public rows first. */
export function findInvalidEnvironmentKey(
  values: readonly EnvironmentValue[],
  secrets: readonly EnvironmentValue[],
): InvalidEnvironmentKey | null {
  const publicIndex = values.findIndex((row) => !isValidEnvironmentKey(row.key))
  if (publicIndex !== -1) {
    return { section: 'public', index: publicIndex }
  }

  const secretIndex = secrets.findIndex((row) => !isValidEnvironmentKey(row.key))
  if (secretIndex !== -1) {
    return { section: 'secret', index: secretIndex }
  }

  return null
}

function hasToken(text: string): boolean {
  return text.includes('{{')
}

function rowsHaveToken(rows: readonly { key: string; value: string }[]): boolean {
  return rows.some((row) => hasToken(row.key) || hasToken(row.value))
}

/**
 * Cheap scan for template tokens in the fields the Rust resolver covers.
 * Resolution itself stays in Rust; this only decides whether a preview is useful.
 */
export function hasTemplateTokens(request: RequestFile): boolean {
  if (hasToken(request.url) || rowsHaveToken(request.params) || rowsHaveToken(request.headers)) {
    return true
  }

  const auth = request.auth
  if (auth.type === 'bearer' && hasToken(auth.token)) {
    return true
  }
  if (auth.type === 'basic' && (hasToken(auth.username) || hasToken(auth.password))) {
    return true
  }
  if (auth.type === 'apiKey' && (hasToken(auth.key) || hasToken(auth.value))) {
    return true
  }

  const body = request.body
  if ((body.type === 'json' || body.type === 'text' || body.type === 'xml') && hasToken(body.raw)) {
    return true
  }
  if (
    body.type === 'graphql' &&
    (hasToken(body.query) || hasToken(body.variables) || hasToken(body.operationName ?? ''))
  ) {
    return true
  }
  if (body.type === 'formUrlEncoded' && rowsHaveToken(body.fields)) {
    return true
  }
  if (body.type === 'multipart') {
    return body.fields.some(
      (field) => field.kind === 'text' && (hasToken(field.key) || hasToken(field.value)),
    )
  }

  return false
}
