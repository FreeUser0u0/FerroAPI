// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MAX_SIDECAR_BYTES,
  formatChecksumSidecar,
  parseChecksumSidecar,
  sha256File,
  sidecarPathFor,
  verifyArtifactChecksum,
  writeArtifactChecksum,
} from './checksums.mjs'

const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
const SAMPLE_SHA256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'

/** @type {string} */
let tempDir

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'ferroapi-checksums-'))
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

/**
 * @param {string} name
 * @param {string | Buffer} content
 * @returns {Promise<string>}
 */
async function writeArtifactFile(name, content) {
  const filePath = path.join(tempDir, name)
  await writeFile(filePath, content)
  return filePath
}

describe('checksum sidecar format', () => {
  it('formats canonical sha256sum-style output', () => {
    expect(formatChecksumSidecar(ABC_SHA256, 'FerroAPI.exe')).toBe(`${ABC_SHA256}  FerroAPI.exe\n`)
    expect(formatChecksumSidecar(ABC_SHA256.toUpperCase(), 'app.msi')).toBe(
      `${ABC_SHA256}  app.msi\n`,
    )
  })

  it('rejects invalid digests and unsafe file names', () => {
    expect(() => formatChecksumSidecar('abc', 'FerroAPI.exe')).toThrow(/64 hexadecimal/)
    expect(() => formatChecksumSidecar('z'.repeat(64), 'FerroAPI.exe')).toThrow(/64 hexadecimal/)
    expect(() => formatChecksumSidecar(ABC_SHA256, '')).toThrow(/plain file name/)
    expect(() => formatChecksumSidecar(ABC_SHA256, 'folder/app.exe')).toThrow(/plain file name/)
    expect(() => formatChecksumSidecar(ABC_SHA256, 'folder\\app.exe')).toThrow(/plain file name/)
    expect(() => formatChecksumSidecar(ABC_SHA256, '..')).toThrow(/plain file name/)
  })

  it('parses canonical lines, binary markers and optional trailing CRLF', () => {
    expect(parseChecksumSidecar(`${SAMPLE_SHA256}  app.exe\n`, 'app.exe')).toEqual({
      digest: SAMPLE_SHA256,
      fileName: 'app.exe',
    })
    expect(parseChecksumSidecar(`${SAMPLE_SHA256.toUpperCase()} *app.exe`)).toEqual({
      digest: SAMPLE_SHA256,
      fileName: 'app.exe',
    })
    expect(parseChecksumSidecar(`${SAMPLE_SHA256}  app.exe\r\n`, 'app.exe')).toEqual({
      digest: SAMPLE_SHA256,
      fileName: 'app.exe',
    })
  })

  it('rejects malformed, multi-line or mismatched sidecars', () => {
    const cases = [
      '',
      '\n',
      'not a checksum\n',
      `${SAMPLE_SHA256} app.exe\n`,
      `${SAMPLE_SHA256}  app.exe\nextra\n`,
      `${SAMPLE_SHA256}  ../app.exe\n`,
      `${SAMPLE_SHA256}  folder/app.exe\n`,
      `${SAMPLE_SHA256}  app.exe\n\n`,
    ]
    for (const content of cases) {
      expect(() => parseChecksumSidecar(content)).toThrow()
    }
    expect(() => parseChecksumSidecar(`${SAMPLE_SHA256}  app.exe\n`, 'other.exe')).toThrow(
      /expected "other.exe"/,
    )
  })
})

describe('sha256File', () => {
  it('hashes a file with SHA-256', async () => {
    const filePath = await writeArtifactFile('abc.txt', 'abc')

    await expect(sha256File(filePath)).resolves.toBe(ABC_SHA256)
  })

  it('rejects a missing file', async () => {
    await expect(sha256File(path.join(tempDir, 'missing.bin'))).rejects.toThrow(/Could not hash/)
  })
})

