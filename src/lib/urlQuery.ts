import type { KeyValuePair } from '@/types'

export interface SplitUrlResult {
  url: string
  params: KeyValuePair[]
}

/**
 * Splits a display URL into its base URL and enabled query parameters.
 *
 * The split is intentionally literal: first `?`, then `&`, then the first `=`.
 * Nothing is decoded, so `{{tokens}}` and `%XX` escapes survive round-trips.
 */
export function splitUrl(input: string): SplitUrlResult {
  const queryIndex = input.indexOf('?')

  if (queryIndex === -1) {
    return { url: input, params: [] }
  }

  const url = input.slice(0, queryIndex)
  const query = input.slice(queryIndex + 1)

  if (query === '') {
    return { url, params: [] }
  }

  const params = query
    .split('&')
    .filter((part) => part !== '')
    .map<KeyValuePair>((part) => {
      const equalsIndex = part.indexOf('=')

      if (equalsIndex === -1) {
        return { key: part, value: '', enabled: true }
      }

      return {
        key: part.slice(0, equalsIndex),
        value: part.slice(equalsIndex + 1),
        enabled: true,
      }
    })

  return { url, params }
}

/**
 * Rebuilds the display URL from a base URL and the currently enabled params.
 * Blank rows are ignored so an empty draft row never produces a stray `?=`.
 */
export function buildUrl(url: string, params: readonly KeyValuePair[]): string {
  const query = params
    .filter((param) => param.enabled && (param.key !== '' || param.value !== ''))
    .map((param) => `${param.key}=${param.value}`)
    .join('&')

  return query === '' ? url : `${url}?${query}`
}
