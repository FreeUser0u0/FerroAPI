// @ts-check
//! SHA-256 sidecar generation and verification for release artifacts.

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Suffix appended to an artifact path to form its SHA-256 sidecar path. */
export const SIDECAR_SUFFIX = '.sha256'

/** Largest sidecar accepted by verification, in bytes. */
export const MAX_SIDECAR_BYTES = 4096

const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/
const SIDECAR_LINE_PATTERN = /^([0-9a-fA-F]{64}) [ *]([^\r\n]+)$/

/**
 * @typedef {object} ChecksumSidecar
 * @property {string} digest Lowercase 64-character SHA-256 hex digest.
 * @property {string} fileName Artifact file name named by the sidecar.
 */

/**
 * @typedef {object} WrittenChecksum
 * @property {string} artifactPath
 * @property {string} sidecarPath
 * @property {string} digest
 * @property {string} fileName
 */

/**
 * @typedef {{ ok: true, artifactPath: string, sidecarPath: string, label: string, digest: string } | { ok: false, artifactPath: string, sidecarPath: string, label: string, errors: string[] }} ChecksumVerification
 */

/**
 * Build the sidecar path for an artifact.
 * @param {string} artifactPath
 * @returns {string}
 */
export function sidecarPathFor(artifactPath) {
  return `${artifactPath}${SIDECAR_SUFFIX}`
}

/**
 * Hash a file with SHA-256 by streaming it in chunks.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('error', (error) => {
      reject(new Error(`Could not hash ${filePath}: ${error.message}`, { cause: error }))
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
 * Format the canonical sidecar content: `<digest>  <file name>\n`.
 * @param {string} digest
 * @param {string} fileName
 * @returns {string}
 */
export function formatChecksumSidecar(digest, fileName) {
  if (typeof digest !== 'string' || !SHA256_HEX_PATTERN.test(digest)) {
    throw new Error('SHA-256 digest must be 64 hexadecimal characters')
  }
  validateFileName(fileName)
  return `${digest.toLowerCase()}  ${fileName}\n`
}

/**
 * Parse canonical or standard `sha256sum`-style sidecar content.
 * Exactly one checksum line is accepted; a single trailing line ending is optional.
 * @param {string} content
 * @param {string} [expectedFileName]
 * @returns {ChecksumSidecar}
 */
export function parseChecksumSidecar(content, expectedFileName) {
  if (typeof content !== 'string' || content.length === 0) {
    throw new Error('sidecar content is empty')
  }
  let line = content
  if (line.endsWith('\r\n')) {
    line = line.slice(0, -2)
  } else if (line.endsWith('\n')) {
    line = line.slice(0, -1)
  }
  if (line.length === 0 || /[\r\n]/.test(line)) {
    throw new Error('sidecar must contain exactly one checksum line')
  }
  const match = SIDECAR_LINE_PATTERN.exec(line)
  if (!match) {
    throw new Error('sidecar line must be "<64 hex>  <file name>"')
  }
  const digest = match[1].toLowerCase()
  const fileName = match[2]
  validateFileName(fileName)
  if (expectedFileName !== undefined && fileName !== expectedFileName) {
    throw new Error(`sidecar names "${fileName}", expected "${expectedFileName}"`)
  }
  return { digest, fileName }
}

/**
 * Generate or replace the SHA-256 sidecar for one artifact.
 * The artifact must exist as a non-empty regular file. The sidecar is written
 * atomically with UTF-8 (no BOM), LF and a trailing newline.
 * @param {string} artifactPath
 * @param {string} [label]
 * @returns {Promise<WrittenChecksum>}
 */
