// @ts-check
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const TEMP_PREFIX = 'ferroapi-smoke-'

/** Sentinel files that must survive install and uninstall unchanged. */
export const SENTINEL_FILES = Object.freeze({
  '.ferroapi/workspace.json': `${JSON.stringify(
    { name: 'smoke-workspace', version: 1, description: 'FerroAPI installer smoke sentinel' },
    null,
    2,
  )}\n`,
  'requests/smoke.ferro.json': `${JSON.stringify(
    {
      name: 'smoke request',
      method: 'GET',
      url: 'https://example.invalid/smoke',
      description: 'Unrelated request file that uninstall must preserve',
    },
    null,
    2,
  )}\n`,
  '.ferroapi/environments/dev.secrets.json': `${JSON.stringify(
    { token: 'sentinel-not-a-real-secret' },
    null,
    2,
  )}\n`,
  'notes.txt': 'FerroAPI installer smoke sentinel. This file must stay unchanged.\n',
})

export const SENTINEL_RELATIVE_PATHS = Object.freeze(Object.keys(SENTINEL_FILES))

/**
 * Snapshot of one file in a sentinel directory.
 * @typedef {object} FileSnapshotEntry
 * @property {string} relativePath POSIX-style path relative to the snapshot root.
 * @property {number} size File size in bytes.
 * @property {string} sha256 Lowercase hex SHA-256 digest.
 */

/**
 * Files and directories created by the guarded app-data opt-in test.
 * @typedef {object} AppDataSentinels
 * @property {string[]} roots Roaming and local app data directories.
 * @property {string[]} files Created files.
 * @property {string[]} dirs Created directories in creation order.
 */

/**
 * Create a unique temporary root directory for one smoke run.
 * @returns {Promise<string>}
 */
export async function createTempRoot() {
  return mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
}

/**
 * Check that a path is a direct child of the temp directory with the harness prefix.
 * @param {string} tempRoot
 * @param {string} [tempBase]
 * @param {string} [prefix]
 * @returns {boolean}
 */
export function isSafeTempRoot(tempRoot, tempBase = os.tmpdir(), prefix = TEMP_PREFIX) {
  if (typeof tempRoot !== 'string' || tempRoot.length === 0) {
    return false
  }
  const resolved = path.resolve(tempRoot)
  const base = path.resolve(tempBase)
  if (path.dirname(resolved) !== base) {
    return false
  }
  const name = path.basename(resolved)
  return name.startsWith(prefix) && name.length > prefix.length
}

/**
 * Remove a harness-owned temp root. Refuses any path outside the temp directory.
 * @param {string} tempRoot
 * @returns {Promise<void>}
 */
export async function removeTempRoot(tempRoot) {
  if (!isSafeTempRoot(tempRoot)) {
    throw new Error(`Refusing to remove path that is not a harness temp root: ${tempRoot}`)
  }
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

/**
 * Create the sentinel workspace files under the temp root.
 * @param {string} tempRoot
 * @returns {Promise<string>} Workspace directory path.
 */
export async function createSentinelWorkspace(tempRoot) {
  const workspaceDir = path.join(tempRoot, 'workspace')
  for (const [relativePath, content] of Object.entries(SENTINEL_FILES)) {
    const filePath = path.join(workspaceDir, ...relativePath.split('/'))
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, content, 'utf8')
  }
  return workspaceDir
}

/**
 * Compute the SHA-256 hex digest of a buffer.
 * @param {Uint8Array} content
 * @returns {string}
 */
export function sha256Buffer(content) {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Recursively list files under a directory with sizes and SHA-256 hashes.
 * @param {string} directory
 * @returns {Promise<FileSnapshotEntry[]>}
 */
export async function snapshotDirectory(directory) {
  /** @type {FileSnapshotEntry[]} */
  const entries = []

  /**
   * @param {string} currentDir
   * @param {string} prefix
   * @returns {Promise<void>}
   */
  async function visit(currentDir, prefix) {
    const children = await readdir(currentDir, { withFileTypes: true })
    for (const child of children) {
      const childPath = path.join(currentDir, child.name)
      const relativePath = prefix === '' ? child.name : `${prefix}/${child.name}`
      if (child.isDirectory()) {
        await visit(childPath, relativePath)
      } else if (child.isFile()) {
        const buffer = await readFile(childPath)
        entries.push({
          relativePath,
          size: buffer.length,
          sha256: sha256Buffer(buffer),
        })
      } else {
        throw new Error(`Unsupported entry type in sentinel directory: ${childPath}`)
      }
    }
  }

  await visit(directory, '')
  entries.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  )
  return entries
}

