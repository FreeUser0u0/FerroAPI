// @ts-check
// Strict, JSON-serializable evidence contract for the FerroAPI Step 3 benchmark.

import { EVIDENCE_LABELS, OBSERVATION_STATUSES, RUBRIC, findCheck } from './rubric.mjs'

export { EVIDENCE_LABELS, OBSERVATION_STATUSES }

export const EVIDENCE_SCHEMA_VERSION = 1

/** @type {ReadonlyArray<'ferroapi' | 'yaak'>} */
export const TOOL_IDS = Object.freeze(['ferroapi', 'yaak'])

/** @typedef {'ferroapi' | 'yaak'} ToolId */
/** @typedef {'verified-runtime' | 'manual-observed' | 'docs-verified' | 'unverified' | 'na'} EvidenceLabel */
/** @typedef {'pass' | 'fail' | 'unverified' | 'na'} ObservationStatus */

/**
 * @typedef {object} InstallerEvidence
 * @property {string} [sourceUrl]
 * @property {string} [sha256]
 * @property {number} [sizeBytes]
 */

/**
 * @typedef {object} ToolIdentity
 * @property {ToolId} id
 * @property {string} name
 * @property {string} version
 * @property {string} [commit]
 * @property {string} [binarySha256]
 * @property {InstallerEvidence} [installer]
 * @property {string} [notes]
 */

/**
 * @typedef {object} RunIdentity
 * @property {string} id
 * @property {string} startedAt
 * @property {string} [finishedAt]
 * @property {Record<string, unknown>} [host]
 * @property {string} [repoCommit]
 * @property {string} [corpusManifestSha256]
 * @property {Record<string, unknown>} [environment]
 */

/**
 * @typedef {object} MetricObservation
 * @property {string} name
 * @property {number} value
 * @property {string} unit
 * @property {number} score
 */

/**
 * @typedef {object} Subchecks
 * @property {number} passed
 * @property {number} total
 */

/**
 * @typedef {object} Observation
 * @property {string} criterionId
 * @property {string} checkId
 * @property {ObservationStatus} status
 * @property {EvidenceLabel} evidenceLabel
 * @property {string} detail
 * @property {string} [taskId]
 * @property {MetricObservation} [metric]
 * @property {string} [observedAt]
 * @property {string} [evidenceRef]
 * @property {Subchecks} [subchecks]
 */

/**
 * @typedef {object} CriticalFailure
 * @property {string} criterionId
 * @property {string} [checkId]
 * @property {string} description
 * @property {EvidenceLabel} evidenceLabel
 */

/**
 * @typedef {object} ToolEvidence
 * @property {1} schemaVersion
 * @property {ToolIdentity} tool
 * @property {RunIdentity} run
 * @property {Observation[]} observations
 * @property {CriticalFailure[]} criticalFailures
 */

/**
 * @typedef {Observation & { toolId: ToolId }} ManualObservation
 */

/**
 * @typedef {CriticalFailure & { toolId: ToolId }} ManualCriticalFailure
 */

/**
 * @typedef {object} ManualEvidence
 * @property {1} schemaVersion
 * @property {RunIdentity} run
 * @property {ManualObservation[]} observations
 * @property {ManualCriticalFailure[]} criticalFailures
 */

/**
 * @typedef {object} ValidationResult
 * @property {boolean} ok
 * @property {string[]} errors
 */

const TOP_LEVEL_KEYS = ['schemaVersion', 'tool', 'run', 'observations', 'criticalFailures']
const MANUAL_TOP_LEVEL_KEYS = ['schemaVersion', 'run', 'observations', 'criticalFailures']
const TOOL_KEYS = ['id', 'name', 'version', 'commit', 'binarySha256', 'installer', 'notes']
const INSTALLER_KEYS = ['sourceUrl', 'sha256', 'sizeBytes']
const RUN_KEYS = [
  'id',
  'startedAt',
  'finishedAt',
  'host',
  'repoCommit',
  'corpusManifestSha256',
  'environment',
]
const OBSERVATION_KEYS = [
  'criterionId',
  'checkId',
  'status',
  'evidenceLabel',
  'detail',
  'taskId',
  'metric',
  'observedAt',
  'evidenceRef',
  'subchecks',
]
const METRIC_KEYS = ['name', 'value', 'unit', 'score']
const SUBCHECK_KEYS = ['passed', 'total']
const CRITICAL_FAILURE_KEYS = ['criterionId', 'checkId', 'description', 'evidenceLabel']

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * @param {Record<string, any>} value
 * @param {string[]} allowed
 * @param {string} path
 * @param {string[]} errors
 */
