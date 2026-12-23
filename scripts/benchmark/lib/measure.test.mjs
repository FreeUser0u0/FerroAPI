// @ts-check
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { validateToolEvidence } from './evidence-schema.mjs'
import {
  assertExternalOutPath,
  atomicWriteFile,
  binaryObservation,
  createFakeSecret,
  defaultEvidencePath,
  fidelityObservation,
  findSecrets,
  isPathInside,
  metricObservation,
  parseRunnerArgs,
  redactText,
  redactValue,
  sanitizeDetail,
  UsageError,
} from './measure.mjs'

/** @type {string[]} */
const tempRoots = []

afterEach(async () => {
  for (const root of tempRoots.splice(0, tempRoots.length)) {
    await rm(root, { recursive: true, force: true })
  }
})

describe('parseRunnerArgs', () => {
  it('parses supported flags and defaults', () => {
    expect(parseRunnerArgs([])).toEqual({
      out: null,
      ferro: null,
      corpus: null,
      runs: 1,
      keepTemp: false,
      skipInstallSmoke: false,
      help: false,
    })
    expect(
      parseRunnerArgs([
        '--out',
        'C:\\Temp\\evidence.json',
        '--ferro=C:\\bin\\ferro.exe',
        '--corpus',
        'C:\\corpus',
        '--runs',
        '3',
        '--keep-temp',
        '--skip-install-smoke',
      ]),
    ).toEqual({
      out: 'C:\\Temp\\evidence.json',
      ferro: 'C:\\bin\\ferro.exe',
      corpus: 'C:\\corpus',
      runs: 3,
      keepTemp: true,
      skipInstallSmoke: true,
      help: false,
    })
  })

  it('rejects unknown flags, positional arguments and bad values', () => {
    expect(() => parseRunnerArgs(['--bogus'])).toThrow(UsageError)
    expect(() => parseRunnerArgs(['extra'])).toThrow(UsageError)
    expect(() => parseRunnerArgs(['--out'])).toThrow(UsageError)
    expect(() => parseRunnerArgs(['--out='])).toThrow(UsageError)
    for (const value of ['0', '11', '1.5', 'abc', '-1']) {
      expect(() => parseRunnerArgs(['--runs', value])).toThrow(UsageError)
    }
  })
})

describe('path guards', () => {
  it('detects paths inside a repository root', () => {
    const repo = path.resolve('C:\\Dev\\FerroAPI')
    expect(isPathInside(repo, path.join(repo, 'evidence.json'))).toBe(true)
    expect(isPathInside(repo, repo)).toBe(true)
    expect(isPathInside(repo, 'C:\\Dev\\FerroAPI-Other\\evidence.json')).toBe(false)
    expect(isPathInside(repo, 'C:\\Temp\\evidence.json')).toBe(false)
  })

  it('rejects evidence output inside the repository and allows external paths', () => {
    const repo = path.resolve('C:\\Dev\\FerroAPI')
    expect(() => assertExternalOutPath(path.join(repo, 'out.json'), repo)).toThrow(UsageError)
    expect(() => assertExternalOutPath(repo, repo)).toThrow(UsageError)
    expect(assertExternalOutPath('C:\\Temp\\bench\\out.json', repo)).toBe(
      path.resolve('C:\\Temp\\bench\\out.json'),
    )
    expect(defaultEvidencePath('run-1')).toContain('ferroapi-benchmark-evidence-run-1')
  })
})

describe('redaction and sanitization', () => {
  it('redacts nested values and detects leaked secrets without exposing them', () => {
    const secret = createFakeSecret('unit')
    expect(secret.value.startsWith('ferro_fake_secret_')).toBe(true)
    const secrets = [secret]
    const value = { a: `token=${secret.value}`, b: [secret.value, 3], c: null }
    const redacted = redactValue(value, secrets)
    expect(JSON.stringify(redacted)).not.toContain(secret.value)
    expect(redacted.a).toContain('[FAKE_SECRET_MASKED]')
    expect(findSecrets(value, secrets).leaked).toBe(true)
    expect(findSecrets(redacted, secrets).leaked).toBe(false)
    expect(redactText('nothing here', secrets)).toBe('nothing here')
  })

  it('keeps sanitized details bounded and single-line', () => {
    const secret = createFakeSecret('detail')
    const detail = sanitizeDetail(`line one\n${secret.value} ${'x'.repeat(200)}`, [secret], 80)
    expect(detail).not.toContain(secret.value)
    expect(detail).not.toContain('\n')
    expect(detail.length).toBeLessThanOrEqual(80)
  })
})

describe('atomicWriteFile', () => {
  it('writes and replaces a file outside the repository', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ferroapi-measure-test-'))
    tempRoots.push(root)
    const target = path.join(root, 'nested', 'evidence.json')
    await atomicWriteFile(target, 'first\n')
    expect(await readFile(target, 'utf8')).toBe('first\n')
    await atomicWriteFile(target, 'second\n')
    expect(await readFile(target, 'utf8')).toBe('second\n')
  })
})

describe('observation builders', () => {
  const fake = createFakeSecret('obs')
  const base = {
    schemaVersion: 1,
    tool: { id: 'ferroapi', name: 'FerroAPI', version: '0.1.0' },
    run: { id: 'unit-run', startedAt: new Date().toISOString() },
    criticalFailures: [],
  }

  it('builds schema-valid binary, metric and fidelity observations', () => {
    const observations = [
      binaryObservation('P1.http-get-json', true, 'Loopback GET returned 200 JSON.'),
      binaryObservation('P3.secret-absent-logs-evidence', false, `leaked ${fake.value}`),
      metricObservation('U1.cold-cli-single-request', 0.42, 'Ten cold runs median 0.42 s.'),
      metricObservation('U1.installed-footprint', 2000, 'Footprint above the last threshold.'),
      fidelityObservation('I2.method', 14, 'One sampled method differed.'),
    ]
    const validation = validateToolEvidence({ ...base, observations })
    expect(validation.ok).toBe(true)
    expect(observations[2].status).toBe('pass')
    expect(observations[2].metric?.score).toBe(4)
    expect(observations[3].status).toBe('fail')
    expect(observations[3].metric?.score).toBe(0)
    expect(observations[4].status).toBe('fail')
    expect(observations[4].subchecks).toEqual({ passed: 14, total: 15 })
  })

  it('rejects invalid values and wrong check kinds', () => {
    expect(() => metricObservation('U1.cold-cli-single-request', -1, 'bad')).toThrow(TypeError)
    expect(() => metricObservation('U1.cold-cli-single-request', Number.NaN, 'bad')).toThrow(
      TypeError,
    )
    expect(() => binaryObservation('U1.cold-cli-single-request', true, 'wrong kind')).toThrow()
    expect(() => fidelityObservation('P1.http-get-json', 15, 'wrong kind')).toThrow()
  })
})
