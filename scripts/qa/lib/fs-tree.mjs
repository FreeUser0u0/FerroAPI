// @ts-check
// Temp run roots and deterministic SHA-256 workspace tree snapshots.

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const QA_TEMP_PREFIX = 'ferroapi-qa-'

/**
 * @param {string} label
 * @returns {Promise<string>}
 */
export async function createRunRoot(label) {
  const safe = label.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const root = path.join(
    path.resolve(os.tmpdir()),
    `${QA_TEMP_PREFIX}${safe}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
  )
  await mkdir(root, { recursive: false })
  return root
}

/**
 * @param {string} root
 */
export function assertOwnedRunRoot(root) {
  const resolved = path.resolve(root)
  if (path.dirname(resolved) !== path.resolve(os.tmpdir())) {
    throw new Error(`Refusing to remove a folder outside the OS temp folder: ${resolved}`)
  }
  if (!path.basename(resolved).startsWith(QA_TEMP_PREFIX)) {
    throw new Error(`Refusing to remove a folder without the QA temp prefix: ${resolved}`)
  }
  return resolved
}

/**
 * @param {string} root
 */
export async function removeRunRoot(root) {
  const resolved = assertOwnedRunRoot(root)
  await rm(resolved, { recursive: true, force: true })
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function sha256FileHex(filePath) {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Snapshot every file under a folder as `relative/path -> sha256`.
 * @param {string} root
 * @returns {Promise<Record<string, string>>}
 */
export async function snapshotTree(root) {
  /** @type {Record<string, string>} */
  const result = {}
  async function walk(current, prefix) {
    const entries = await readdir(current, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(absolute, relative)
      } else if (entry.isFile()) {
        result[relative] = await sha256FileHex(absolute)
      }
    }
  }
  await walk(root, '')
  return result
}

/**
 * @param {Record<string, string>} before
 * @param {Record<string, string>} after
 * @returns {{ equal: boolean, changed: string[], added: string[], removed: string[] }}
 */
export function diffTrees(before, after) {
  const beforeKeys = Object.keys(before).sort()
  const afterKeys = Object.keys(after).sort()
  const added = afterKeys.filter((key) => !(key in before))
  const removed = beforeKeys.filter((key) => !(key in after))
  const changed = beforeKeys.filter((key) => key in after && before[key] !== after[key])
  return {
    equal: isDeepStrictEqual(before, after),
    changed,
    added,
    removed,
  }
}

/**
 * List relative files under a folder (sorted, forward slashes).
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function listRelativeFiles(root) {
  const snapshot = await snapshotTree(root)
  return Object.keys(snapshot).sort()
}

/**
 * @param {string} filePath
 * @param {string} content
 */
export async function writeText(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
}
