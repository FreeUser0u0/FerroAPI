import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EnvironmentValue, LoadedEnvironment } from '@/types'
import { IpcError } from '@/lib/tauri/client'
import { listEnvironments, loadEnvironment } from '@/lib/tauri/environment'
import {
  SECRET_MASK,
  loadCompletionVariables,
  mergeEnvironmentVariables,
  mergeVariableSets,
  resetTemplateVariableCache,
} from './templateVariables'

vi.mock('@/lib/tauri/environment', () => ({
  listEnvironments: vi.fn(),
  loadEnvironment: vi.fn(),
}))

const listMock = vi.mocked(listEnvironments)
const loadMock = vi.mocked(loadEnvironment)

function value(key: string, text: string, enabled = true): EnvironmentValue {
  return { key, value: text, enabled }
}

function loaded(
  name: string,
  values: EnvironmentValue[],
  secrets: EnvironmentValue[] = [],
): LoadedEnvironment {
  return { name, hash: 'h', secretHash: null, modifiedAt: 1, values, secrets }
}

describe('mergeEnvironmentVariables', () => {
  it('mirrors Rust order: public values first, secrets override, last enabled wins', () => {
    const variables = mergeEnvironmentVariables(
      loaded(
        'Staging',
        [
          value('host', 'first'),
          value('host', 'second'),
          value('disabled', 'hidden', false),
          value('token', 'public-token'),
          value('1invalid', 'skip'),
          value('empty', ''),
        ],
        [value('token', 'secret-token'), value('secretOnly', 'top-secret')],
      ),
    )

    const byName = new Map(variables.map((entry) => [entry.name, entry]))
    expect([...byName.keys()]).toEqual(['empty', 'host', 'secretOnly', 'token'])
    expect(byName.get('host')).toMatchObject({
      preview: 'second',
      secret: false,
      source: 'Staging',
    })
    expect(byName.get('token')).toMatchObject({ preview: SECRET_MASK, secret: true })
    expect(byName.get('secretOnly')).toMatchObject({ preview: SECRET_MASK, secret: true })
    expect(JSON.stringify(variables)).not.toContain('secret-token')
    expect(JSON.stringify(variables)).not.toContain('top-secret')
  })

  it('strips control characters and bounds public previews', () => {
    const preview = mergeEnvironmentVariables(
      loaded('Staging', [value('line', 'one\ntwo\u0000three'), value('long', 'x'.repeat(80))]),
    )
    const byName = new Map(preview.map((entry) => [entry.name, entry]))
    expect(byName.get('line')?.preview).toBe('one two three')
    expect(byName.get('long')?.preview.length).toBeLessThanOrEqual(48)
    expect(byName.get('long')?.preview.endsWith('…')).toBe(true)
  })
})

describe('mergeVariableSets', () => {
  it('keeps the first environment that defines a key', () => {
    const merged = mergeVariableSets([
      loaded('Active', [value('host', 'active-host')]),
      loaded('Default', [value('host', 'default-host'), value('region', 'eu')]),
    ])
    const byName = new Map(merged.map((entry) => [entry.name, entry]))
    expect(byName.get('host')).toMatchObject({ preview: 'active-host', source: 'Active' })
    expect(byName.get('region')).toMatchObject({ preview: 'eu', source: 'Default' })
  })
})

describe('loadCompletionVariables', () => {
  beforeEach(() => {
    listMock.mockReset()
    loadMock.mockReset()
    resetTemplateVariableCache()
  })

  it('returns nothing without a workspace', async () => {
    await expect(loadCompletionVariables(null, 'Staging', 'Prod')).resolves.toEqual({
      variables: [],
      error: null,
    })
    expect(listMock).not.toHaveBeenCalled()
    expect(loadMock).not.toHaveBeenCalled()
  })

  it('loads active and default environments once and caches the result', async () => {
    listMock.mockResolvedValue({
      environments: [],
      active: 'Staging',
      default: 'Prod',
    })
    loadMock.mockImplementation(async (name) =>
      name === 'Staging'
        ? loaded(name, [value('host', 'staging.test')])
        : loaded(name, [value('host', 'prod.test'), value('region', 'eu')]),
    )

    const first = await loadCompletionVariables('/workspace', null, null, 1_000)
    expect(first.error).toBeNull()
    expect(first.variables.map((entry) => [entry.name, entry.preview])).toEqual([
      ['host', 'staging.test'],
      ['region', 'eu'],
    ])
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(loadMock).toHaveBeenCalledTimes(2)
    expect(loadMock).toHaveBeenCalledWith('Staging')
    expect(loadMock).toHaveBeenCalledWith('Prod')

    const second = await loadCompletionVariables('/workspace', 'Staging', 'Prod', 2_000)
    expect(second.variables).toEqual(first.variables)
    expect(listMock).toHaveBeenCalledTimes(1)
    expect(loadMock).toHaveBeenCalledTimes(2)
  })

  it('loads the active environment only once when it is also the default', async () => {
    listMock.mockResolvedValue({
      environments: [],
      active: 'Prod',
      default: 'Prod',
    })
    loadMock.mockResolvedValue(loaded('Prod', [value('host', 'prod.test')]))

    const result = await loadCompletionVariables('/workspace', 'Prod', 'Prod', 1_000)
    expect(result.variables.map((entry) => entry.name)).toEqual(['host'])
    expect(loadMock).toHaveBeenCalledTimes(1)
  })

  it('reloads after the cache expires', async () => {
    listMock.mockResolvedValue({ environments: [], active: 'Staging', default: null })
    loadMock.mockResolvedValue(loaded('Staging', [value('host', 'one')]))

    await loadCompletionVariables('/workspace', 'Staging', null, 1_000)
    await loadCompletionVariables('/workspace', 'Staging', null, 40_000)

    expect(listMock).toHaveBeenCalledTimes(2)
    expect(loadMock).toHaveBeenCalledTimes(2)
  })

  it('reports a readable error and does not cache a failure', async () => {
    listMock.mockRejectedValueOnce(new IpcError({ code: 'IO', message: 'Failed to list' }))

    const failed = await loadCompletionVariables('/workspace', 'Staging', null, 1_000)
    expect(failed).toEqual({ variables: [], error: 'IO: Failed to list' })

    listMock.mockResolvedValueOnce({ environments: [], active: 'Staging', default: null })
    loadMock.mockResolvedValueOnce(loaded('Staging', [value('host', 'recovered')]))
    const retried = await loadCompletionVariables('/workspace', 'Staging', null, 2_000)
    expect(retried.variables.map((entry) => entry.name)).toEqual(['host'])
  })
})
