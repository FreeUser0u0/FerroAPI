// @ts-check
// Safe CLI invocation, RunReport/ErrorReport schema validation and secret
// auditing for the stress harness.

import { runCommand } from '../../lib/exec.mjs'

const RUN_REPORT_KEYS = ['schemaVersion', 'ok', 'workspace', 'environment', 'summary', 'results']
const RESULT_KEYS = ['path', 'name', 'ok', 'request', 'response', 'error']
const RESPONSE_KEYS = [
  'status',
  'statusText',
  'httpVersion',
  'headers',
  'finalUrl',
  'redirected',
  'timing',
  'size',
  'contentType',
  'body',
  'redacted',
]
const BODY_KEYS = ['kind', 'encoding', 'preview', 'previewTruncated', 'totalBytes']
const ERROR_KEYS = ['code', 'message', 'detail', 'path']
const ERROR_REPORT_KEYS = ['schemaVersion', 'ok', 'error']
const SUMMARY_KEYS = ['total', 'succeeded', 'failed']
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const BODY_KINDS = ['text', 'binary', 'empty']
const BODY_ENCODINGS = ['utf8', 'base64']

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * @param {Record<string, any>} object
 * @param {string[]} allowed
 * @param {string[]} required
 * @param {string} label
 * @param {string[]} errors
 */
