// @vitest-environment node
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SENTINEL_FILES,
  SENTINEL_RELATIVE_PATHS,
  TEMP_PREFIX,
  cleanupAppDataSentinels,
  compareFileSnapshots,
  createAppDataSentinels,
  createSentinelWorkspace,
  createTempRoot,
  isSafeTempRoot,
  removeTempRoot,
  sha256Buffer,
  snapshotDirectory,
} from './fixtures.mjs'

/** @type {string[]} */
const tempRoots = []

/**
 * @returns {Promise<string>}
 */
async function makeTempRoot() {
  const root = await createTempRoot()
  tempRoots.push(root)
  return root
}

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await removeTempRoot(root)
  }
})

describe('isSafeTempRoot', () => {
  it('accepts a unique direct child of the temp directory with the harness prefix', async () => {
    const root = await makeTempRoot()

    expect(path.basename(root).startsWith(TEMP_PREFIX)).toBe(true)
    expect(isSafeTempRoot(root)).toBe(true)
  })

  it('accepts a matching name under an explicit base and prefix', () => {
    const candidate = path.join(os.tmpdir(), 'custom-run-1')

    expect(isSafeTempRoot(candidate, os.tmpdir(), 'custom-')).toBe(true)
  })

  it('rejects the temp directory itself, nested paths and other names', async () => {
    const root = await makeTempRoot()

    expect(isSafeTempRoot(os.tmpdir())).toBe(false)
    expect(isSafeTempRoot(path.join(root, 'nested'))).toBe(false)
    expect(isSafeTempRoot(path.join(os.tmpdir(), 'not-ferroapi-temp'))).toBe(false)
    expect(isSafeTempRoot(path.join(os.tmpdir(), TEMP_PREFIX))).toBe(false)
    expect(isSafeTempRoot(path.join(os.tmpdir(), '..', `${TEMP_PREFIX}escape`))).toBe(false)
    expect(isSafeTempRoot('')).toBe(false)
  })
})

describe('removeTempRoot', () => {
  it('refuses a path that is not a harness temp root', async () => {
    const unsafe = path.join(os.tmpdir(), 'ferroapi-unsafe-removal-test')

    await expect(removeTempRoot(unsafe)).rejects.toThrow(/Refusing to remove path/)
  })
})

describe('sha256Buffer', () => {
  it('returns stable SHA-256 digests', () => {
    expect(sha256Buffer(Buffer.from(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(sha256Buffer(Buffer.from('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(sha256Buffer(new Uint8Array([97, 98, 99]))).toBe(sha256Buffer(Buffer.from('abc')))
    expect(sha256Buffer(Buffer.from('abc'))).not.toBe(sha256Buffer(Buffer.from('abd')))
  })
})

describe('sentinel workspace snapshots', () => {
  it('creates every sentinel file with a stable snapshot', async () => {
    const root = await makeTempRoot()
    const workspace = await createSentinelWorkspace(root)
    const snapshot = await snapshotDirectory(workspace)
    const files = /** @type {Record<string, string>} */ (/** @type {unknown} */ (SENTINEL_FILES))

    expect(snapshot.map((entry) => entry.relativePath)).toEqual([...SENTINEL_RELATIVE_PATHS].sort())
    for (const entry of snapshot) {
      expect(entry.size).toBe(Buffer.byteLength(files[entry.relativePath], 'utf8'))
      expect(entry.sha256).toBe(sha256Buffer(Buffer.from(files[entry.relativePath], 'utf8')))
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('accepts an unchanged snapshot', async () => {
    const root = await makeTempRoot()
    const workspace = await createSentinelWorkspace(root)
    const before = await snapshotDirectory(workspace)
    const after = await snapshotDirectory(workspace)

    expect(compareFileSnapshots(before, after)).toEqual([])
  })

  it('detects changed, missing and extra files', async () => {
    const root = await makeTempRoot()
    const workspace = await createSentinelWorkspace(root)
    const baseline = await snapshotDirectory(workspace)

    await writeFile(path.join(workspace, 'notes.txt'), 'changed\n', 'utf8')
    const changed = compareFileSnapshots(baseline, await snapshotDirectory(workspace))
    expect(changed).toHaveLength(1)
    expect(changed[0]).toContain('Sentinel file changed: notes.txt')

    await rm(path.join(workspace, 'notes.txt'))
    const missing = compareFileSnapshots(baseline, await snapshotDirectory(workspace))
    expect(missing).toContain('Sentinel file is missing: notes.txt')

    await writeFile(path.join(workspace, 'extra.txt'), 'extra\n', 'utf8')
    const extra = compareFileSnapshots(baseline, await snapshotDirectory(workspace))
    expect(extra).toContain('Unexpected extra file in sentinel workspace: extra.txt')
  })
})

describe('app data sentinels', () => {
  it('creates and removes only its own files and directories', async () => {
    const root = await makeTempRoot()
    const roaming = path.join(root, 'roaming')
    const local = path.join(root, 'local')

    const sentinels = await createAppDataSentinels(roaming, local)
    await expect(access(path.join(roaming, 'smoke-sentinel.txt'))).resolves.toBeUndefined()
    await expect(access(path.join(local, 'nested', 'smoke-sentinel.txt'))).resolves.toBeUndefined()
    expect(sentinels.roots).toEqual([roaming, local])

    await cleanupAppDataSentinels(sentinels)
    await expect(access(roaming)).rejects.toThrow()
    await expect(access(local)).rejects.toThrow()
  })

  it('refuses to create sentinels when a root already exists', async () => {
    const root = await makeTempRoot()
    const roaming = path.join(root, 'roaming')
    const local = path.join(root, 'local')
    await mkdir(roaming)

    await expect(createAppDataSentinels(roaming, local)).rejects.toThrow(/already exists/)
  })

  it('leaves a non-empty directory in place and reports it', async () => {
    const root = await makeTempRoot()
    const roaming = path.join(root, 'roaming')
    const local = path.join(root, 'local')
    const sentinels = await createAppDataSentinels(roaming, local)
    await writeFile(path.join(local, 'unrelated.txt'), 'keep me\n', 'utf8')

    await expect(cleanupAppDataSentinels(sentinels)).rejects.toThrow(/not empty/)
    await expect(access(path.join(local, 'unrelated.txt'))).resolves.toBeUndefined()
  })
})
