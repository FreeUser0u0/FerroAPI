import { describe, expect, it } from 'vitest'
import type { EnvironmentValue, RequestFile } from '@/types'
import {
  findInvalidEnvironmentKey,
  hasTemplateTokens,
  isValidEnvironmentKey,
  validateEnvironmentName,
} from './environment'

function value(key: string, overrides: Partial<EnvironmentValue> = {}): EnvironmentValue {
  return { key, value: '', enabled: true, ...overrides }
}

function request(overrides: Partial<RequestFile> = {}): RequestFile {
  return {
    version: 1,
    method: 'GET',
    url: 'https://api.test/users',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
    ...overrides,
  }
}

describe('isValidEnvironmentKey', () => {
  it('accepts the contract grammar', () => {
    expect(isValidEnvironmentKey('a')).toBe(true)
    expect(isValidEnvironmentKey('_')).toBe(true)
    expect(isValidEnvironmentKey('baseUrl')).toBe(true)
    expect(isValidEnvironmentKey('A1._-')).toBe(true)
    expect(isValidEnvironmentKey('a'.repeat(64))).toBe(true)
  })

  it('rejects empty, leading-digit, spaced, unicode and overlong keys', () => {
    expect(isValidEnvironmentKey('')).toBe(false)
    expect(isValidEnvironmentKey('1a')).toBe(false)
    expect(isValidEnvironmentKey('.a')).toBe(false)
    expect(isValidEnvironmentKey('-a')).toBe(false)
    expect(isValidEnvironmentKey('a b')).toBe(false)
    expect(isValidEnvironmentKey('a/b')).toBe(false)
    expect(isValidEnvironmentKey('é')).toBe(false)
    expect(isValidEnvironmentKey('a'.repeat(65))).toBe(false)
  })
})

describe('validateEnvironmentName', () => {
  it('accepts normal names and .json names', () => {
    expect(validateEnvironmentName('staging')).toBeNull()
    expect(validateEnvironmentName('dev.json')).toBeNull()
    expect(validateEnvironmentName('Staging 2')).toBeNull()
  })

  it('reuses the workspace name rules', () => {
    expect(validateEnvironmentName('')).toBe('Enter a name.')
    expect(validateEnvironmentName('.hidden')).toBe('Names cannot start with a dot.')
    expect(validateEnvironmentName('bad/name')).not.toBeNull()
  })

  it('rejects the .secrets suffix case-insensitively', () => {
    expect(validateEnvironmentName('foo.secrets')).toBe(
      'Environment names cannot end with .secrets.',
    )
    expect(validateEnvironmentName('foo.SECRETS')).toBe(
      'Environment names cannot end with .secrets.',
    )
  })
})

describe('findInvalidEnvironmentKey', () => {
  it('returns null when every public and secret row is valid', () => {
    expect(findInvalidEnvironmentKey([value('baseUrl')], [value('token')])).toBeNull()
  })

  it('returns the first invalid public row', () => {
    expect(findInvalidEnvironmentKey([value('ok'), value('')], [value('')])).toEqual({
      section: 'public',
      index: 1,
    })
  })

  it('checks secret rows after public rows', () => {
    expect(findInvalidEnvironmentKey([value('ok')], [value('ok'), value('bad key')])).toEqual({
      section: 'secret',
      index: 1,
    })
  })

  it('validates disabled rows too', () => {
    expect(findInvalidEnvironmentKey([value('ok'), value('', { enabled: false })], [])).toEqual({
      section: 'public',
      index: 1,
    })
  })
})

describe('hasTemplateTokens', () => {
  it('is false for requests without tokens', () => {
    expect(hasTemplateTokens(request())).toBe(false)
    expect(
      hasTemplateTokens(
        request({
          description: '{{notResolved}}',
          auth: { type: 'bearer', token: 'plain' },
          body: { type: 'json', raw: '{"ok":true}' },
        }),
      ),
    ).toBe(false)
  })

  it('detects tokens in the URL and key/value rows', () => {
    expect(hasTemplateTokens(request({ url: 'https://api.test/{{id}}' }))).toBe(true)
    expect(
      hasTemplateTokens(request({ params: [{ key: '{{param}}', value: '1', enabled: false }] })),
    ).toBe(true)
    expect(
      hasTemplateTokens(request({ headers: [{ key: 'X', value: '{{token}}', enabled: true }] })),
    ).toBe(true)
  })

  it('detects tokens in every auth variant', () => {
    expect(hasTemplateTokens(request({ auth: { type: 'bearer', token: '{{token}}' } }))).toBe(true)
    expect(
      hasTemplateTokens(request({ auth: { type: 'basic', username: '{{user}}', password: '' } })),
    ).toBe(true)
    expect(
      hasTemplateTokens(request({ auth: { type: 'basic', username: '', password: '{{pass}}' } })),
    ).toBe(true)
    expect(
      hasTemplateTokens(
        request({ auth: { type: 'apiKey', key: '{{key}}', value: '', in: 'header' } }),
      ),
    ).toBe(true)
    expect(
      hasTemplateTokens(
        request({ auth: { type: 'apiKey', key: 'X', value: '{{value}}', in: 'query' } }),
      ),
    ).toBe(true)
  })

  it('detects tokens in raw and form bodies', () => {
    expect(hasTemplateTokens(request({ body: { type: 'json', raw: '{{payload}}' } }))).toBe(true)
    expect(hasTemplateTokens(request({ body: { type: 'text', raw: '{{text}}' } }))).toBe(true)
    expect(hasTemplateTokens(request({ body: { type: 'xml', raw: '<x>{{xml}}</x>' } }))).toBe(true)
    expect(
      hasTemplateTokens(
        request({
          body: {
            type: 'formUrlEncoded',
            fields: [{ key: 'field', value: '{{form}}', enabled: true }],
          },
        }),
      ),
    ).toBe(true)
  })

  it('detects tokens in graphql query, variables and operation name', () => {
    expect(
      hasTemplateTokens(
        request({ body: { type: 'graphql', query: 'query { {{field}} }', variables: '' } }),
      ),
    ).toBe(true)
    expect(
      hasTemplateTokens(
        request({
          body: { type: 'graphql', query: 'query { viewer { id } }', variables: '{"id": {{id}}}' },
        }),
      ),
    ).toBe(true)
    expect(
      hasTemplateTokens(
        request({
          body: {
            type: 'graphql',
            query: 'query Viewer { viewer { id } }',
            variables: '',
            operationName: '{{operation}}',
          },
        }),
      ),
    ).toBe(true)
    expect(
      hasTemplateTokens(
        request({
          body: {
            type: 'graphql',
            query: 'query Viewer { viewer { id } }',
            variables: '{ "id": 1 }',
            operationName: 'Viewer',
          },
        }),
      ),
    ).toBe(false)
    expect(
      hasTemplateTokens(
        request({ body: { type: 'graphql', query: 'query { viewer { id } }', variables: '' } }),
      ),
    ).toBe(false)
  })

  it('only scans multipart text fields', () => {
    expect(
      hasTemplateTokens(
        request({
          body: {
            type: 'multipart',
            fields: [{ key: 'note', value: '{{text}}', enabled: true, kind: 'text' }],
          },
        }),
      ),
    ).toBe(true)

    expect(
      hasTemplateTokens(
        request({
          body: {
            type: 'multipart',
            fields: [
              {
                key: 'file',
                value: '{{fileValue}}',
                enabled: true,
                kind: 'file',
                filePath: '{{filePath}}',
              },
            ],
          },
        }),
      ),
    ).toBe(false)
  })
})
