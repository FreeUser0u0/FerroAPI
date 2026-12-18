// @vitest-environment node
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  isSemver,
  loadVersions,
  readPackageVersion,
  readTauriVersion,
  validateVersionEquality,
} from './versions.mjs'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

describe('isSemver', () => {
  it('accepts stable, prerelease and build versions', () => {
    const versions = [
      '0.0.0',
      '0.1.0',
      '1.2.3',
      '10.20.30',
      '1.0.0-alpha.1',
      '1.2.3+build.5',
      '1.2.3-rc.1+build.5',
    ]
    for (const version of versions) {
      expect(isSemver(version)).toBe(true)
    }
  })

  it('rejects non-semver strings', () => {
    const versions = [
      '',
      '1',
      '1.2',
      'v1.2.3',
      '01.2.3',
      '1.02.3',
      '1.2.03',
      '1.2.3.4',
      ' 1.2.3',
      '1.2.3 ',
      '1.2.x',
      'latest',
    ]
    for (const version of versions) {
      expect(isSemver(version)).toBe(false)
    }
  })
})

describe('validateVersionEquality', () => {
  it('accepts three matching sources', () => {
    expect(
      validateVersionEquality([
        { source: 'package.json', version: '0.1.0' },
        { source: 'src-tauri/tauri.conf.json', version: '0.1.0' },
        { source: 'src-tauri/Cargo.toml', version: '0.1.0' },
      ]),
    ).toEqual({ ok: true, version: '0.1.0' })
  })

  it('reports a mismatch with every source and version', () => {
    const result = validateVersionEquality([
      { source: 'package.json', version: '0.1.0' },
      { source: 'src-tauri/tauri.conf.json', version: '0.2.0' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('Expected the version check to fail')
    }
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('Version mismatch across sources')
    expect(result.errors[0]).toContain('package.json=0.1.0')
    expect(result.errors[0]).toContain('src-tauri/tauri.conf.json=0.2.0')
  })

  it('rejects an invalid semver version', () => {
    const result = validateVersionEquality([{ source: 'package.json', version: 'v0.1.0' }])

    expect(result).toEqual({
      ok: false,
      errors: ['package.json has an invalid semver version: "v0.1.0"'],
    })
  })

  it('reports invalid versions and mismatches together', () => {
    const result = validateVersionEquality([
      { source: 'package.json', version: '0.1.0' },
      { source: 'src-tauri/tauri.conf.json', version: 'banana' },
    ])

    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('Expected the version check to fail')
    }
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toContain('invalid semver version')
    expect(result.errors[1]).toContain('Version mismatch across sources')
  })

  it('rejects an empty source list', () => {
    expect(validateVersionEquality([])).toEqual({
      ok: false,
      errors: ['No version sources were provided.'],
    })
  })
})

describe('repository versions', () => {
  it('reads 0.1.0 from package.json and tauri.conf.json', async () => {
    await expect(readPackageVersion(repoRoot)).resolves.toBe('0.1.0')
    await expect(readTauriVersion(repoRoot)).resolves.toBe('0.1.0')
  })

  it('loads three matching 0.1.0 sources through cargo metadata', async () => {
    const report = await loadVersions(repoRoot)

    expect(report.entries.map((entry) => entry.source)).toEqual([
      'package.json',
      'src-tauri/tauri.conf.json',
      'src-tauri/Cargo.toml',
    ])
    expect(report.entries.map((entry) => entry.version)).toEqual(['0.1.0', '0.1.0', '0.1.0'])
    expect(report.check).toEqual({ ok: true, version: '0.1.0' })
  }, 60_000)
})