function rejectUnknownKeys(value, allowed, path, errors) {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      errors.push(`${path}.${key} is not allowed`)
    }
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 * @param {{ minLength?: number, maxLength?: number }} [options]
 * @returns {boolean}
 */
function requireString(value, path, errors, options = {}) {
  const minLength = options.minLength ?? 1
  const maxLength = options.maxLength ?? 4000
  if (typeof value !== 'string') {
    errors.push(`${path} must be a string`)
    return false
  }
  if (value.length < minLength) {
    errors.push(`${path} must be at least ${minLength} character(s)`)
    return false
  }
  if (value.length > maxLength) {
    errors.push(`${path} must be at most ${maxLength} characters`)
    return false
  }
  return true
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 * @param {{ minLength?: number, maxLength?: number }} [options]
 */
function optionalString(value, path, errors, options = {}) {
  if (value !== undefined) {
    requireString(value, path, errors, options)
  }
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isIsoTimestamp(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false
  }
  return !Number.isNaN(Date.parse(value))
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function requireTimestamp(value, path, errors) {
  if (typeof value !== 'string' || !isIsoTimestamp(value)) {
    errors.push(`${path} must be an ISO-8601 timestamp with a timezone`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function optionalTimestamp(value, path, errors) {
  if (value !== undefined) {
    requireTimestamp(value, path, errors)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 * @param {number} length
 */
function requireHex(value, path, errors, length) {
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${length}}$`).test(value)) {
    errors.push(`${path} must be ${length} lowercase hexadecimal characters`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function requireCommit(value, path, errors) {
  if (typeof value !== 'string' || !/^[0-9a-f]{7,40}$/.test(value)) {
    errors.push(`${path} must be a 7-40 character lowercase hexadecimal commit`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function requireHttpUrl(value, path, errors) {
  if (typeof value !== 'string') {
    errors.push(`${path} must be an HTTP(S) URL string`)
    return
  }
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      errors.push(`${path} must use http or https`)
    }
  } catch {
    errors.push(`${path} must be a valid HTTP(S) URL`)
  }
}

/**
 * Reject values that JSON.stringify would silently drop or corrupt.
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 * @param {Set<object>} [stack]
 */
function checkJsonValue(value, path, errors, stack = new Set()) {
  if (value === null) {
    return
  }
  const type = typeof value
  if (type === 'string' || type === 'boolean') {
    return
  }
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      errors.push(`${path} must be a finite JSON number`)
    }
    return
  }
  if (type !== 'object') {
    errors.push(`${path} must be JSON-serializable (found ${type})`)
    return
  }
  const objectValue = /** @type {object} */ (value)
  if (stack.has(objectValue)) {
    errors.push(`${path} contains a cycle`)
    return
  }
  if (Object.getOwnPropertySymbols(objectValue).length > 0) {
    errors.push(`${path} must not contain symbol keys`)
  }
  stack.add(objectValue)
  if (Array.isArray(value)) {
    if (value.length !== Object.keys(value).length) {
      errors.push(`${path} must not be a sparse array`)
    }
    value.forEach((item, index) => checkJsonValue(item, `${path}[${index}]`, errors, stack))
  } else {
    if (!isPlainObject(value)) {
      errors.push(`${path} must be a plain JSON object`)
    } else {
      for (const [key, item] of Object.entries(value)) {
        checkJsonValue(item, `${path}.${key}`, errors, stack)
      }
    }
  }
  stack.delete(objectValue)
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function validateInstaller(value, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  rejectUnknownKeys(value, INSTALLER_KEYS, path, errors)
  if (value.sourceUrl !== undefined) {
    requireHttpUrl(value.sourceUrl, `${path}.sourceUrl`, errors)
  }
  if (value.sha256 !== undefined) {
    requireHex(value.sha256, `${path}.sha256`, errors, 64)
  }
  if (value.sizeBytes !== undefined) {
    if (!Number.isInteger(value.sizeBytes) || value.sizeBytes < 0) {
      errors.push(`${path}.sizeBytes must be a non-negative integer`)
    }
  }
  if (
    value.sourceUrl === undefined &&
    value.sha256 === undefined &&
    value.sizeBytes === undefined
  ) {
    errors.push(`${path} must include at least one of sourceUrl, sha256 or sizeBytes`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function validateTool(value, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  rejectUnknownKeys(value, TOOL_KEYS, path, errors)
  if (!TOOL_IDS.includes(value.id)) {
    errors.push(`${path}.id must be one of ${TOOL_IDS.join(', ')}`)
  }
  requireString(value.name, `${path}.name`, errors, { maxLength: 200 })
  requireString(value.version, `${path}.version`, errors, { maxLength: 200 })
  if (value.commit !== undefined) {
    requireCommit(value.commit, `${path}.commit`, errors)
  }
  if (value.binarySha256 !== undefined) {
    requireHex(value.binarySha256, `${path}.binarySha256`, errors, 64)
  }
  if (value.installer !== undefined) {
    validateInstaller(value.installer, `${path}.installer`, errors)
  }
  optionalString(value.notes, `${path}.notes`, errors, { maxLength: 2000 })
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function validateRun(value, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  rejectUnknownKeys(value, RUN_KEYS, path, errors)
  requireString(value.id, `${path}.id`, errors, { maxLength: 200 })
  requireTimestamp(value.startedAt, `${path}.startedAt`, errors)
  optionalTimestamp(value.finishedAt, `${path}.finishedAt`, errors)
  if (
    typeof value.startedAt === 'string' &&
    typeof value.finishedAt === 'string' &&
    isIsoTimestamp(value.startedAt) &&
    isIsoTimestamp(value.finishedAt) &&
    Date.parse(value.finishedAt) < Date.parse(value.startedAt)
  ) {
    errors.push(`${path}.finishedAt must not be before startedAt`)
  }
  if (value.host !== undefined && !isPlainObject(value.host)) {
    errors.push(`${path}.host must be a plain object`)
  }
  if (value.repoCommit !== undefined) {
    requireCommit(value.repoCommit, `${path}.repoCommit`, errors)
  }
  if (value.corpusManifestSha256 !== undefined) {
    requireHex(value.corpusManifestSha256, `${path}.corpusManifestSha256`, errors, 64)
  }
  if (value.environment !== undefined && !isPlainObject(value.environment)) {
    errors.push(`${path}.environment must be a plain object`)
  }
}

/**
 * @param {{ thresholds: Array<{ max: number, score: number }> }} metric
 * @param {number} value
 * @returns {number}
 */
function expectedMetricScore(metric, value) {
  for (const threshold of metric.thresholds) {
    if (value <= threshold.max) {
      return threshold.score
    }
  }
  return 0
}

/**
 * @param {unknown} value
 * @param {import('./rubric.mjs').RubricCheck} check
 * @param {unknown} status
 * @param {string} path
 * @param {string[]} errors
 */
function validateMetricObservation(value, check, status, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  rejectUnknownKeys(value, METRIC_KEYS, path, errors)
  requireString(value.name, `${path}.name`, errors, { maxLength: 200 })
  requireString(value.unit, `${path}.unit`, errors, { maxLength: 50 })
  if (typeof value.value !== 'number' || !Number.isFinite(value.value) || value.value < 0) {
    errors.push(`${path}.value must be a finite number >= 0`)
  }
  if (!Number.isInteger(value.score) || value.score < 0 || value.score > 4) {
    errors.push(`${path}.score must be an integer from 0 to 4`)
  }

  if (check.metric) {
    if (value.name !== check.metric.name) {
      errors.push(`${path}.name must be ${JSON.stringify(check.metric.name)}`)
    }
    if (value.unit !== check.metric.unit) {
      errors.push(`${path}.unit must be ${JSON.stringify(check.metric.unit)}`)
    }
    if (
      typeof value.value === 'number' &&
      Number.isFinite(value.value) &&
      value.value >= 0 &&
      Number.isInteger(value.score)
    ) {
      const expected = expectedMetricScore(check.metric, value.value)
      if (value.score !== expected) {
        errors.push(
          `${path}.score must be ${expected} for value ${value.value}${check.metric.unit}`,
        )
      }
    }
  }

  if (status === 'pass' && value.score === 0) {
    errors.push(`${path}.score must be 1-4 for a passing metric observation`)
  }
  if (status === 'fail' && value.score !== 0) {
    errors.push(`${path}.score must be 0 for a failing metric observation`)
  }
}

/**
 * @param {unknown} value
 * @param {import('./rubric.mjs').RubricCheck} check
 * @param {unknown} status
 * @param {string} path
 * @param {string[]} errors
 */
function validateSubchecks(value, check, status, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  rejectUnknownKeys(value, SUBCHECK_KEYS, path, errors)
  if (!Number.isInteger(value.passed) || value.passed < 0) {
    errors.push(`${path}.passed must be a non-negative integer`)
  }
  if (!Number.isInteger(value.total) || value.total <= 0) {
    errors.push(`${path}.total must be a positive integer`)
  }
  if (Number.isInteger(value.total) && value.total !== check.subcheckCount) {
    errors.push(`${path}.total must equal ${check.subcheckCount}`)
  }
  if (
    Number.isInteger(value.passed) &&
    Number.isInteger(value.total) &&
    value.passed > value.total
  ) {
    errors.push(`${path}.passed must not exceed total`)
  }
  if (status === 'pass' && value.passed !== value.total) {
    errors.push(`${path}.passed must equal total for a passing fidelity check`)
  }
  if (status === 'fail' && value.passed >= value.total) {
    errors.push(`${path}.passed must be less than total for a failing fidelity check`)
  }
}

/**
 * @param {unknown} status
 * @param {unknown} label
 * @param {import('./rubric.mjs').RubricCriterion} criterion
 * @param {import('./rubric.mjs').RubricCheck} check
 * @param {string} path
 * @param {string[]} errors
 */
function validateObservationLabel(status, label, criterion, check, path, errors) {
  if (
    !(
      /** @type {readonly string[]} */ (OBSERVATION_STATUSES).includes(
        /** @type {string} */ (status),
      )
    ) ||
    !(/** @type {readonly string[]} */ (EVIDENCE_LABELS).includes(/** @type {string} */ (label)))
  ) {
    return
  }
  if (status === 'pass' || status === 'fail') {
    if (criterion.manualOnly) {
      if (label !== 'manual-observed') {
        errors.push(
          `${path}.evidenceLabel must be manual-observed for manual-only criterion ${criterion.id}`,
        )
      }
      return
    }
    if (label === 'docs-verified') {
      if (!(criterion.docsAllowed === true && check.docsAllowed === true)) {
        errors.push(
          `${path}.evidenceLabel docs-verified is not allowed for runtime check ${check.id}`,
        )
      }
      return
    }
    if (label !== 'verified-runtime') {
      errors.push(`${path}.evidenceLabel must be verified-runtime for runtime check ${check.id}`)
    }
    return
  }
  if (status === 'unverified' && label !== 'unverified') {
    errors.push(`${path}.evidenceLabel must be unverified when status is unverified`)
  }
  if (status === 'na' && label !== 'na') {
    errors.push(`${path}.evidenceLabel must be na when status is na`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 * @param {{ toolIdRequired?: boolean }} [options]
 */
function validateObservation(value, path, errors, options = {}) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  const allowedKeys = options.toolIdRequired
    ? [...OBSERVATION_KEYS, 'toolId']
    : [...OBSERVATION_KEYS]
  rejectUnknownKeys(value, allowedKeys, path, errors)
  if (options.toolIdRequired) {
    if (!TOOL_IDS.includes(value.toolId)) {
      errors.push(`${path}.toolId must be one of ${TOOL_IDS.join(', ')}`)
    }
  }

  requireString(value.criterionId, `${path}.criterionId`, errors, { maxLength: 50 })
  requireString(value.checkId, `${path}.checkId`, errors, { maxLength: 200 })
  if (!(/** @type {readonly string[]} */ (OBSERVATION_STATUSES).includes(value.status))) {
    errors.push(`${path}.status must be one of ${OBSERVATION_STATUSES.join(', ')}`)
  }
  if (!(/** @type {readonly string[]} */ (EVIDENCE_LABELS).includes(value.evidenceLabel))) {
    errors.push(`${path}.evidenceLabel must be one of ${EVIDENCE_LABELS.join(', ')}`)
  }
  requireString(value.detail, `${path}.detail`, errors, { maxLength: 4000 })
  optionalString(value.taskId, `${path}.taskId`, errors, { maxLength: 200 })
  optionalTimestamp(value.observedAt, `${path}.observedAt`, errors)
  optionalString(value.evidenceRef, `${path}.evidenceRef`, errors, { maxLength: 2000 })

  let found = null
  if (isNonEmptyString(value.criterionId) && isNonEmptyString(value.checkId)) {
    found = findCheck(value.criterionId, value.checkId)
    if (!found) {
      errors.push(`${path} references unknown check ${value.criterionId}/${value.checkId}`)
    }
  }
  if (!found) {
    return
  }

  validateObservationLabel(
    value.status,
    value.evidenceLabel,
    found.criterion,
    found.check,
    path,
    errors,
  )

  const status = value.status
  const active = status === 'pass' || status === 'fail'
  if (found.check.kind === 'metric') {
    if (active && value.metric === undefined) {
      errors.push(`${path}.metric is required for a pass/fail metric observation`)
    }
    if (!active && value.metric !== undefined) {
      errors.push(`${path}.metric is only allowed for pass/fail metric observations`)
    }
    if (value.metric !== undefined) {
      validateMetricObservation(value.metric, found.check, status, `${path}.metric`, errors)
    }
    if (value.subchecks !== undefined) {
      errors.push(`${path}.subchecks is only allowed on fidelity checks`)
    }
  } else if (found.check.kind === 'fidelity') {
    if (active && value.subchecks === undefined) {
      errors.push(`${path}.subchecks is required for a pass/fail fidelity observation`)
    }
    if (!active && value.subchecks !== undefined) {
      errors.push(`${path}.subchecks is only allowed for pass/fail fidelity observations`)
    }
    if (value.subchecks !== undefined) {
      validateSubchecks(value.subchecks, found.check, status, `${path}.subchecks`, errors)
    }
    if (value.metric !== undefined) {
      errors.push(`${path}.metric is only allowed on metric checks`)
    }
  } else {
    if (value.metric !== undefined) {
      errors.push(`${path}.metric is only allowed on metric checks`)
    }
    if (value.subchecks !== undefined) {
      errors.push(`${path}.subchecks is only allowed on fidelity checks`)
    }
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 * @param {{ toolIdRequired?: boolean }} [options]
 */
function validateCriticalFailure(value, path, errors, options = {}) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  const allowedKeys = options.toolIdRequired
    ? [...CRITICAL_FAILURE_KEYS, 'toolId']
    : [...CRITICAL_FAILURE_KEYS]
  rejectUnknownKeys(value, allowedKeys, path, errors)
  if (options.toolIdRequired) {
    if (!TOOL_IDS.includes(value.toolId)) {
      errors.push(`${path}.toolId must be one of ${TOOL_IDS.join(', ')}`)
    }
  }
  requireString(value.criterionId, `${path}.criterionId`, errors, { maxLength: 50 })
  optionalString(value.checkId, `${path}.checkId`, errors, { maxLength: 200 })
  requireString(value.description, `${path}.description`, errors, { maxLength: 2000 })
  if (!(/** @type {readonly string[]} */ (EVIDENCE_LABELS).includes(value.evidenceLabel))) {
    errors.push(`${path}.evidenceLabel must be one of ${EVIDENCE_LABELS.join(', ')}`)
  } else if (
    value.evidenceLabel !== 'verified-runtime' &&
    value.evidenceLabel !== 'manual-observed'
  ) {
    errors.push(`${path}.evidenceLabel must be verified-runtime or manual-observed`)
  }

  if (!isNonEmptyString(value.criterionId)) {
    return
  }
  let criterion = null
  for (const area of RUBRIC.areas) {
    const match = area.criteria.find((entry) => entry.id === value.criterionId)
    if (match) {
      criterion = match
      break
    }
  }
  if (criterion === null) {
    errors.push(`${path}.criterionId is not a known criterion`)
    return
  }
  if (value.checkId !== undefined) {
    if (!isNonEmptyString(value.checkId) || !findCheck(value.criterionId, value.checkId)) {
      errors.push(`${path} references unknown check ${value.criterionId}/${value.checkId}`)
      return
    }
  }
  if (criterion.manualOnly && value.evidenceLabel !== 'manual-observed') {
    errors.push(`${path}.evidenceLabel must be manual-observed for manual-only criteria`)
  }
  if (!criterion.manualOnly && value.evidenceLabel !== 'verified-runtime') {
    errors.push(`${path}.evidenceLabel must be verified-runtime for runtime criteria`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string[]} errors
 */
function validateToolEvidenceShape(value, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`)
    return
  }
  rejectUnknownKeys(value, TOP_LEVEL_KEYS, path, errors)
  if (value.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    errors.push(`${path}.schemaVersion must be ${EVIDENCE_SCHEMA_VERSION}`)
  }
  validateTool(value.tool, `${path}.tool`, errors)
  validateRun(value.run, `${path}.run`, errors)
  if (!Array.isArray(value.observations)) {
    errors.push(`${path}.observations must be an array`)
  } else {
    /** @type {Set<string>} */
    const seen = new Set()
    for (let index = 0; index < value.observations.length; index += 1) {
      const observation = value.observations[index]
      const observationPath = `${path}.observations[${index}]`
      validateObservation(observation, observationPath, errors)
      if (
        isRecord(observation) &&
        isNonEmptyString(observation.criterionId) &&
        isNonEmptyString(observation.checkId)
      ) {
        const key = `${observation.criterionId}\u0000${observation.checkId}`
        if (seen.has(key)) {
          errors.push(
            `${observationPath} duplicates observation ${observation.criterionId}/${observation.checkId}`,
          )
        }
        seen.add(key)
      }
    }
  }
  if (!Array.isArray(value.criticalFailures)) {
    errors.push(`${path}.criticalFailures must be an array`)
  } else {
    for (let index = 0; index < value.criticalFailures.length; index += 1) {
      validateCriticalFailure(
        value.criticalFailures[index],
        `${path}.criticalFailures[${index}]`,
        errors,
      )
    }
  }
}

/**
 * Validate a single-tool evidence document.
 * @param {unknown} value
 * @returns {ValidationResult}
 */
export function validateToolEvidence(value) {
  /** @type {string[]} */
  const errors = []
  checkJsonValue(value, '$', errors)
  if (!isRecord(value)) {
    if (errors.length === 0) {
      errors.push('$ must be an object')
    }
    return { ok: false, errors }
  }
  validateToolEvidenceShape(value, '$', errors)
  return { ok: errors.length === 0, errors }
}

/**
 * Validate a manual evidence document covering one or both tools.
 * @param {unknown} value
 * @returns {ValidationResult}
 */
export function validateManualEvidence(value) {
  /** @type {string[]} */
  const errors = []
  checkJsonValue(value, '$', errors)
  if (!isRecord(value)) {
    if (errors.length === 0) {
      errors.push('$ must be an object')
    }
    return { ok: false, errors }
  }
  rejectUnknownKeys(value, MANUAL_TOP_LEVEL_KEYS, '$', errors)
  if (value.schemaVersion !== EVIDENCE_SCHEMA_VERSION) {
    errors.push(`$.schemaVersion must be ${EVIDENCE_SCHEMA_VERSION}`)
  }
  validateRun(value.run, '$.run', errors)
  if (!Array.isArray(value.observations)) {
    errors.push('$.observations must be an array')
  } else {
    /** @type {Set<string>} */
    const seen = new Set()
    for (let index = 0; index < value.observations.length; index += 1) {
      const observation = value.observations[index]
      const observationPath = `$.observations[${index}]`
      validateObservation(observation, observationPath, errors, { toolIdRequired: true })
      if (isRecord(observation)) {
        const toolId = typeof observation.toolId === 'string' ? observation.toolId : 'unknown'
        const criterionId =
          typeof observation.criterionId === 'string' ? observation.criterionId : 'unknown'
        const checkId = typeof observation.checkId === 'string' ? observation.checkId : 'unknown'
        const key = `${toolId}\u0000${criterionId}\u0000${checkId}`
        if (seen.has(key)) {
          errors.push(
            `${observationPath} duplicates observation ${toolId}/${criterionId}/${checkId}`,
          )
        }
        seen.add(key)
      }
    }
  }
  if (!Array.isArray(value.criticalFailures)) {
    errors.push('$.criticalFailures must be an array')
  } else {
    for (let index = 0; index < value.criticalFailures.length; index += 1) {
      validateCriticalFailure(
        value.criticalFailures[index],
        `$.criticalFailures[${index}]`,
        errors,
        {
          toolIdRequired: true,
        },
      )
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function formatValidationResult(value) {
  if (!isRecord(value)) {
    return 'invalid validation result'
  }
  if (value.ok === true) {
    return 'valid'
  }
  const errors = Array.isArray(value.errors) ? value.errors : []
  return `invalid:\n${errors.map((error) => `- ${String(error)}`).join('\n')}`
}

/**
 * @param {unknown} observations
 * @returns {{ pass: number, fail: number, unverified: number, na: number }}
 */
function countStatuses(observations) {
  const counts = { pass: 0, fail: 0, unverified: 0, na: 0 }
  if (!Array.isArray(observations)) {
    return counts
  }
  for (const observation of observations) {
    if (
      isRecord(observation) &&
      typeof observation.status === 'string' &&
      Object.prototype.hasOwnProperty.call(counts, observation.status)
    ) {
      counts[/** @type {'pass' | 'fail' | 'unverified' | 'na'} */ (observation.status)] += 1
    }
  }
  return counts
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function formatToolEvidenceSummary(value) {
  if (!isRecord(value) || !isRecord(value.tool) || !isRecord(value.run)) {
    return 'invalid tool evidence'
  }
  const tool = value.tool
  const run = value.run
  const counts = countStatuses(value.observations)
  const criticalFailures = Array.isArray(value.criticalFailures) ? value.criticalFailures.length : 0
  return `${String(tool.id)} ${String(tool.name)} ${String(tool.version)} run ${String(
    run.id,
  )}: pass=${counts.pass} fail=${counts.fail} unverified=${counts.unverified} na=${
    counts.na
  }; criticalFailures=${criticalFailures}`
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function formatManualEvidenceSummary(value) {
  if (!isRecord(value) || !isRecord(value.run)) {
    return 'invalid manual evidence'
  }
  const observations = Array.isArray(value.observations) ? value.observations : []
  const criticalFailures = Array.isArray(value.criticalFailures) ? value.criticalFailures : []
  const lines = TOOL_IDS.map((toolId) => {
    const toolObservations = observations.filter(
      (observation) => isRecord(observation) && observation.toolId === toolId,
    )
    const toolFailures = criticalFailures.filter(
      (failure) => isRecord(failure) && failure.toolId === toolId,
    )
    const counts = countStatuses(toolObservations)
    return `${toolId}: pass=${counts.pass} fail=${counts.fail} unverified=${counts.unverified} na=${counts.na}; criticalFailures=${toolFailures.length}`
  })
  return `manual evidence run ${String(value.run.id)}: ${lines.join('; ')}`
}
