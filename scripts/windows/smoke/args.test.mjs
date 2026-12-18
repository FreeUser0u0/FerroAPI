// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { EXIT_CODES, HELP_TEXT, parseCliArgs } from './args.mjs'

/**
 * @param {ReturnType<typeof parseCliArgs>} result
 * @returns {string}
 */
function messageOf(result) {
  if (result.kind !== 'error') {
    throw new Error(`Expected an argument error, received "${result.kind}"`)
  }
  return result.message
}

describe('EXIT_CODES', () => {
  it('pins the documented exit codes', () => {
    expect(EXIT_CODES).toEqual({
      success: 0,
      failure: 1,
      usage: 2,
      skipped: 3,
    })
  })
})

describe('HELP_TEXT', () => {
  it('documents installers, opt-in app data deletion and exit codes', () => {
    expect(HELP_TEXT).toContain('--installer <nsis|msi>')
    expect(HELP_TEXT).toContain('--delete-app-data')
    expect(HELP_TEXT).toContain('0  Smoke test passed.')
    expect(HELP_TEXT).toContain('2  Invalid or missing command-line arguments.')
    expect(HELP_TEXT).toContain('3  Test skipped: MSI requires elevation')
  })
})

describe('parseCliArgs', () => {
  it('returns help for --help and -h', () => {
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' })
    expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' })
  })

  it('returns help when a valid installer is combined with --help', () => {
    expect(parseCliArgs(['--installer', 'nsis', '--help'])).toEqual({ kind: 'help' })
  })

  it('parses the NSIS installer', () => {
    expect(parseCliArgs(['--installer', 'nsis'])).toEqual({
      kind: 'run',
      installer: 'nsis',
      deleteAppData: false,
    })
  })

  it('parses the MSI installer', () => {
    expect(parseCliArgs(['--installer', 'msi'])).toEqual({
      kind: 'run',
      installer: 'msi',
      deleteAppData: false,
    })
  })

  it('parses --installer=value syntax', () => {
    expect(parseCliArgs(['--installer=nsis'])).toEqual({
      kind: 'run',
      installer: 'nsis',
      deleteAppData: false,
    })
    expect(parseCliArgs(['--installer=msi'])).toEqual({
      kind: 'run',
      installer: 'msi',
      deleteAppData: false,
    })
  })

  it('parses the NSIS opt-in app data deletion flag in any order', () => {
    const expected = { kind: 'run', installer: 'nsis', deleteAppData: true }

    expect(parseCliArgs(['--installer', 'nsis', '--delete-app-data'])).toEqual(expected)
    expect(parseCliArgs(['--delete-app-data', '--installer', 'nsis'])).toEqual(expected)
  })

  it('rejects a missing installer option', () => {
    expect(messageOf(parseCliArgs([]))).toContain('Missing required option --installer')
    expect(messageOf(parseCliArgs(['--delete-app-data']))).toContain(
      'Missing required option --installer',
    )
  })

  it('rejects a missing or option-like installer value', () => {
    expect(messageOf(parseCliArgs(['--installer']))).toContain('requires a value')
    expect(messageOf(parseCliArgs(['--installer', '--delete-app-data']))).toContain(
      'requires a value',
    )
  })

  it('rejects unknown options and positional arguments', () => {
    expect(messageOf(parseCliArgs(['--wat']))).toBe('Unknown argument: --wat')
    expect(messageOf(parseCliArgs(['nsis']))).toBe('Unknown argument: nsis')
  })

  it('rejects unsupported installers', () => {
    expect(messageOf(parseCliArgs(['--installer', 'zip']))).toBe(
      'Unsupported installer "zip". Use nsis or msi.',
    )
    expect(messageOf(parseCliArgs(['--installer=']))).toBe(
      'Unsupported installer "". Use nsis or msi.',
    )
    expect(messageOf(parseCliArgs(['--installer', 'NSIS']))).toContain('Unsupported installer')
  })

  it('rejects a repeated installer option', () => {
    expect(messageOf(parseCliArgs(['--installer', 'nsis', '--installer', 'msi']))).toBe(
      'Option --installer was provided more than once.',
    )
  })

  it('rejects --delete-app-data with MSI', () => {
    expect(messageOf(parseCliArgs(['--installer', 'msi', '--delete-app-data']))).toBe(
      '--delete-app-data is only supported with --installer nsis.',
    )
  })
})
