// @ts-check
//! Small filesystem, hashing and JSON helpers shared by the real-world harness.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Hash a file with SHA-256 without loading it into memory.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('error', (error) => {
      reject(new Error(`Could not read ${filePath}: ${error.message}`))
    })
    stream.on('data', (chunk) => {
      hash.update(chunk)
    })
    stream.on('end', () => {
      resolve(hash.digest('hex'))
    })
  })
}

/**
 * Hash a UTF-8 string with SHA-256.
 * @param {string} value
 * @returns {string}
 */
export function sha256Text(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Hash a byte buffer with SHA-256.
 * @param {Buffer | Uint8Array} value
 * @returns {string}
 */
export function sha256Buffer(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * @param {string} filePath
 * @returns {Promise<{ size: number, sha256: string }>}
 */
export async function fileInfo(filePath) {
  const info = await stat(filePath)
  if (!info.isFile()) {
    throw new Error(`Expected a regular file: ${filePath}`)
  }
  return { size: info.size, sha256: await sha256File(filePath) }
}

/**
 * Read a UTF-8 JSON file and strip an optional BOM.
 * @param {string} filePath
 * @returns {Promise<any>}
 */
export async function readJsonFile(filePath) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    throw new Error(
      `Could not read JSON file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Write pretty JSON with a trailing newline.
 * @param {string} filePath
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function writeJsonFile(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/**
 * Resolve a relative path and reject absolute paths or traversal outside `root`.
 * @param {string} root
 * @param {string} relative
 * @returns {string}
 */
export function safeJoin(root, relative) {
  if (typeof relative !== 'string' || relative.length === 0) {
    throw new Error(`Expected a non-empty relative path under ${root}`)
  }
  if (path.isAbsolute(relative)) {
    throw new Error(`Path must be relative, received ${relative}`)
  }
  const resolvedRoot = path.resolve(root)
  const target = path.resolve(resolvedRoot, relative)
  if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Path escapes ${resolvedRoot}: ${relative}`)
  }
  return target
}

/**
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function pathExists(filePath) {
  try {
    await stat(filePath)
    return true
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

/**
 * Copy one file into a root, creating parent folders and rejecting traversal.
 * @param {string} root
 * @param {string} relative
 * @param {string} sourcePath
 * @returns {Promise<string>}
 */
export async function copyIntoRoot(root, relative, sourcePath) {
  const target = safeJoin(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await copyFile(sourcePath, target)
  return target
}

/**
 * Median of the finite numeric values, or null for an empty list.
 * @param {Array<number | null | undefined>} values
 * @returns {number | null}
 */
export function median(values) {
  /** @type {number[]} */
  const numbers = []
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      numbers.push(value)
    }
  }
  numbers.sort((left, right) => left - right)
  if (numbers.length === 0) {
    return null
  }
  const middle = Math.floor(numbers.length / 2)
  if (numbers.length % 2 === 1) {
    return numbers[middle]
  }
  return (numbers[middle - 1] + numbers[middle]) / 2
}
