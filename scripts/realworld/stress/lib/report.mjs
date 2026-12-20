// @ts-check
// Structured checks/findings, secret masking/auditing, log capture and
// latency summaries shared by the stress runners.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { median } from '../../lib/fs-util.mjs'

/** Replacement text used when persisting harness logs. */
export const MASKED_SECRET = '[FAKE_SECRET_MASKED]'

/**
 * @typedef {Object} SecretEntry
 * @property {string} label Safe label that may appear in reports.
 * @property {string} value Fake secret value that must never appear in output.
 */

/**
 * @typedef {Object} AuditEntry
 * @property {string} label Where the text came from.
 * @property {boolean} leaked True when any configured secret occurred.
 * @property {string[]} matchedSecretLabels Labels only, never values.
 */

/**
 * @typedef {Object} CheckSpec
 * @property {string} id Stable check identifier.
 * @property {string} [name] Human-readable check name.
 * @property {boolean} pass Whether the check passed.
 * @property {'P0' | 'P1' | 'P2' | 'P3'} [severity] Finding severity when the check fails.
 * @property {string} [area] Product area covered by the check.
 * @property {string} [repro] Exact reproduction command or steps.
 * @property {string} expected Expected behavior.
 * @property {any} [actual] Observed behavior; only stored for failed checks.
 * @property {any} [evidence] Secret-free evidence; only stored for failed checks.
 * @property {string} [suspectedRootCause] Lead for investigation.
 * @property {boolean} [reproducible] Whether the failure should reproduce deterministically.
 */

/**
 * @typedef {Object} CheckRecord
 * @property {string} id
 * @property {string} name
 * @property {boolean} pass
 * @property {'P0' | 'P1' | 'P2' | 'P3'} severity
 * @property {string} area
 * @property {any} [detail]
 */

/**
 * @typedef {Object} Finding
 * @property {string} id
 * @property {string} title
 * @property {'P0' | 'P1' | 'P2' | 'P3'} severity
 * @property {string} area
 * @property {any} repro
 * @property {any} expected
 * @property {any} actual
 * @property {any} evidence
 * @property {any} suspectedRootCause
 * @property {boolean} reproducible
 */

/**
 * Validate the fake secret list and sort it longest-first for masking.
 * @param {SecretEntry[]} entries
 * @returns {SecretEntry[]}
 */
export function normalizeSecrets(entries) {
  /** @type {SecretEntry[]} */
  const seen = []
  const labels = new Set()
  for (const entry of entries) {
    if (!entry || typeof entry.label !== 'string' || entry.label.length === 0) {
      throw new Error('Every secret entry needs a non-empty label')
    }
    if (typeof entry.value !== 'string' || entry.value.length === 0) {
      throw new Error(`Secret entry ${entry.label} needs a non-empty fake value`)
    }
    if (labels.has(entry.label)) {
      throw new Error(`Duplicate secret label: ${entry.label}`)
    }
    labels.add(entry.label)
    seen.push({ label: entry.label, value: entry.value })
  }
  return seen.sort((left, right) => right.value.length - left.value.length)
}

/**
 * Replace every configured fake secret with the harness mask.
 * @param {string} text
 * @param {SecretEntry[]} secrets
 * @returns {string}
 */
export function maskSecrets(text, secrets) {
  let masked = String(text)
  for (const secret of normalizeSecrets(secrets)) {
    if (masked.includes(secret.value)) {
      masked = masked.split(secret.value).join(MASKED_SECRET)
    }
  }
  return masked
}

/**
 * Check text for secret values without returning the values.
 * @param {string} text
 * @param {SecretEntry[]} secrets
 * @returns {{ leaked: boolean, matchedSecretLabels: string[] }}
 */
