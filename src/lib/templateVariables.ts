import type { EnvironmentValue, LoadedEnvironment } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { listEnvironments, loadEnvironment } from '@/lib/tauri/environment'
import { isValidEnvironmentKey } from './environment'

/** Shown wherever a secret value would otherwise appear. */
export const SECRET_MASK = '********'
const MAX_PUBLIC_PREVIEW = 48
const CACHE_TTL_MS = 30_000

export interface CompletionVariable {
  name: string
  /** True when the active value comes from a `*.secrets.json` file. */
  secret: boolean
  /** Public value preview, or `********` for secrets. */
  preview: string
  /** Environment that supplied the winning value. */
  source: string
}

export interface CompletionVariablesResult {
  variables: CompletionVariable[]
  error: string | null
}

interface CacheEntry {
  key: string
  loadedAt: number
  variables: CompletionVariable[]
}

let cache: CacheEntry | null = null

/** Clears the lazy-load cache; used when the workspace or environments change. */
export function resetTemplateVariableCache(): void {
  cache = null
}

function replaceControlChars(value: string): string {
  let output = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    output += code <= 0x1f || code === 0x7f ? ' ' : char
  }
  return output
}

function publicPreview(value: string): string {
  const cleaned = replaceControlChars(value).trim()
  if (cleaned.length <= MAX_PUBLIC_PREVIEW) {
    return cleaned
  }

  return `${cleaned.slice(0, MAX_PUBLIC_PREVIEW - 1)}…`
}

function completionVariable(
  value: EnvironmentValue,
  source: string,
  secret: boolean,
): CompletionVariable {
  return {
    name: value.key,
    secret,
    preview: secret ? SECRET_MASK : publicPreview(value.value),
    source,
  }
}

/**
 * Mirrors the Rust merge order: enabled public values first, then enabled
 * secrets override them, and the last duplicate key wins.
 */
export function mergeEnvironmentVariables(environment: LoadedEnvironment): CompletionVariable[] {
  const merged = new Map<string, CompletionVariable>()

  for (const value of environment.values) {
    if (value.enabled && isValidEnvironmentKey(value.key)) {
      merged.set(value.key, completionVariable(value, environment.name, false))
    }
  }

  for (const value of environment.secrets) {
    if (value.enabled && isValidEnvironmentKey(value.key)) {
      merged.set(value.key, completionVariable(value, environment.name, true))
    }
  }

  return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Merges environments in priority order. The first environment that defines a
 * key wins, matching Rust's active-then-default resolution.
 */
export function mergeVariableSets(
  environments: readonly LoadedEnvironment[],
): CompletionVariable[] {
  const merged = new Map<string, CompletionVariable>()

  for (const environment of environments) {
    for (const variable of mergeEnvironmentVariables(environment)) {
      if (!merged.has(variable.name)) {
        merged.set(variable.name, variable)
      }
    }
  }

  return [...merged.values()].sort((left, right) => left.name.localeCompare(right.name))
}

function describeError(error: unknown): string {
  if (error instanceof IpcError) {
    return `${error.code}: ${error.message}`
  }

  return error instanceof Error ? error.message : 'Could not load environment variables'
}

function cacheKey(root: string, active: string | null, defaultEnvironment: string | null): string {
  return `${root}\u0000${active ?? ''}\u0000${defaultEnvironment ?? ''}`
}

/**
 * Loads variables from the active environment plus the tracked default
 * environment. Network access happens lazily, once per completion session.
 */
export async function loadCompletionVariables(
  root: string | null,
  active: string | null,
  defaultEnvironment: string | null,
  now = Date.now(),
): Promise<CompletionVariablesResult> {
  if (!root) {
    return { variables: [], error: null }
  }

  const initialKey = cacheKey(root, active, defaultEnvironment)
  if (cache && cache.key === initialKey && now - cache.loadedAt < CACHE_TTL_MS) {
    return { variables: cache.variables, error: null }
  }

  try {
    const list = await listEnvironments()
    // The fresh list is authoritative; stored active/default may be stale.
    const resolvedActive = list.active ?? null
    const resolvedDefault = list.default ?? null
    const key = cacheKey(root, resolvedActive, resolvedDefault)
    if (cache && cache.key === key && now - cache.loadedAt < CACHE_TTL_MS) {
      return { variables: cache.variables, error: null }
    }

    const names: string[] = []
    if (resolvedActive) {
      names.push(resolvedActive)
    }
    if (resolvedDefault && resolvedDefault !== resolvedActive) {
      names.push(resolvedDefault)
    }

    const loaded = await Promise.all(names.map((name) => loadEnvironment(name)))
    const variables = mergeVariableSets(loaded)
    cache = { key, loadedAt: now, variables }
    return { variables, error: null }
  } catch (error) {
    return { variables: [], error: describeError(error) }
  }
}
