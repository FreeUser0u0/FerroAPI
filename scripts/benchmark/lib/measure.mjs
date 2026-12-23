// @ts-check
// Measurement, sanitization, argument parsing and evidence-building helpers
// shared by the FerroAPI benchmark runner. Built-in modules only.

import { randomBytes } from 'node:crypto'
import { mkdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { findCheck, scoreMetricValue } from './rubric.mjs'

export { median } from '../../realworld/lib/fs-util.mjs'

/** Prefix used for harness-owned temporary run roots. */
export const RUN_ROOT_PREFIX = 'ferroapi-realworld-'

/** Exit code used for command-line usage errors. */
export const USAGE_EXIT_CODE = 2

/** Default number of repeated generated HTTP/GraphQL passes. */
export const DEFAULT_RUNS = 1

/** Maximum number of repeated passes accepted from the CLI. */
export const MAX_RUNS = 10

/**
 * Error that maps to a command-line usage failure (exit code 2).
 */
export class UsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'UsageError'
    this.exitCode = USAGE_EXIT_CODE
  }
}

/**
 * @returns {string}
 */
export function nowIso() {
  return new Date().toISOString()
}

/**
 * @returns {number}
 */
export function monotonicMs() {
  return performance.now()
}

/**
 * Create a per-run fake secret that never corresponds to a real credential.
 * @param {string} [tag]
 * @returns {{ label: string, value: string }}
 */
export function createFakeSecret(tag = 'benchmark') {
  return {
    label: `${tag}-fake-secret`,
    value: `ferro_fake_secret_${randomBytes(24).toString('hex')}`,
  }
}

/**
 * Resolve an absolute path for comparisons.
 * @param {string} value
 * @returns {string}
 */
function resolveForCompare(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Return true when `child` is equal to or inside `parent`.
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathInside(parent, child) {
  const from = resolveForCompare(parent)
  const to = resolveForCompare(child)
  const relative = path.relative(from, to)
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  )
}

/**
 * Reject an evidence output path that points inside the repository.
 * @param {string} outPath
 * @param {string} repoRoot
 * @returns {string} Absolute output path.
 */
export function assertExternalOutPath(outPath, repoRoot) {
  if (typeof outPath !== 'string' || outPath.trim().length === 0) {
    throw new UsageError('--out requires a non-empty file path')
  }
  const resolved = path.resolve(outPath)
  if (isPathInside(repoRoot, resolved)) {
    throw new UsageError(
      `--out must be outside the repository (${path.resolve(repoRoot)}); got ${resolved}`,
    )
  }
  if (resolved.endsWith(path.sep) || /[\\/]$/.test(outPath)) {
    throw new UsageError('--out must be a file path, not a directory')
  }
  return resolved
}

/**
 * Create the default evidence path under the OS temp directory.
 * @param {string} runId
 * @returns {string}
 */
export function defaultEvidencePath(runId) {
  const safeId = String(runId).replace(/[^A-Za-z0-9._-]+/g, '-')
  return path.join(os.tmpdir(), `ferroapi-benchmark-evidence-${safeId}`, 'ferroapi.json')
}

/**
 * @param {string[]} argv
 * @param {number} index
 * @param {string} flag
 * @returns {string}
 */
function requireOptionValue(argv, index, flag) {
  const value = argv[index]
  if (!value || value.startsWith('--')) {
    throw new UsageError(`${flag} requires a value`)
  }
  return value
}

/**
 * Parse a positive integer in the inclusive range.
 * @param {string} raw
 * @param {string} flag
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function parseBoundedInteger(raw, flag, min, max) {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`${flag} must be an integer between ${min} and ${max}`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new UsageError(`${flag} must be an integer between ${min} and ${max}`)
  }
  return value
}

/**
 * @typedef {object} RunnerOptions
 * @property {string | null} out Explicit --out value, or null for the default.
 * @property {string | null} ferro Explicit --ferro binary path.
 * @property {string | null} corpus Explicit --corpus directory.
 * @property {number} runs Repeated generated HTTP/GraphQL passes.
 * @property {boolean} keepTemp Keep the harness-owned run root.
 * @property {boolean} skipInstallSmoke Skip installer lifecycle smoke checks.
 * @property {boolean} help Show help and exit.
 */

