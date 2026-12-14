import { describe, expect, it } from 'vitest'
import { buildUrl, splitUrl } from './urlQuery'

describe('splitUrl', () => {
  it('splits at the first question mark and keeps the raw query values', () => {
    const result = splitUrl('https://api.test/users?page=2&q=hello%20world&raw={{token}}')

    expect(result.url).toBe('https://api.test/users')
    expect(result.params).toEqual([
      { key: 'page', value: '2', enabled: true },
      { key: 'q', value: 'hello%20world', enabled: true },
      { key: 'raw', value: '{{token}}', enabled: true },
    ])
  })

  it('preserves template tokens in the base URL and does not decode values', () => {
    const result = splitUrl('{{baseUrl}}/search?q=%7B%7Bquery%7D%7D&tag=a%2Fb')

    expect(result.url).toBe('{{baseUrl}}/search')
    expect(result.params).toEqual([
      { key: 'q', value: '%7B%7Bquery%7D%7D', enabled: true },
      { key: 'tag', value: 'a%2Fb', enabled: true },
    ])
  })

  it('splits only on the first equals sign and keeps duplicate keys', () => {
    const result = splitUrl('https://api.test?token=a=b=c&tag=one&tag=two')

    expect(result.params).toEqual([
      { key: 'token', value: 'a=b=c', enabled: true },
      { key: 'tag', value: 'one', enabled: true },
      { key: 'tag', value: 'two', enabled: true },
    ])
  })

  it('handles params without an equals sign', () => {
    const result = splitUrl('https://api.test?flag&empty=')

    expect(result.params).toEqual([
      { key: 'flag', value: '', enabled: true },
      { key: 'empty', value: '', enabled: true },
    ])
  })

  it('returns no params for a missing or empty query string', () => {
    expect(splitUrl('https://api.test/users')).toEqual({
      url: 'https://api.test/users',
      params: [],
    })
    expect(splitUrl('https://api.test/users?')).toEqual({
      url: 'https://api.test/users',
      params: [],
    })
  })

  it('ignores empty query segments', () => {
    const result = splitUrl('https://api.test?a=1&&b=2&')

    expect(result.params).toEqual([
      { key: 'a', value: '1', enabled: true },
      { key: 'b', value: '2', enabled: true },
    ])
  })
})

describe('buildUrl', () => {
  it('appends only enabled params', () => {
    const url = buildUrl('https://api.test/users', [
      { key: 'page', value: '2', enabled: true },
      { key: 'debug', value: 'true', enabled: false },
      { key: 'q', value: 'a%20b', enabled: true },
    ])

    expect(url).toBe('https://api.test/users?page=2&q=a%20b')
  })

  it('keeps duplicate keys and empty values', () => {
    const url = buildUrl('https://api.test', [
      { key: 'tag', value: 'one', enabled: true },
      { key: 'tag', value: 'two', enabled: true },
      { key: 'empty', value: '', enabled: true },
    ])

    expect(url).toBe('https://api.test?tag=one&tag=two&empty=')
  })

  it('ignores blank draft rows', () => {
    const url = buildUrl('https://api.test', [
      { key: '', value: '', enabled: true },
      { key: 'real', value: '1', enabled: true },
    ])

    expect(url).toBe('https://api.test?real=1')
  })

  it('returns the base URL when no params are enabled', () => {
    expect(
      buildUrl('https://api.test', [
        { key: 'a', value: '1', enabled: false },
        { key: '', value: '', enabled: true },
      ]),
    ).toBe('https://api.test')
  })

  it('round-trips raw URLs without decoding or normalizing', () => {
    const input = 'https://api.test/search?q=a%20b&tag=x&tag=y&empty=&{{token}}=1&token=a=b'

    const { url, params } = splitUrl(input)

    expect(buildUrl(url, params)).toBe(input)
  })

  it('round-trips after disabling a param', () => {
    const { url, params } = splitUrl('https://api.test?a=1&b=2')
    const disabled = params.map((param) =>
      param.key === 'b' ? { ...param, enabled: false } : param,
    )

    expect(buildUrl(url, disabled)).toBe('https://api.test?a=1')
  })
})
