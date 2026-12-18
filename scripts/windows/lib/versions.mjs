// @ts-check
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { runProcess } from './exec.mjs'

const SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const CARGO_PACKAGE_NAME = 'ferro-api'

/**
 * A version read from one project file.
 * @typedef {object} VersionEntry
 * @property {string} source Human-readable source name.
 * @property {string} version Version string read from the source.
 */

/**
 * Result of validating version parity.
 * @typedef {{ ok: true, version: string } | { ok: false, errors: string[] }} VersionCheck
 */

/**
 * All version sources and their parity check.
 * @typedef {object} VersionReport
 * @property {VersionEntry[]} entries
 * @property {VersionCheck} check
 */

/**
 * Check whether a string is a strict semver version.
 * @param {string} version
 * @returns {boolean}
 */
export function isSemver(version) {
  return SEMVER_PATTERN.test(version)
}

/**
 * Validate that every entry is a semver version and that all versions match.
 * @param {VersionEntry[]} entries
 * @returns {VersionCheck}
 */
export function validateVersionEquality(entries) {
  if (entries.length === 0) {
    return { ok: false, errors: ['No version sources were provided.'] }
  }

  /** @type {string[]} */
  const errors = []
  for (const entry of entries) {
    if (!isSemver(entry.version)) {
      errors.push(`${entry.source} has an invalid semver version: "${entry.version}"`)
    }
  }

  const versions = new Set(entries.map((entry) => entry.version))
  if (versions.size > 1) {
    const details = entries.map((entry) => `${entry.source}=${entry.version}`).join(', ')
    errors.push(`Version mismatch across sources: ${details}`)
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, version: entries[0].version }
}

/**
 * Read package.json and return its version field.
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
export async function readPackageVersion(repoRoot) {
  const filePath = path.join(repoRoot, 'package.json')
  const data = await readJsonObject(filePath)
  return requireStringVersion(data, 'package.json')
}

/**
 * Read src-tauri/tauri.conf.json and return its version field.
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
export async function readTauriVersion(repoRoot) {
  const filePath = path.join(repoRoot, 'src-tauri', 'tauri.conf.json')
  const data = await readJsonObject(filePath)
  return requireStringVersion(data, 'src-tauri/tauri.conf.json')
}

/**
 * Read the ferro-api version through `cargo metadata`.
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
export async function readCargoVersion(repoRoot) {
  const manifestPath = path.join(repoRoot, 'src-tauri', 'Cargo.toml')
  const result = await runProcess(
    'cargo',
    ['metadata', '--no-deps', '--format-version', '1', '--manifest-path', manifestPath],
    { cwd: repoRoot, timeoutMs: 120_000 },
  )
  if (!result.ok) {
    const detail =
      result.stderr.trim() ||
      result.error?.message ||
      `cargo exited with code ${result.exitCode ?? 'unknown'}`
    throw new Error(`cargo metadata failed: ${detail}`)
  }

  /** @type {unknown} */
  let metadata
  try {
    metadata = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error('cargo metadata returned invalid JSON', { cause: error })
  }

  const packages = asRecord(metadata)?.packages
  if (!Array.isArray(packages)) {
    throw new Error('cargo metadata does not contain a packages array')
  }
  const pkg = packages
    .map((candidate) => asRecord(candidate))
    .find((candidate) => candidate?.name === CARGO_PACKAGE_NAME)
  if (!pkg) {
    throw new Error(`cargo metadata does not contain package "${CARGO_PACKAGE_NAME}"`)
  }
  return requireStringVersion(pkg, `cargo package "${CARGO_PACKAGE_NAME}"`)
}

/**
 * Load all version sources and check that they agree.
 * @param {string} repoRoot
 * @returns {Promise<VersionReport>}
 */
export async function loadVersions(repoRoot) {
  const [packageVersion, tauriVersion, cargoVersion] = await Promise.all([
    readPackageVersion(repoRoot),
    readTauriVersion(repoRoot),
    readCargoVersion(repoRoot),
  ])
  const entries = [
    { source: 'package.json', version: packageVersion },
    { source: 'src-tauri/tauri.conf.json', version: tauriVersion },
    { source: 'src-tauri/Cargo.toml', version: cargoVersion },
  ]
  return { entries, check: validateVersionEquality(entries) }
}

/**
 * @param {string} filePath
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJsonObject(filePath) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    throw new Error(`Cannot read ${filePath}`, { cause: error })
  }

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}`, { cause: error })
  }
  const record = asRecord(parsed)
  if (!record) {
    throw new Error(`Expected a JSON object in ${filePath}`)
  }
  return record
}

/**
 * @param {Record<string, unknown>} data
 * @param {string} source
 * @returns {string}
 */
function requireStringVersion(data, source) {
  const version = data.version
  if (typeof version !== 'string') {
    throw new Error(`${source} does not contain a string "version" field`)
  }
  return version
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function asRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  return /** @type {Record<string, unknown>} */ (value)
}
