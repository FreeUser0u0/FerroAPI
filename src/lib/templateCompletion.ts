import type { CompletionVariable } from './templateVariables'

/** Longest variable name accepted by the environment contract. */
export const MAX_VARIABLE_NAME_LENGTH = 64
/** Longest partial query kept open while typing `{{…`. */
const MAX_QUERY_LENGTH = MAX_VARIABLE_NAME_LENGTH
/** Most options rendered at once; the full list stays searchable. */
export const MAX_COMPLETION_RESULTS = 50

const ENVIRONMENT_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const PARTIAL_KEY = /^[A-Za-z0-9_.-]*$/

export interface TemplateTrigger {
  /** Index of the first `{` in the opening `{{`. */
  start: number
  /** Text typed after `{{`, before the cursor. */
  query: string
}

/**
 * Finds an open `{{` token that ends at `cursor`.
 *
 * A token is open when there is no `}}` between the braces and the cursor,
 * the partial key only uses environment-key characters, and the cursor is not
 * already sitting inside a complete `{{name}}` token.
 */
export function findTemplateTrigger(text: string, cursor: number): TemplateTrigger | null {
  if (cursor < 0 || cursor > text.length) {
    return null
  }

  const open = text.lastIndexOf('{{', cursor - 1)
  if (open === -1) {
    return null
  }

  const between = text.slice(open + 2, cursor)
  if (between.includes('}}') || between.includes('{{')) {
    return null
  }

  if (between.length > MAX_QUERY_LENGTH || !PARTIAL_KEY.test(between)) {
    return null
  }

  // Do not reopen a token that already has its closing braces right after the cursor.
  if (text.slice(cursor, cursor + 2) === '}}') {
    return null
  }

  return { start: open, query: between }
}

/** Case-insensitive search with prefix matches ranked before substring matches. */
export function filterTemplateVariables(
  variables: readonly CompletionVariable[],
  query: string,
  limit = MAX_COMPLETION_RESULTS,
): CompletionVariable[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') {
    return variables.slice(0, limit)
  }

  const prefix: CompletionVariable[] = []
  const contains: CompletionVariable[] = []

  for (const variable of variables) {
    const name = variable.name.toLowerCase()
    if (name.startsWith(needle)) {
      prefix.push(variable)
    } else if (name.includes(needle)) {
      contains.push(variable)
    }
  }

  return [...prefix, ...contains].slice(0, limit)
}

export interface AppliedCompletion {
  value: string
  cursor: number
}

/** Builds the `{{name}}` token for a valid environment key, or null. */
export function templateToken(name: string): string | null {
  return ENVIRONMENT_KEY.test(name) ? `{{${name}}}` : null
}

/** Replaces the open token with `{{name}}`. Invalid names are left untouched. */
export function applyTemplateCompletion(
  value: string,
  start: number,
  cursor: number,
  name: string,
): AppliedCompletion {
  const token = templateToken(name)
  if (!token || start < 0 || cursor < start || cursor > value.length) {
    return { value, cursor }
  }

  return {
    value: `${value.slice(0, start)}${token}${value.slice(cursor)}`,
    cursor: start + token.length,
  }
}