describe('writeArtifactChecksum', () => {
  it('writes deterministic canonical sidecar content next to the artifact', async () => {
    const artifactPath = await writeArtifactFile('FerroAPI.exe', 'hello')

    const written = await writeArtifactChecksum(artifactPath, 'GUI executable')
    expect(written).toMatchObject({
      artifactPath,
      sidecarPath: `${artifactPath}.sha256`,
      digest: SAMPLE_SHA256,
      fileName: 'FerroAPI.exe',
    })
    expect(sidecarPathFor(artifactPath)).toBe(`${artifactPath}.sha256`)
    expect(await readFile(written.sidecarPath, 'utf8')).toBe(`${SAMPLE_SHA256}  FerroAPI.exe\n`)
    const entries = await readdir(tempDir)
    expect(entries.sort()).toEqual(['FerroAPI.exe', 'FerroAPI.exe.sha256'])
  })

  it('replaces an existing sidecar and matches the collector digest substring check', async () => {
    const artifactPath = await writeArtifactFile('setup.exe', 'installer payload')
    const sidecarPath = sidecarPathFor(artifactPath)
    await writeFile(sidecarPath, 'stale\n', 'utf8')

    const written = await writeArtifactChecksum(artifactPath)
    const content = await readFile(sidecarPath, 'utf8')

    expect(content).toBe(`${written.digest}  setup.exe\n`)
    expect(content.toLowerCase()).toContain(written.digest)
  })

  it('refuses missing, empty and directory artifacts without writing sidecars', async () => {
    const missing = path.join(tempDir, 'missing.exe')
    const empty = await writeArtifactFile('empty.exe', '')
    const directory = path.join(tempDir, 'folder')
    await mkdir(directory)

    await expect(writeArtifactChecksum(missing)).rejects.toThrow(/Missing/)
    await expect(writeArtifactChecksum(empty)).rejects.toThrow(/empty/)
    await expect(writeArtifactChecksum(directory)).rejects.toThrow(/not a regular file/)
    expect(await readdir(tempDir)).not.toContain('missing.exe.sha256')
    expect(await readdir(tempDir)).not.toContain('empty.exe.sha256')
    expect(await readdir(tempDir)).not.toContain('folder.sha256')
  })
})

describe('verifyArtifactChecksum', () => {
  it('accepts a matching sidecar for an unchanged artifact', async () => {
    const artifactPath = await writeArtifactFile('FerroAPI_0.1.0_x64-setup.exe', 'installer')
    await writeArtifactChecksum(artifactPath)

    const result = await verifyArtifactChecksum(artifactPath, 'NSIS installer')

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.digest).toBe(createHash('sha256').update('installer').digest('hex'))
    }
  })

  it('fails when the sidecar is missing', async () => {
    const artifactPath = await writeArtifactFile('FerroAPI.exe', 'hello')

    const result = await verifyArtifactChecksum(artifactPath, 'GUI executable')

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]).toContain('Missing GUI executable SHA-256 sidecar')
    }
  })

  it('fails when the artifact changes after the sidecar was generated', async () => {
    const artifactPath = await writeArtifactFile('FerroAPI.exe', 'hello')
    await writeArtifactChecksum(artifactPath)
    await writeFile(artifactPath, 'hello, tampered')

    const result = await verifyArtifactChecksum(artifactPath, 'GUI executable')

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.join('\n')).toMatch(/SHA-256 mismatch/)
    }
  })

  it('fails when the sidecar digest is tampered', async () => {
    const artifactPath = await writeArtifactFile('FerroAPI.exe', 'hello')
    const sidecarPath = sidecarPathFor(artifactPath)
    await writeFile(sidecarPath, `${ABC_SHA256}  FerroAPI.exe\n`, 'utf8')

    const result = await verifyArtifactChecksum(artifactPath)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.join('\n')).toMatch(/SHA-256 mismatch/)
    }
  })

  it('fails on malformed, empty, oversized or wrong-name sidecars', async () => {
    const artifactPath = await writeArtifactFile('FerroAPI.exe', 'hello')
    const sidecarPath = sidecarPathFor(artifactPath)

    const contents = [
      '',
      'not a checksum\n',
      `${SAMPLE_SHA256}  other.exe\n`,
      `${SAMPLE_SHA256}  FerroAPI.exe\nextra\n`,
      'a'.repeat(MAX_SIDECAR_BYTES + 1),
    ]
    for (const content of contents) {
      await writeFile(sidecarPath, content, 'utf8')
      const result = await verifyArtifactChecksum(artifactPath)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0)
      }
    }
  })

  it('fails for missing, empty and non-regular artifacts', async () => {
    const missing = path.join(tempDir, 'missing.exe')
    const empty = await writeArtifactFile('empty.exe', '')
    const directory = path.join(tempDir, 'folder')
    await mkdir(directory)

    for (const artifactPath of [missing, empty, directory]) {
      const result = await verifyArtifactChecksum(artifactPath)
      expect(result.ok).toBe(false)
    }
  })
})
