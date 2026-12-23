import { describe, expect, it } from 'vitest'
import type { CompletionVariable } from './templateVariables'
import {
  MAX_COMPLETION_RESULTS,
  applyTemplateCompletion,
  filterTemplateVariables,
  findTemplateTrigger,
  templateToken,
} from './templateCompletion'

function variable(name: string, secret = false): CompletionVariable {
  return { name, secret, preview: secret ? '********' : 'value', source: 'Staging' }
}

describe('findTemplateTrigger', () => {
  it('finds an open token at the cursor', () => {
    expect(findTemplateTrigger('https://api.test/{{', 19)).toEqual({ start: 17, query: '' })
    expect(findTemplateTrigger('https://api.test/{{us', 21)).toEqual({ start: 17, query: 'us' })
  })

  it('finds the last open token after earlier complete tokens', () => {
    const text = '{{base}}/users/{{user'
    expect(findTemplateTrigger(text, text.length)).toEqual({
      start: 15,
      query: 'user',
    })
  })

  it('ignores complete or closed tokens', () => {
    expect(findTemplateTrigger('{{base}}', 8)).toBeNull()
    expect(findTemplateTrigger('{{base}}', 6)).toBeNull()
    expect(findTemplateTrigger('{{base}} and more', 16)).toBeNull()
  })

  it('rejects partial keys outside environment-key characters', () => {
    expect(findTemplateTrigger('{{us er', 7)).toBeNull()
    expect(findTemplateTrigger('{{a}}b', 3)).toBeNull()
    expect(findTemplateTrigger(`{{${'a'.repeat(65)}`, 67)).toBeNull()
  })

  it('accepts valid partial keys up to the maximum length', () => {
    expect(findTemplateTrigger('{{a_b-c.d', 9)).toEqual({ start: 0, query: 'a_b-c.d' })
    expect(findTemplateTrigger(`{{${'a'.repeat(64)}`, 66)).toEqual({
      start: 0,
      query: 'a'.repeat(64),
    })
  })

  it('returns null for invalid cursors', () => {
    expect(findTemplateTrigger('{{', -1)).toBeNull()
    expect(findTemplateTrigger('{{', 5)).toBeNull()
  })
})

describe('filterTemplateVariables', () => {
  const variables = [
    variable('username'),
    variable('user_id'),
    variable('API_TOKEN', true),
    variable('status'),
    variable('created_at'),
  ]

  it('returns all variables for an empty query', () => {
    expect(filterTemplateVariables(variables, '').map((entry) => entry.name)).toEqual(
      variables.map((entry) => entry.name),
    )
  })

  it('ranks prefix matches before substring matches, case-insensitively', () => {
    const results = filterTemplateVariables(variables, 'US')
    expect(results.map((entry) => entry.name)).toEqual(['username', 'user_id', 'status'])
  })

  it('matches secrets by name only and preserves their mask', () => {
    const results = filterTemplateVariables(variables, 'token')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ name: 'API_TOKEN', secret: true, preview: '********' })
  })

  it('returns nothing when no name matches', () => {
    expect(filterTemplateVariables(variables, 'zzz')).toEqual([])
  })

  it('bounds the number of results', () => {
    const many = Array.from({ length: MAX_COMPLETION_RESULTS + 10 }, (_, index) =>
      variable(`var_${index}`),
    )
    expect(filterTemplateVariables(many, '')).toHaveLength(MAX_COMPLETION_RESULTS)
    expect(filterTemplateVariables(many, 'var_')).toHaveLength(MAX_COMPLETION_RESULTS)
  })
})

describe('template insertion', () => {
  it('builds tokens only for valid environment keys', () => {
    expect(templateToken('api_token')).toBe('{{api_token}}')
    expect(templateToken('1bad')).toBeNull()
    expect(templateToken('bad space')).toBeNull()
    expect(templateToken('a'.repeat(65))).toBeNull()
  })

  it('replaces the open token and returns the cursor after it', () => {
    const value = 'https://api.test/{{us/users'
    const applied = applyTemplateCompletion(value, 17, 21, 'username')
    expect(applied).toEqual({
      value: 'https://api.test/{{username}}/users',
      cursor: 29,
    })
  })

  it('preserves text around the cursor', () => {
    const applied = applyTemplateCompletion('prefix {{se suffix', 7, 11, 'secret')
    expect(applied.value).toBe('prefix {{secret}} suffix')
    expect(applied.cursor).toBe(17)
  })

  it('leaves invalid names and ranges untouched', () => {
    expect(applyTemplateCompletion('{{', 0, 2, 'bad name')).toEqual({ value: '{{', cursor: 2 })
    expect(applyTemplateCompletion('{{', -1, 1, 'name')).toEqual({ value: '{{', cursor: 1 })
    expect(applyTemplateCompletion('{{', 0, 9, 'name')).toEqual({ value: '{{', cursor: 9 })
  })
})