export function scanSecrets(text, secrets) {
  const value = String(text)
  /** @type {string[]} */
  const matchedSecretLabels = []
  for (const secret of secrets) {
    if (value.includes(secret.value)) {
      matchedSecretLabels.push(secret.label)
    }
  }
  return { leaked: matchedSecretLabels.length > 0, matchedSecretLabels }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeLogName(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * @param {{ kind: string, runRoot: string, logsDir: string, secrets: SecretEntry[] }} options
 */
export function createReporter(options) {
  const secrets = normalizeSecrets(options.secrets)
  /** @type {CheckRecord[]} */
  const checks = []
  /** @type {Finding[]} */
  const findings = []
  /** @type {AuditEntry[]} */
  const audits = []
  /** @type {Array<{ name: string, path: string, bytes: number }>} */
  const logs = []

  /**
   * @param {unknown} value
   * @returns {any}
   */
  const sanitizeValue = (value) => {
    if (typeof value === 'string') {
      return maskSecrets(value, secrets)
    }
    if (
      value === undefined ||
      value === null ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      return value
    }
    const text = maskSecrets(JSON.stringify(value), secrets)
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }

  /**
   * Audit arbitrary captured text and remember only leak metadata.
   * @param {string} label
   * @param {string} text
   * @returns {{ leaked: boolean, matchedSecretLabels: string[] }}
   */
  const auditText = (label, text) => {
    const scan = scanSecrets(text, secrets)
    audits.push({ label, ...scan })
    return scan
  }

  /**
   * Audit a JSON-serialisable value without printing it.
   * @param {string} label
   * @param {unknown} value
   * @returns {{ leaked: boolean, matchedSecretLabels: string[] }}
   */
  const auditValue = (label, value) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return auditText(label, text ?? '')
  }

  /**
   * Persist a masked log, then read it back and audit the written bytes.
   * @param {string} name
   * @param {string} text
   * @returns {Promise<string>} Absolute log file path.
   */
  const writeLog = async (name, text) => {
    const base = safeLogName(name)
    if (base.length === 0) {
      throw new Error('Log name must contain a safe character')
    }
    const fileName = `${base}.log`
    const logPath = path.join(options.logsDir, fileName)
    const masked = maskSecrets(String(text), secrets)
    await writeFile(logPath, masked, 'utf8')
    const written = await readFile(logPath, 'utf8')
    auditText(`log:${fileName}`, written)
    logs.push({ name: fileName, path: logPath, bytes: Buffer.byteLength(written, 'utf8') })
    return logPath
  }

  /**
   * Record a check and turn any failure into one structured finding.
   * @param {CheckSpec} spec
   * @returns {boolean}
   */
  const check = (spec) => {
    if (!spec || typeof spec.id !== 'string' || spec.id.length === 0) {
      throw new Error('Every check needs a non-empty id')
    }
    if (checks.some((entry) => entry.id === spec.id)) {
      throw new Error(`Duplicate check id: ${spec.id}`)
    }
    const severity = spec.severity ?? 'P2'
    if (!/^P[0-3]$/.test(severity)) {
      throw new Error(`Invalid severity for ${spec.id}: ${severity}`)
    }
    if (typeof spec.expected !== 'string' || spec.expected.length === 0) {
      throw new Error(`Check ${spec.id} must describe the expected behavior`)
    }
    const pass = Boolean(spec.pass)
    const name = spec.name ?? spec.id
    const area = spec.area ?? 'general'
    /** @type {CheckRecord} */
    const record = { id: spec.id, name, pass, severity, area }
    if (!pass) {
      record.detail = sanitizeValue(spec.actual ?? spec.evidence ?? 'Check failed')
      findings.push({
        id: spec.id,
        title: name,
        severity,
        area,
        repro: sanitizeValue(spec.repro ?? 'Re-run the harness with the preserved run root.'),
        expected: sanitizeValue(spec.expected),
        actual: sanitizeValue(spec.actual ?? spec.evidence ?? 'Check failed.'),
        evidence: sanitizeValue(spec.evidence ?? {}),
        suspectedRootCause: sanitizeValue(
          spec.suspectedRootCause ??
            'Not determined by the harness; inspect the evidence and repro.',
        ),
        reproducible: spec.reproducible ?? true,
      })
    }
    checks.push(record)
    return pass
  }

  return {
    kind: options.kind,
    runRoot: options.runRoot,
    logsDir: options.logsDir,
    secrets,
    checks,
    findings,
    audits,
    logs,
    check,
    auditText,
    auditValue,
    writeLog,
    mask: (/** @type {string} */ text) => maskSecrets(text, secrets),
    sanitize: sanitizeValue,
  }
}

/**
 * @param {Array<number | null | undefined>} samples
 */
export function summarizeLatency(samples) {
  const finite = samples.filter((value) => typeof value === 'number' && Number.isFinite(value))
  const values = /** @type {number[]} */ (finite)
  return {
    samplesMs: samples,
    sampleCount: samples.length,
    finiteCount: values.length,
    medianMs: median(values),
    minMs: values.length > 0 ? Math.min(...values) : null,
    maxMs: values.length > 0 ? Math.max(...values) : null,
  }
}

/**
 * @param {CheckRecord[]} checks
 * @param {Finding[]} findings
 */
export function summarizeChecks(checks, findings) {
  /** @type {Record<string, number>} */
  const findingsBySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 }
  for (const finding of findings) {
    findingsBySeverity[finding.severity] += 1
  }
  return {
    checks: checks.length,
    passed: checks.filter((entry) => entry.pass).length,
    failed: checks.filter((entry) => !entry.pass).length,
    findings: findings.length,
    findingsBySeverity,
  }
}

/**
 * @param {AuditEntry[]} audits
 */
export function summarizeAudits(audits) {
  const leaked = audits.filter((entry) => entry.leaked)
  return {
    totalAudits: audits.length,
    rawAudits: audits.filter((entry) => !entry.label.startsWith('log:')).length,
    logAudits: audits.filter((entry) => entry.label.startsWith('log:')).length,
    leakedAudits: leaked.length,
    leakedLabels: leaked.map((entry) => entry.label),
    matchedSecretLabels: [...new Set(leaked.flatMap((entry) => entry.matchedSecretLabels))].sort(),
    leaked: leaked.length > 0,
    audits,
  }
}