function checkKeys(object, allowed, required, label, errors) {
  for (const key of required) {
    if (!(key in object)) {
      errors.push(`${label} is missing required key '${key}'`)
    }
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      errors.push(`${label} has unexpected key '${key}'`)
    }
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {string[]} errors
 * @returns {value is Record<string, any>}
 */
function requireObject(value, label, errors) {
  if (!isObject(value)) {
    errors.push(`${label} must be a JSON object`)
    return false
  }
  return true
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {string[]} errors
 */
function validateReportError(value, label, errors) {
  if (!requireObject(value, label, errors)) {
    return
  }
  checkKeys(value, ERROR_KEYS, ['code', 'message'], label, errors)
  if (!isNonEmptyString(value.code)) {
    errors.push(`${label}.code must be a non-empty string`)
  }
  if (!isNonEmptyString(value.message)) {
    errors.push(`${label}.message must be a non-empty string`)
  }
  if ('detail' in value && typeof value.detail !== 'string') {
    errors.push(`${label}.detail must be a string when present`)
  }
  if ('path' in value && typeof value.path !== 'string') {
    errors.push(`${label}.path must be a string when present`)
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @param {string[]} errors
 */
function validateResponse(value, label, errors) {
  if (!requireObject(value, label, errors)) {
    return
  }
  checkKeys(value, RESPONSE_KEYS, RESPONSE_KEYS, label, errors)
  if (!isNonNegativeInteger(value.status) || value.status < 100 || value.status > 599) {
    errors.push(`${label}.status must be an integer HTTP status between 100 and 599`)
  }
  if (typeof value.statusText !== 'string') {
    errors.push(`${label}.statusText must be a string`)
  }
  if (typeof value.httpVersion !== 'string') {
    errors.push(`${label}.httpVersion must be a string`)
  }
  if (!Array.isArray(value.headers)) {
    errors.push(`${label}.headers must be an array`)
  } else {
    value.headers.forEach((header, index) => {
      const headerLabel = `${label}.headers[${index}]`
      if (!requireObject(header, headerLabel, errors)) {
        return
      }
      checkKeys(header, ['name', 'value'], ['name', 'value'], headerLabel, errors)
      if (typeof header.name !== 'string' || typeof header.value !== 'string') {
        errors.push(`${headerLabel} must contain string name and value fields`)
      }
    })
  }
  if (typeof value.finalUrl !== 'string') {
    errors.push(`${label}.finalUrl must be a string`)
  }
  if (typeof value.redirected !== 'boolean') {
    errors.push(`${label}.redirected must be a boolean`)
  }
  if (!requireObject(value.timing, `${label}.timing`, errors)) {
    // Error already recorded.
  } else {
    checkKeys(value.timing, ['ttfbMs', 'totalMs'], ['ttfbMs', 'totalMs'], `${label}.timing`, errors)
    if (!isNonNegativeInteger(value.timing.ttfbMs)) {
      errors.push(`${label}.timing.ttfbMs must be a non-negative integer`)
    }
    if (!isNonNegativeInteger(value.timing.totalMs)) {
      errors.push(`${label}.timing.totalMs must be a non-negative integer`)
    }
  }
  if (!requireObject(value.size, `${label}.size`, errors)) {
    // Error already recorded.
  } else {
    checkKeys(
      value.size,
      ['bodyBytes', 'headersBytes'],
      ['bodyBytes', 'headersBytes'],
      `${label}.size`,
      errors,
    )
    if (!isNonNegativeInteger(value.size.bodyBytes)) {
      errors.push(`${label}.size.bodyBytes must be a non-negative integer`)
    }
    if (!isNonNegativeInteger(value.size.headersBytes)) {
      errors.push(`${label}.size.headersBytes must be a non-negative integer`)
    }
  }
  if (
    !('contentType' in value) ||
    (value.contentType !== null && typeof value.contentType !== 'string')
  ) {
    errors.push(`${label}.contentType must be a string or null`)
  }
  if (!requireObject(value.body, `${label}.body`, errors)) {
    // Error already recorded.
  } else {
    checkKeys(value.body, BODY_KEYS, BODY_KEYS, `${label}.body`, errors)
    if (!BODY_KINDS.includes(value.body.kind)) {
      errors.push(`${label}.body.kind must be one of ${BODY_KINDS.join(', ')}`)
    }
    if (!BODY_ENCODINGS.includes(value.body.encoding)) {
      errors.push(`${label}.body.encoding must be one of ${BODY_ENCODINGS.join(', ')}`)
    }
    if (typeof value.body.preview !== 'string') {
      errors.push(`${label}.body.preview must be a string`)
    }
    if (typeof value.body.previewTruncated !== 'boolean') {
      errors.push(`${label}.body.previewTruncated must be a boolean`)
    }
    if (!isNonNegativeInteger(value.body.totalBytes)) {
      errors.push(`${label}.body.totalBytes must be a non-negative integer`)
    }
  }
  if (typeof value.redacted !== 'boolean') {
    errors.push(`${label}.redacted must be a boolean`)
  }
}

/**
 * Validate one RequestResult object.
 * @param {unknown} value
 * @param {string} label
 * @param {string[]} errors
 */
function validateResult(value, label, errors) {
  if (!requireObject(value, label, errors)) {
    return
  }
  checkKeys(value, RESULT_KEYS, ['path', 'ok'], label, errors)
  if (!isNonEmptyString(value.path)) {
    errors.push(`${label}.path must be a non-empty string`)
  } else {
    if (value.path.includes('\\')) {
      errors.push(`${label}.path must use forward slashes`)
    }
    if (value.path.startsWith('/') || /^[A-Za-z]:/.test(value.path)) {
      errors.push(`${label}.path must be workspace-relative`)
    }
  }
  if ('name' in value && !isNonEmptyString(value.name)) {
    errors.push(`${label}.name must be a non-empty string when present`)
  }
  if (typeof value.ok !== 'boolean') {
    errors.push(`${label}.ok must be a boolean`)
  }
  if ('request' in value) {
    const request = value.request
    const requestLabel = `${label}.request`
    if (!requireObject(request, requestLabel, errors)) {
      // Error already recorded.
    } else {
      checkKeys(request, ['method', 'url'], ['method', 'url'], requestLabel, errors)
      if (!METHODS.includes(request.method)) {
        errors.push(`${requestLabel}.method must be a valid HTTP method`)
      }
      if (typeof request.url !== 'string') {
        errors.push(`${requestLabel}.url must be a string`)
      }
    }
  }
  if ('response' in value) {
    validateResponse(value.response, `${label}.response`, errors)
  }
  if ('error' in value) {
    validateReportError(value.error, `${label}.error`, errors)
  }
  const hasResponse = 'response' in value
  const hasError = 'error' in value
  if (hasResponse && hasError) {
    errors.push(`${label} must not contain both response and error`)
  }
  if (value.ok === true) {
    if (!hasResponse) {
      errors.push(`${label} marked ok must contain a response`)
    }
    if (hasError) {
      errors.push(`${label} marked ok must not contain an error`)
    }
    if (hasResponse && isObject(value.response) && isNonNegativeInteger(value.response.status)) {
      if (value.response.status >= 400) {
        errors.push(`${label} marked ok must have a status below 400`)
      }
    }
  } else if (value.ok === false) {
    if (!hasResponse && !hasError) {
      errors.push(`${label} marked failed must contain either a response or an error`)
    }
    if (hasResponse && !hasError && isObject(value.response)) {
      if (!isNonNegativeInteger(value.response.status) || value.response.status < 400) {
        errors.push(`${label} marked failed with only a response must have status >= 400`)
      }
    }
  }
}

/**
 * Validate the CLI `--json` RunReport schema and internal consistency.
 * @param {unknown} value
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateRunReportSchema(value) {
  /** @type {string[]} */
  const errors = []
  if (!requireObject(value, 'report', errors)) {
    return { ok: false, errors }
  }
  checkKeys(value, RUN_REPORT_KEYS, RUN_REPORT_KEYS, 'report', errors)
  if (value.schemaVersion !== 1) {
    errors.push('report.schemaVersion must equal 1')
  }
  if (typeof value.ok !== 'boolean') {
    errors.push('report.ok must be a boolean')
  }
  if (!isNonEmptyString(value.workspace)) {
    errors.push('report.workspace must be a non-empty string')
  }
  if (
    !('environment' in value) ||
    (value.environment !== null && typeof value.environment !== 'string')
  ) {
    errors.push('report.environment must be a string or null')
  }
  if (!requireObject(value.summary, 'report.summary', errors)) {
    // Error already recorded.
  } else {
    checkKeys(value.summary, SUMMARY_KEYS, SUMMARY_KEYS, 'report.summary', errors)
    for (const key of SUMMARY_KEYS) {
      if (!isNonNegativeInteger(value.summary[key])) {
        errors.push(`report.summary.${key} must be a non-negative integer`)
      }
    }
    if (
      isNonNegativeInteger(value.summary.total) &&
      isNonNegativeInteger(value.summary.succeeded) &&
      isNonNegativeInteger(value.summary.failed) &&
      value.summary.total !== value.summary.succeeded + value.summary.failed
    ) {
      errors.push('report.summary.total must equal succeeded + failed')
    }
  }
  if (!Array.isArray(value.results)) {
    errors.push('report.results must be an array')
  } else {
    value.results.forEach((result, index) => {
      validateResult(result, `report.results[${index}]`, errors)
    })
    if (isObject(value.summary) && isNonNegativeInteger(value.summary.total)) {
      if (value.results.length !== value.summary.total) {
        errors.push('report.results.length must equal report.summary.total')
      }
    }
    if (isObject(value.summary)) {
      const okCount = value.results.filter(
        (result) => isObject(result) && result.ok === true,
      ).length
      const failCount = value.results.filter(
        (result) => isObject(result) && result.ok === false,
      ).length
      if (isNonNegativeInteger(value.summary.succeeded) && okCount !== value.summary.succeeded) {
        errors.push('report.summary.succeeded must equal the number of ok results')
      }
      if (isNonNegativeInteger(value.summary.failed) && failCount !== value.summary.failed) {
        errors.push('report.summary.failed must equal the number of failed results')
      }
    }
  }
  if (isObject(value.summary) && typeof value.ok === 'boolean') {
    if (value.ok !== (value.summary.failed === 0)) {
      errors.push('report.ok must equal (report.summary.failed === 0)')
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Validate the CLI `--json` ErrorReport schema.
 * @param {unknown} value
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateErrorReportSchema(value) {
  /** @type {string[]} */
  const errors = []
  if (!requireObject(value, 'errorReport', errors)) {
    return { ok: false, errors }
  }
  checkKeys(value, ERROR_REPORT_KEYS, ERROR_REPORT_KEYS, 'errorReport', errors)
  if (value.schemaVersion !== 1) {
    errors.push('errorReport.schemaVersion must equal 1')
  }
  if (value.ok !== false) {
    errors.push('errorReport.ok must be false')
  }
  validateReportError(value.error, 'errorReport.error', errors)
  return { ok: errors.length === 0, errors }
}

/**
 * Parse one JSON stdout document without including raw output in failures.
 * @param {{ stdout: string }} result
 * @returns {{ ok: boolean, value: any }}
 */
export function parseJsonStdout(result) {
  try {
    return { ok: true, value: JSON.parse(result.stdout) }
  } catch {
    return { ok: false, value: null }
  }
}

/**
 * @param {string[]} args
 * @returns {string}
 */
export function formatCliCommand(args) {
  return ['ferro', ...args].map((arg) => (/[\s"]/u.test(arg) ? JSON.stringify(arg) : arg)).join(' ')
}

/**
 * Create a CLI invocation helper that audits raw stdout/stderr, writes a
 * masked log, and records process/audit checks for every invocation.
 * @param {{
 *   ferroBin: string,
 *   cwd: string,
 *   reporter: ReturnType<typeof import('./report.mjs').createReporter>,
 *   timeoutMs?: number,
 *   maxBufferBytes?: number,
 * }} options
 */
export function createCliRunner(options) {
  const {
    ferroBin,
    cwd,
    reporter,
    timeoutMs = 120_000,
    maxBufferBytes = 64 * 1024 * 1024,
  } = options
  /** @type {Array<Record<string, any>>} */
  const runs = []
  const usedLabels = new Set()

  /**
   * @param {string} label
   * @param {string[]} args
   * @param {{ cwd?: string, timeoutMs?: number }} [invokeOptions]
   */
  const invoke = async (label, args, invokeOptions = {}) => {
    const safeLabel = label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (safeLabel.length === 0) {
      throw new Error('CLI invocation label must contain a safe character')
    }
    if (usedLabels.has(safeLabel)) {
      throw new Error(`Duplicate CLI invocation label: ${safeLabel}`)
    }
    usedLabels.add(safeLabel)
    const result = await runCommand(ferroBin, args, {
      cwd: invokeOptions.cwd ?? cwd,
      env: { ...process.env, NO_COLOR: '1' },
      timeoutMs: invokeOptions.timeoutMs ?? timeoutMs,
      maxBufferBytes,
    })
    const stdoutAudit = reporter.auditText(`stdout:${safeLabel}`, result.stdout)
    const stderrAudit = reporter.auditText(`stderr:${safeLabel}`, result.stderr)
    const logLines = [
      `$ ${formatCliCommand(args)}`,
      `exitCode: ${result.code}`,
      `durationMs: ${result.durationMs}`,
      `timedOut: ${result.timedOut}`,
      `overflow: ${result.overflow}`,
    ]
    if (result.error) {
      logLines.push(`spawnError: ${result.error.message}`)
    }
    logLines.push('--- stdout ---', result.stdout, '--- stderr ---', result.stderr, '')
    const logPath = await reporter.writeLog(`cli-${safeLabel}`, logLines.join('\n'))
    const command = reporter.mask(formatCliCommand(args))
    const record = {
      label: safeLabel,
      command,
      cwd: invokeOptions.cwd ?? cwd,
      exitCode: result.code,
      signal: result.signal,
      durationMs: result.durationMs,
      stdoutBytes: Buffer.byteLength(result.stdout, 'utf8'),
      stderrBytes: Buffer.byteLength(result.stderr, 'utf8'),
      timedOut: result.timedOut,
      overflow: result.overflow,
      stdoutLeaked: stdoutAudit.leaked,
      stderrLeaked: stderrAudit.leaked,
      logPath,
    }
    runs.push(record)
    const matchedLabels = [
      ...new Set([...stdoutAudit.matchedSecretLabels, ...stderrAudit.matchedSecretLabels]),
    ].sort()
    reporter.check({
      id: `cli-${safeLabel}-secrets`,
      name: `CLI output for ${safeLabel} contains no fake secrets`,
      pass: !stdoutAudit.leaked && !stderrAudit.leaked,
      severity: 'P0',
      area: 'redaction',
      repro: command,
      expected: 'Captured stdout and stderr contain no configured fake secret values',
      actual: {
        stdoutLeaked: stdoutAudit.leaked,
        stderrLeaked: stderrAudit.leaked,
        matchedSecretLabels: matchedLabels,
      },
      evidence: {
        logPath,
        stdoutBytes: record.stdoutBytes,
        stderrBytes: record.stderrBytes,
      },
      suspectedRootCause: 'A CLI reporting or redaction path echoed a fake secret value.',
      reproducible: true,
    })
    reporter.check({
      id: `cli-${safeLabel}-process`,
      name: `CLI process ${safeLabel} completed normally under the harness limits`,
      pass:
        result.code !== null &&
        result.signal === null &&
        !result.timedOut &&
        !result.overflow &&
        result.error === null,
      severity: 'P1',
      area: 'harness',
      repro: command,
      expected:
        'Process exits with an exit code, without spawn error, harness timeout or output overflow',
      actual: {
        exitCode: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
        overflow: result.overflow,
        spawnError: result.error ? reporter.mask(result.error.message) : null,
      },
      evidence: { logPath, durationMs: result.durationMs },
      suspectedRootCause: 'Harness timeout/buffer limits or binary resolution failed.',
      reproducible: true,
    })
    return {
      ...result,
      ...record,
      stdoutAudit,
      stderrAudit,
    }
  }

  return { runs, invoke }
}
