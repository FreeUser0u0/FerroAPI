// @ts-check
// Shared context helpers for the FerroAPI benchmark collection modules.

import { runCommand } from '../../realworld/lib/exec.mjs'
import { readJsonFile, sha256Text } from '../../realworld/lib/fs-util.mjs'
import {
  binaryObservation,
  fidelityObservation,
  findSecrets,
  metricObservation,
  redactText,
  sanitizeDetail,
  unverifiedObservation,
} from './measure.mjs'

/**
 * @typedef {object} FerroContext
 * @property {string} repoRoot
 * @property {string} ferroBin
 * @property {string} corpusRoot
 * @property {string} generatedRoot
 * @property {string} runRoot
 * @property {any} manifest
 * @property {number} runs
 * @property {boolean} skipInstallSmoke
 * @property {Array<{ label: string, value: string }>} secrets
 * @property {string} expectedSecretDigest
 * @property {Map<string, import('./evidence-schema.mjs').Observation>} observations
 * @property {Array<{ source: string, labels: string[] }>} leaks
 * @property {Array<any>} artifacts
 */

/**
 * Run the FerroAPI binary with captured output and audit it for fake secrets.
 * @param {FerroContext} ctx
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 */
export async function runFerro(ctx, args, options = {}) {
  const result = await runCommand(ctx.ferroBin, args, {
    cwd: options.cwd ?? ctx.runRoot,
    env: { ...process.env, NO_COLOR: '1', ...(options.env ?? {}) },
    timeoutMs: options.timeoutMs ?? 120_000,
    maxBufferBytes: 32 * 1024 * 1024,
  })
  auditText(ctx, result.stdout, `ferro ${args[0] ?? ''} stdout`)
  auditText(ctx, result.stderr, `ferro ${args[0] ?? ''} stderr`)
  return result
}

/**
 * Record whether any fake secret appears in supplied text.
 * @param {FerroContext} ctx
 * @param {unknown} value
 * @param {string} source
 * @returns {boolean} True when a secret leaked.
 */
export function auditText(ctx, value, source) {
  const found = findSecrets(value, ctx.secrets)
  if (found.leaked) {
    ctx.leaks.push({ source, labels: found.matchedSecretLabels })
  }
  return found.leaked
}

/**
 * Parse stdout as JSON after trimming whitespace.
 * @param {string} text
 * @returns {{ ok: true, value: any } | { ok: false, error: string }}
 */
export function parseJsonText(text) {
  try {
    return { ok: true, value: JSON.parse(String(text).trim()) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Read a JSON file and return null instead of throwing.
 * @param {string} filePath
 * @returns {Promise<any | null>}
 */
export async function readJsonSafe(filePath) {
  try {
    return await readJsonFile(filePath)
  } catch {
    return null
  }
}

/**
 * @param {FerroContext} ctx
 * @param {string} checkId
 * @param {boolean} pass
 * @param {unknown} detail
 * @param {{ evidenceLabel?: 'verified-runtime' | 'docs-verified', evidenceRef?: string }} [extras]
 */
export function recordBinary(ctx, checkId, pass, detail, extras = {}) {
  const safeDetail = sanitizeDetail(detail, ctx.secrets)
  ctx.observations.set(
    checkId,
    binaryObservation(checkId, pass, safeDetail, {
      evidenceLabel: extras.evidenceLabel ?? 'verified-runtime',
      ...(extras.evidenceRef ? { evidenceRef: extras.evidenceRef } : {}),
    }),
  )
}

/**
 * @param {FerroContext} ctx
 * @param {string} checkId
 * @param {unknown} detail
 */
export function recordUnverified(ctx, checkId, detail) {
  ctx.observations.set(checkId, unverifiedObservation(checkId, sanitizeDetail(detail, ctx.secrets)))
}

/**
 * @param {FerroContext} ctx
 * @param {string} checkId
 * @param {number} value
 * @param {unknown} detail
 */
export function recordMetric(ctx, checkId, value, detail) {
  ctx.observations.set(
    checkId,
    metricObservation(checkId, value, sanitizeDetail(detail, ctx.secrets)),
  )
}

/**
 * @param {FerroContext} ctx
 * @param {string} checkId
 * @param {number} passed
 * @param {unknown} detail
 */
export function recordFidelity(ctx, checkId, passed, detail) {
  ctx.observations.set(
    checkId,
    fidelityObservation(checkId, passed, sanitizeDetail(detail, ctx.secrets)),
  )
}

/**
 * Redact fake secrets from arbitrary detail text.
 * @param {FerroContext} ctx
 * @param {unknown} value
 * @returns {string}
 */
export function cleanText(ctx, value) {
  return redactText(sanitizeDetail(value, ctx.secrets), ctx.secrets)
}

/**
 * Hash a fake secret for loopback auth verification.
 * @param {string} value
 * @returns {string}
 */
export function digestSecret(value) {
  return sha256Text(value)
}
