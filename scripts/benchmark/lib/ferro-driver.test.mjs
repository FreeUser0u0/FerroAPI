// @ts-check
// Unit tests for the FerroAPI benchmark runner helpers (no binary/GUI/network).

import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveFerroBinary } from './ferro-driver.mjs'
import {
  auditText,
  parseJsonText,
  recordBinary,
  recordFidelity,
  recordMetric,
  recordUnverified,
} from './ferro-shared.mjs'
import { HELP_TEXT, main, parseFerroArgs } from '../run-ferro.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const FAKE_SECRET = 'stress-fixture-default-secret-2f8a1c'

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * @returns {any}
 */
function createContext() {
  return {
    repoRoot: REPO_ROOT,
    ferroBin: path.join(REPO_ROOT, 'src-tauri', 'target', 'release', 'ferro.exe'),
    corpusRoot: path.join(os.tmpdir(), 'corpus'),
    generatedRoot: path.join(os.tmpdir(), 'generated'),
    runRoot: path.join(os.tmpdir(), 'run-root'),
    manifest: {},
    runs: 1,
    skipInstallSmoke: false,
    secrets: [{ label: 'fixture-default-secret', value: FAKE_SECRET }],
    expectedSecretDigest: '0'.repeat(64),
    observations: new Map(),
    leaks: [],
    artifacts: [],
  }
}

describe('parseFerroArgs', () => {
  it('parses --root and delegates other flags to the shared runner parser', () => {
    const options = parseFerroArgs([
      '--root',
      'C:\\Temp\\bench',
      '--out',
      'C:\\Temp\\bench\\evidence.json',
      '--runs=4',
      '--keep-temp',
    ])
    expect(options.root).toBe('C:\\Temp\\bench')
    expect(options.out).toBe('C:\\Temp\\bench\\evidence.json')
    expect(options.runs).toBe(4)
    expect(options.keepTemp).toBe(true)
  })

  it('supports --root=<dir> and rejects bad usage', () => {
    expect(parseFerroArgs(['--root=C:\\Temp\\bench']).root).toBe('C:\\Temp\\bench')
    expect(() => parseFerroArgs(['--root'])).toThrow('--root requires a value')
    expect(() => parseFerroArgs(['--root', 'a', '--root', 'b'])).toThrow(
      '--root was provided more than once',
    )
    expect(() => parseFerroArgs(['--bogus'])).toThrow('Unknown option')
    expect(() => parseFerroArgs(['--runs', '0'])).toThrow('between 1 and 10')
  })
})

describe('run-ferro entry guards', () => {
  it('prints help and returns 0', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    expect(await main(['--help'])).toBe(0)
    expect(write).toHaveBeenCalledWith(HELP_TEXT)
  })

  it('returns 2 for unknown flags, unsafe --out, unsafe --root and mismatched --root/--out', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await main(['--nope'])).toBe(2)
    expect(await main(['--out', path.join(REPO_ROOT, 'outside-not-allowed.json')])).toBe(2)
    expect(await main(['--root', path.join(REPO_ROOT, 'bench-root')])).toBe(2)
    expect(
      await main([
        '--root',
        path.join(os.tmpdir(), 'ferroapi-root-a'),
        '--out',
        path.join(os.tmpdir(), 'ferroapi-root-b', 'evidence.json'),
      ]),
    ).toBe(2)
    expect(stderr).toHaveBeenCalled()
  })
})

describe('resolveFerroBinary', () => {
  it('prefers an explicit path and resolves it', async () => {
    const resolved = await resolveFerroBinary(REPO_ROOT, 'C:\\tools\\ferro.exe')
    expect(resolved).toBe(path.resolve('C:\\tools\\ferro.exe'))
  })

  it('fails clearly when no candidate binary exists', async () => {
    const emptyRoot = path.join(os.tmpdir(), 'ferroapi-no-bin-repo')
    const previous = process.env.FERRO_BIN
    delete process.env.FERRO_BIN
    try {
      await expect(resolveFerroBinary(emptyRoot, null)).rejects.toThrow('FerroAPI binary not found')
    } finally {
      if (previous !== undefined) process.env.FERRO_BIN = previous
    }
  })
})

describe('observation recording helpers', () => {
  it('records binary observations and redacts fake secrets from details', () => {
    const ctx = createContext()
    expect(auditText(ctx, `value=${FAKE_SECRET}`, 'test source')).toBe(true)
    expect(ctx.leaks).toHaveLength(1)
    recordBinary(ctx, 'C1.non-interactive-single-request', true, {
      exitCode: 0,
      leaked: `value=${FAKE_SECRET}`,
    })
    const observation = ctx.observations.get('C1.non-interactive-single-request')
    expect(observation?.status).toBe('pass')
    expect(observation?.evidenceLabel).toBe('verified-runtime')
    expect(observation?.detail).not.toContain(FAKE_SECRET)
    expect(observation?.detail).toContain('[FAKE_SECRET_MASKED]')
  })

  it('records unverified, metric and fidelity observations with expected shapes', () => {
    const ctx = createContext()
    recordUnverified(ctx, 'P4.sse-multiple-events', 'stream checks not executed')
    expect(ctx.observations.get('P4.sse-multiple-events')).toMatchObject({
      status: 'unverified',
      evidenceLabel: 'unverified',
    })
    recordMetric(ctx, 'U1.cold-cli-single-request', 0.25, { runs: 10 })
    const metric = ctx.observations.get('U1.cold-cli-single-request')
    expect(metric?.status).toBe('pass')
    expect(metric?.metric).toEqual({
      name: 'Cold CLI single-request median',
      value: 0.25,
      unit: 's',
      score: 4,
    })
    recordFidelity(ctx, 'I2.method', 15, { passed: 15, total: 15 })
    expect(ctx.observations.get('I2.method')).toMatchObject({
      status: 'pass',
      subchecks: { passed: 15, total: 15 },
    })
    recordFidelity(ctx, 'I2.url-path', 14, { passed: 14, total: 15 })
    expect(ctx.observations.get('I2.url-path')?.status).toBe('fail')
  })

  it('parses JSON text safely', () => {
    expect(parseJsonText(' {"a":1} ')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseJsonText('{bad').ok).toBe(false)
  })
})