/**
 * Parse runner flags. Unknown flags and malformed values throw UsageError.
 * @param {string[]} argv
 * @returns {RunnerOptions}
 */
export function parseRunnerArgs(argv) {
  /** @type {RunnerOptions} */
  const options = {
    out: null,
    ferro: null,
    corpus: null,
    runs: DEFAULT_RUNS,
    keepTemp: false,
    skipInstallSmoke: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--keep-temp') {
      options.keepTemp = true
    } else if (arg === '--skip-install-smoke') {
      options.skipInstallSmoke = true
    } else if (arg === '--out') {
      options.out = requireOptionValue(argv, ++index, '--out')
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length)
      if (options.out.length === 0) {
        throw new UsageError('--out requires a non-empty value')
      }
    } else if (arg === '--ferro') {
      options.ferro = requireOptionValue(argv, ++index, '--ferro')
    } else if (arg.startsWith('--ferro=')) {
      options.ferro = arg.slice('--ferro='.length)
      if (options.ferro.length === 0) {
        throw new UsageError('--ferro requires a non-empty value')
      }
    } else if (arg === '--corpus') {
      options.corpus = requireOptionValue(argv, ++index, '--corpus')
    } else if (arg.startsWith('--corpus=')) {
      options.corpus = arg.slice('--corpus='.length)
      if (options.corpus.length === 0) {
        throw new UsageError('--corpus requires a non-empty value')
      }
    } else if (arg === '--runs') {
      options.runs = parseBoundedInteger(
        requireOptionValue(argv, ++index, '--runs'),
        '--runs',
        1,
        MAX_RUNS,
      )
    } else if (arg.startsWith('--runs=')) {
      options.runs = parseBoundedInteger(arg.slice('--runs='.length), '--runs', 1, MAX_RUNS)
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Unknown option: ${arg}`)
    } else {
      throw new UsageError(`Unexpected argument: ${arg}`)
    }
  }
  return options
}

/**
 * Mask all configured fake secrets in a string.
 * @param {string} text
 * @param {Array<{ label: string, value: string }>} secrets
 * @returns {string}
 */
export function redactText(text, secrets) {
  let result = String(text)
  for (const secret of [...secrets].sort((a, b) => b.value.length - a.value.length)) {
    if (secret.value.length > 0 && result.includes(secret.value)) {
      result = result.split(secret.value).join('[FAKE_SECRET_MASKED]')
    }
  }
  return result
}

/**
 * Recursively redact every string in a JSON-like value.
 * @param {any} value
 * @param {Array<{ label: string, value: string }>} secrets
 * @returns {any}
 */
export function redactValue(value, secrets) {
  if (typeof value === 'string') {
    return redactText(value, secrets)
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets))
  }
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, any>} */
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactValue(item, secrets)
    }
    return result
  }
  return value
}

/**
 * Return true when any configured secret occurs in the supplied text/value.
 * @param {unknown} value
 * @param {Array<{ label: string, value: string }>} secrets
 * @returns {{ leaked: boolean, matchedSecretLabels: string[] }}
 */
export function findSecrets(value, secrets) {
  const text =
    typeof value === 'string'
      ? value
      : (() => {
          try {
            return JSON.stringify(value) ?? ''
          } catch {
            return String(value)
          }
        })()
  /** @type {string[]} */
  const matchedSecretLabels = []
  for (const secret of secrets) {
    if (secret.value.length > 0 && text.includes(secret.value)) {
      matchedSecretLabels.push(secret.label)
    }
  }
  return { leaked: matchedSecretLabels.length > 0, matchedSecretLabels }
}

/**
 * Produce a single-line, bounded, secret-free detail string.
 * @param {unknown} value
 * @param {Array<{ label: string, value: string }>} secrets
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeDetail(value, secrets, maxLength = 3900) {
  const raw =
    typeof value === 'string'
      ? value
      : (() => {
          try {
            return JSON.stringify(value)
          } catch {
            return String(value)
          }
        })()
  const compact = redactText(String(raw ?? ''), secrets)
    .replace(/\s+/g, ' ')
    .trim()
  if (compact.length === 0) {
    return 'No detail recorded.'
  }
  if (compact.length <= maxLength) {
    return compact
  }
  return `${compact.slice(0, Math.max(0, maxLength - 16))} [truncated]`
}

/**
 * Write a file atomically by replacing it from a sibling temporary file.
 * @param {string} filePath
 * @param {string} content
 * @returns {Promise<void>}
 */
export async function atomicWriteFile(filePath, content) {
  const directory = path.dirname(filePath)
  await mkdir(directory, { recursive: true })
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  await writeFile(tempPath, content, { encoding: 'utf8', flag: 'wx' })
  try {
    await rename(tempPath, filePath)
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EEXIST')) {
      await unlink(filePath).catch(() => {})
      await rename(tempPath, filePath)
    } else {
      await rm(tempPath, { force: true }).catch(() => {})
      throw error
    }
  }
}

/**
 * @param {string} checkId
 * @returns {{ criterionId: string, check: import('./rubric.mjs').RubricCheck }}
 */
function requireCheck(checkId) {
  const separator = checkId.indexOf('.')
  if (separator <= 0) {
    throw new Error(`Invalid benchmark check id: ${checkId}`)
  }
  const criterionId = checkId.slice(0, separator)
  const found = findCheck(criterionId, checkId)
  if (!found) {
    throw new Error(`Unknown benchmark check: ${checkId}`)
  }
  return { criterionId, check: found.check }
}

/**
 * @typedef {object} ObservationExtras
 * @property {string} [taskId]
 * @property {string} [observedAt]
 * @property {string} [evidenceRef]
 */

/**
 * Build a schema-valid binary observation.
 * @param {string} checkId
 * @param {boolean} pass
 * @param {string} detail
 * @param {ObservationExtras & { evidenceLabel?: 'verified-runtime' | 'docs-verified' }} [extras]
 * @returns {import('./evidence-schema.mjs').Observation}
 */
export function binaryObservation(checkId, pass, detail, extras = {}) {
  const { criterionId, check } = requireCheck(checkId)
  if (check.kind !== 'binary') {
    throw new Error(`${checkId} is not a binary check`)
  }
  /** @type {import('./evidence-schema.mjs').Observation} */
  const observation = {
    criterionId,
    checkId,
    status: pass ? 'pass' : 'fail',
    evidenceLabel: extras.evidenceLabel ?? 'verified-runtime',
    detail: detail.slice(0, 4000),
  }
  if (extras.taskId !== undefined) observation.taskId = extras.taskId.slice(0, 200)
  if (extras.observedAt !== undefined) observation.observedAt = extras.observedAt
  if (extras.evidenceRef !== undefined) observation.evidenceRef = extras.evidenceRef.slice(0, 2000)
  return observation
}

/**
 * Build a schema-valid unverified observation.
 * @param {string} checkId
 * @param {string} detail
 * @param {ObservationExtras} [extras]
 * @returns {import('./evidence-schema.mjs').Observation}
 */
export function unverifiedObservation(checkId, detail, extras = {}) {
  const { criterionId } = requireCheck(checkId)
  /** @type {import('./evidence-schema.mjs').Observation} */
  const observation = {
    criterionId,
    checkId,
    status: 'unverified',
    evidenceLabel: 'unverified',
    detail: detail.slice(0, 4000),
  }
  if (extras.taskId !== undefined) observation.taskId = extras.taskId.slice(0, 200)
  if (extras.observedAt !== undefined) observation.observedAt = extras.observedAt
  if (extras.evidenceRef !== undefined) observation.evidenceRef = extras.evidenceRef.slice(0, 2000)
  return observation
}

/**
 * Normalize a metric value to four decimal places without losing non-negativity.
 * @param {number} value
 * @returns {number}
 */
export function normalizeMetricValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('Metric value must be a finite number >= 0')
  }
  return Number(value.toFixed(4))
}

/**
 * Build a schema-valid metric observation using the frozen threshold mapper.
 * @param {string} checkId
 * @param {number} value
 * @param {string} detail
 * @param {ObservationExtras} [extras]
 * @returns {import('./evidence-schema.mjs').Observation}
 */
export function metricObservation(checkId, value, detail, extras = {}) {
  const { criterionId, check } = requireCheck(checkId)
  if (check.kind !== 'metric' || !check.metric) {
    throw new Error(`${checkId} is not a metric check`)
  }
  const normalized = normalizeMetricValue(value)
  const score = scoreMetricValue(criterionId, checkId, normalized)
  /** @type {import('./evidence-schema.mjs').Observation} */
  const observation = {
    criterionId,
    checkId,
    status: score >= 1 ? 'pass' : 'fail',
    evidenceLabel: 'verified-runtime',
    detail: detail.slice(0, 4000),
    metric: {
      name: check.metric.name,
      value: normalized,
      unit: check.metric.unit,
      score,
    },
  }
  if (extras.taskId !== undefined) observation.taskId = extras.taskId.slice(0, 200)
  if (extras.observedAt !== undefined) observation.observedAt = extras.observedAt
  if (extras.evidenceRef !== undefined) observation.evidenceRef = extras.evidenceRef.slice(0, 2000)
  return observation
}

/**
 * Build a schema-valid fidelity observation.
 * @param {string} checkId
 * @param {number} passed
 * @param {string} detail
 * @param {ObservationExtras} [extras]
 * @returns {import('./evidence-schema.mjs').Observation}
 */
export function fidelityObservation(checkId, passed, detail, extras = {}) {
  const { criterionId, check } = requireCheck(checkId)
  if (check.kind !== 'fidelity') {
    throw new Error(`${checkId} is not a fidelity check`)
  }
  const total = check.subcheckCount ?? 15
  const safePassed = Number.isInteger(passed) ? Math.max(0, Math.min(total, passed)) : 0
  /** @type {import('./evidence-schema.mjs').Observation} */
  const observation = {
    criterionId,
    checkId,
    status: safePassed === total ? 'pass' : 'fail',
    evidenceLabel: 'verified-runtime',
    detail: detail.slice(0, 4000),
    subchecks: { passed: safePassed, total },
  }
  if (extras.taskId !== undefined) observation.taskId = extras.taskId.slice(0, 200)
  if (extras.observedAt !== undefined) observation.observedAt = extras.observedAt
  if (extras.evidenceRef !== undefined) observation.evidenceRef = extras.evidenceRef.slice(0, 2000)
  return observation
}

/**
 * Convert a reporter check record into a simple pass map.
 * @param {Array<{ id: string, pass: boolean, detail?: any }>} checks
 * @returns {Map<string, { pass: boolean, detail?: any }>}
 */
export function checkMap(checks) {
  /** @type {Map<string, { pass: boolean, detail?: any }>} */
  const map = new Map()
  for (const entry of checks) {
    map.set(entry.id, entry)
  }
  return map
}

/**
 * File or directory size in bytes; missing paths return 0.
 * @param {string} target
 * @returns {Promise<number>}
 */
export async function fileSizeBytes(target) {
  try {
    const info = await stat(target)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/**
 * Format a byte count as a short human-readable string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}
