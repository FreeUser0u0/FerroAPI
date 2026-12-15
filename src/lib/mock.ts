import { validateEntryName } from './workspaceTree'

/** Validate a mock display name, accepting one mock file suffix. */
export function validateMockName(value: string): string | null {
  const trimmed = value.trim()
  const name = trimmed.replace(/\.ferro-mock(\.json)?$/i, '').trim()
  const baseError = validateEntryName(name)
  if (baseError) {
    return baseError
  }
  if (name.toLowerCase().endsWith('.secrets')) {
    return 'Mock names cannot end with .secrets.'
  }
  return null
}