/**
 * Compare before and after snapshots and return human-readable problems.
 * @param {FileSnapshotEntry[]} before
 * @param {FileSnapshotEntry[]} after
 * @returns {string[]}
 */
export function compareFileSnapshots(before, after) {
  /** @type {string[]} */
  const problems = []
  const afterByPath = new Map(after.map((entry) => [entry.relativePath, entry]))
  const beforePaths = new Set(before.map((entry) => entry.relativePath))

  for (const entry of before) {
    const current = afterByPath.get(entry.relativePath)
    if (current === undefined) {
      problems.push(`Sentinel file is missing: ${entry.relativePath}`)
    } else if (current.size !== entry.size || current.sha256 !== entry.sha256) {
      problems.push(
        `Sentinel file changed: ${entry.relativePath} (sha256 ${entry.sha256} -> ${current.sha256})`,
      )
    }
  }
  for (const entry of after) {
    if (!beforePaths.has(entry.relativePath)) {
      problems.push(`Unexpected extra file in sentinel workspace: ${entry.relativePath}`)
    }
  }
  return problems
}

/**
 * Create app-data sentinel files. Refuses if either root already exists.
 * @param {string} roamingDir
 * @param {string} localDir
 * @returns {Promise<AppDataSentinels>}
 */
export async function createAppDataSentinels(roamingDir, localDir) {
  for (const root of [roamingDir, localDir]) {
    if (await pathExists(root)) {
      throw new Error(`Refusing to create app data sentinels: ${root} already exists.`)
    }
  }

  /** @type {AppDataSentinels} */
  const sentinels = { roots: [roamingDir, localDir], files: [], dirs: [] }
  try {
    await mkdir(roamingDir)
    sentinels.dirs.push(roamingDir)
    const roamingFile = path.join(roamingDir, 'smoke-sentinel.txt')
    await writeFile(roamingFile, 'roaming app data sentinel\n', 'utf8')
    sentinels.files.push(roamingFile)

    await mkdir(localDir)
    sentinels.dirs.push(localDir)
    const nestedDir = path.join(localDir, 'nested')
    await mkdir(nestedDir)
    sentinels.dirs.push(nestedDir)
    const localFile = path.join(nestedDir, 'smoke-sentinel.txt')
    await writeFile(localFile, 'local app data sentinel\n', 'utf8')
    sentinels.files.push(localFile)
  } catch (error) {
    try {
      await cleanupAppDataSentinels(sentinels)
    } catch {
      // Keep the original creation error.
    }
    throw error
  }
  return sentinels
}

/**
 * Remove only files and directories created by createAppDataSentinels.
 * Never recursively deletes a directory.
 * @param {AppDataSentinels} sentinels
 * @returns {Promise<void>}
 */
export async function cleanupAppDataSentinels(sentinels) {
  /** @type {string[]} */
  const problems = []

  for (const file of [...sentinels.files].reverse()) {
    try {
      await rm(file, { force: true })
    } catch (error) {
      if (!isMissingPath(error)) {
        problems.push(`Cannot remove sentinel file ${file}: ${errorMessage(error)}`)
      }
    }
  }

  const dirs = [...sentinels.dirs].sort((left, right) => pathDepth(right) - pathDepth(left))
  for (const dir of dirs) {
    try {
      await rmdir(dir)
    } catch (error) {
      if (isMissingPath(error)) {
        continue
      }
      if (isNotEmptyError(error)) {
        problems.push(`Directory is not empty, left in place: ${dir}`)
      } else {
        problems.push(`Cannot remove sentinel directory ${dir}: ${errorMessage(error)}`)
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(problems.join('; '))
  }
}

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch (error) {
    if (isMissingPath(error)) {
      return false
    }
    throw error
  }
}

/**
 * @param {string} targetPath
 * @returns {number}
 */
function pathDepth(targetPath) {
  return targetPath.split(/[\\/]/).filter((part) => part.length > 0).length
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingPath(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isNotEmptyError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOTEMPTY' || error.code === 'EEXIST')
  )
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