export async function writeArtifactChecksum(artifactPath, label = path.basename(artifactPath)) {
  await requireArtifact(artifactPath, label)
  const digest = await sha256File(artifactPath)
  const fileName = path.basename(artifactPath)
  const sidecarPath = sidecarPathFor(artifactPath)
  const content = formatChecksumSidecar(digest, fileName)
  const tempPath = `${sidecarPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', flag: 'wx' })
    await rename(tempPath, sidecarPath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw new Error(`Could not write SHA-256 sidecar ${sidecarPath}: ${errorMessage(error)}`, {
      cause: error,
    })
  }
  return { artifactPath, sidecarPath, digest, fileName }
}

/**
 * Verify that an artifact has a valid, matching SHA-256 sidecar.
 * Reports missing or empty artifacts, missing or malformed sidecars, file name
 * mismatches and digest mismatches. Never writes to disk.
 * @param {string} artifactPath
 * @param {string} [label]
 * @returns {Promise<ChecksumVerification>}
 */
export async function verifyArtifactChecksum(artifactPath, label = path.basename(artifactPath)) {
  /** @type {string[]} */
  const errors = []
  const sidecarPath = sidecarPathFor(artifactPath)
  const fileName = path.basename(artifactPath)

  /** @type {import('node:fs').Stats | null} */
  let artifactInfo = null
  try {
    artifactInfo = await stat(artifactPath)
  } catch (error) {
    errors.push(
      isMissingPath(error)
        ? `Missing ${label} artifact for checksum verification: ${artifactPath}`
        : `Cannot inspect ${label} artifact ${artifactPath}: ${errorMessage(error)}`,
    )
  }
  if (artifactInfo !== null) {
    if (!artifactInfo.isFile()) {
      errors.push(`${label} artifact is not a regular file: ${artifactPath}`)
    } else if (artifactInfo.size === 0) {
      errors.push(`${label} artifact is empty: ${artifactPath}`)
    }
  }

  /** @type {ChecksumSidecar | null} */
  let parsed = null
  try {
    const sidecarInfo = await stat(sidecarPath)
    if (!sidecarInfo.isFile()) {
      errors.push(`${label} SHA-256 sidecar is not a regular file: ${sidecarPath}`)
    } else if (sidecarInfo.size === 0) {
      errors.push(`${label} SHA-256 sidecar is empty: ${sidecarPath}`)
    } else if (sidecarInfo.size > MAX_SIDECAR_BYTES) {
      errors.push(
        `${label} SHA-256 sidecar is too large (${sidecarInfo.size} bytes, max ${MAX_SIDECAR_BYTES}): ${sidecarPath}`,
      )
    } else {
      const buffer = await readFile(sidecarPath)
      if (buffer.length > MAX_SIDECAR_BYTES) {
        errors.push(
          `${label} SHA-256 sidecar is too large (${buffer.length} bytes, max ${MAX_SIDECAR_BYTES}): ${sidecarPath}`,
        )
      } else {
        try {
          parsed = parseChecksumSidecar(buffer.toString('utf8'), fileName)
        } catch (error) {
          errors.push(`Invalid ${label} SHA-256 sidecar ${sidecarPath}: ${errorMessage(error)}`)
        }
      }
    }
  } catch (error) {
    if (isMissingPath(error)) {
      errors.push(`Missing ${label} SHA-256 sidecar: ${sidecarPath}`)
    } else {
      errors.push(`Cannot read ${label} SHA-256 sidecar ${sidecarPath}: ${errorMessage(error)}`)
    }
  }

  /** @type {string | null} */
  let actualDigest = null
  if (artifactInfo !== null && artifactInfo.isFile() && artifactInfo.size > 0) {
    try {
      actualDigest = await sha256File(artifactPath)
    } catch (error) {
      errors.push(`Cannot compute SHA-256 for ${label} (${artifactPath}): ${errorMessage(error)}`)
    }
  }

  if (parsed !== null && actualDigest !== null && parsed.digest !== actualDigest) {
    errors.push(
      `SHA-256 mismatch for ${label} (${artifactPath}): sidecar has ${parsed.digest}, computed ${actualDigest}`,
    )
  }

  if (errors.length > 0 || parsed === null || actualDigest === null) {
    if (errors.length === 0) {
      errors.push(`Could not verify ${label} (${artifactPath})`)
    }
    return { ok: false, artifactPath, sidecarPath, label, errors }
  }
  return { ok: true, artifactPath, sidecarPath, label, digest: actualDigest }
}

/**
 * @param {string} artifactPath
 * @param {string} label
 * @returns {Promise<void>}
 */
async function requireArtifact(artifactPath, label) {
  /** @type {import('node:fs').Stats} */
  let info
  try {
    info = await stat(artifactPath)
  } catch (error) {
    if (isMissingPath(error)) {
      throw new Error(`Missing ${label} artifact for checksum generation: ${artifactPath}`)
    }
    throw new Error(`Cannot inspect ${label} artifact ${artifactPath}: ${errorMessage(error)}`, {
      cause: error,
    })
  }
  if (!info.isFile()) {
    throw new Error(`${label} artifact is not a regular file: ${artifactPath}`)
  }
  if (info.size === 0) {
    throw new Error(`${label} artifact is empty: ${artifactPath}`)
  }
}

/**
 * @param {string} fileName
 * @returns {void}
 */
function validateFileName(fileName) {
  if (
    typeof fileName !== 'string' ||
    fileName.length === 0 ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0')
  ) {
    throw new Error('sidecar file name must be a plain file name without path separators')
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingPath(error) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
