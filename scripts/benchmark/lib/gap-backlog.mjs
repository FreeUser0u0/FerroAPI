// @ts-check
// Builds the ranked FerroAPI next-iteration gap backlog from a score report or
// directly from rubric scores and tool evidence. Every criterion where FerroAPI
// earned less than or equal to Yaak is included (leads and ties, including
// full-score ties); criteria where FerroAPI leads are omitted.

import { validateToolEvidence } from './evidence-schema.mjs'
import { comparePoints } from './score.mjs'
import { RUBRIC, listChecks, listCriteria, validateRubric } from './rubric.mjs'

const EPSILON = 1e-9

/** @typedef {'P0-safety' | 'P1-gap' | 'P2-parity' | 'P3-maintain'} PriorityClass */
/** @typedef {'S' | 'M' | 'L'} Effort */
/**
 * @typedef {object} NormalizedCheck
 * @property {string} checkId
 * @property {'pass' | 'fail' | 'unverified' | 'na' | 'missing'} status
 * @property {string | null} evidenceRef
 */

/**
 * Public ranked backlog entry.
 * @typedef {object} GapBacklogEntry
 * @property {number} rank
 * @property {string} id
 * @property {string} criterionId
 * @property {string} criterionName
 * @property {string} areaId
 * @property {string} areaName
 * @property {'yaak-leads' | 'tie'} relation
 * @property {number} ferroPoints
 * @property {number} yaakPoints
 * @property {number} gapPoints
 * @property {number} criterionWeight
 * @property {PriorityClass} priorityClass
 * @property {string[]} failedChecksFerro
 * @property {string[]} failedChecksYaak
 * @property {string[]} unverifiedChecksFerro
 * @property {string[]} evidenceRefs
 * @property {string} action
 * @property {{ checkIds: string[], targetPoints: number, expected: string }} rescoreAcceptance
 * @property {Effort} effort
 */

/** @type {Readonly<Record<string, string>>} */
export const CRITERION_ACTIONS = Object.freeze({
  P1: 'Fix every failing HTTP runtime check (methods/bodies, redirects, 404/500 statuses, gzip/chunked/large/binary/multipart responses, timeout handling and secret redaction) in the shared loopback harness, add regression tests for each failing case, and re-run all 16 P1 checks.',
  P2: 'Fix GraphQL request execution (query, variables, operationName and bearer auth) against the loopback /graphql endpoint so all 12 P2 GraphQL checks pass, and re-run them.',
  P3: 'Fix environment variable substitution, missing-variable errors, auth header injection and fake-secret redaction in command output/logs; verify with generated secrets and loopback assertions.',
  P4: 'Implement or document headless WebSocket/SSE/stream execution (connect/send/receive, multiple events, cancel/resume) or capture the required manual app evidence and mark unsupported transports honestly.',
  I1: 'Fix import failures for the corpus formats reported failing in I1, then re-import all 25 pinned artifacts into isolated workspaces and record pass/fail per artifact.',
  I2: 'Improve import mapping for the failing fidelity fields (method, URL path, headers, query params, body, auth, variables, folders, names, examples, environment references, protocol request type) and re-run the 180-subcheck sample.',
  I3: 'Make the largest pinned spec import finish under 300 seconds and ensure the 20 MiB+1 malformed probe is rejected with a clear error, no crash, and the workspace sentinel unchanged.',
  I4: 'Fix environment file parsing/application and re-import behavior (no duplicate environments, skipped/overwritten counts reported) while keeping sentinel files intact.',
  C1: 'Fix the failing CLI runtime checks: non-interactive single request, folder batch, machine-readable output, distinct exit codes, deterministic ordering, parallel/fail-fast and documented install/help/workspace commands.',
  C2: 'Ensure the MCP server starts, exposes tools/schemas, inspects workspaces/requests and executes requests with a read-only guard, bounded redacted output and localhost-only binding; if auto-start is unavailable, capture manual MCP evidence via the documented endpoint.',
  C3: 'Fix headless import of real formats, export round-trip, CLI import/export, Git-friendly plain-text sync export, CLI help/schema introspection and keep agent automation documentation verified.',
  U1: 'Improve and re-measure the five performance metrics (cold CLI request median, largest spec import, 100-request loopback batch, peak RSS and installed footprint) using documented measurement methods.',
  U2: 'Fix stability failures in repeated batches, malformed workspace handling, missing environment errors, timeout errors, connection-refused errors and partial batch failure reporting.',
  U3: 'Complete the manual desktop usability pass (launch/open workspace, create/edit/send request, inspect response, history, environment selector, readable error state) and record manual evidence in the manual-evidence file.',
  U4: 'Complete the manual desktop power-feature pass (auth configuration UI, code generation, templates/variable completion, response viewer modes, keyboard shortcuts/command palette, themes, cookie jar/history controls) and record manual evidence.',
  E1: 'Run the digest-verified installer lifecycle smoke (silent per-user install, clean launch, uninstall removes program files, leftovers documented) and attach the install-smoke evidence.',
  E2: 'Verify plain user-readable files, usable Git diffs, no account/cloud requirement, and export/backup/directory-sync behavior with runtime evidence.',
  E3: 'Verify security behavior: no generated fake secret in logs, encrypted secrets with redaction, no unexpected egress, no sign-in required and safe read-only defaults.',
  E4: 'Re-verify license terms (MIT source, commercial prebuilt terms), pinned release provenance and security/privacy documentation against the pinned release artifacts.',
  E5: 'Keep getting-started docs and extensibility docs/local plugin test verified, and prove core request execution works offline without network dependencies.',
})

/** @type {Readonly<Record<string, Effort>>} */
export const CRITERION_EFFORT = Object.freeze({
  P1: 'S',
  P2: 'S',
  P3: 'M',
  P4: 'L',
  I1: 'M',
  I2: 'L',
  I3: 'M',
  I4: 'S',
  C1: 'S',
  C2: 'M',
  C3: 'M',
  U1: 'M',
  U2: 'S',
  U3: 'M',
  U4: 'M',
  E1: 'M',
  E2: 'S',
  E3: 'M',
  E4: 'S',
  E5: 'M',
})

/** @type {Readonly<Record<PriorityClass, number>>} */
export const PRIORITY_ORDER = Object.freeze({
  'P0-safety': 0,
  'P1-gap': 1,
  'P2-parity': 2,
  'P3-maintain': 3,
})

/**
 * @param {number} value
 * @returns {number}
 */
function cleanNumber(value) {
  return Math.abs(value) < EPSILON ? 0 : value
}

/**
 * @param {number} value
 * @returns {string}
 */
function formatPoints(value) {
  const cleaned = cleanNumber(value)
  return Number.isInteger(cleaned)
    ? String(cleaned)
    : cleaned.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`)
  }
  return value
}

/**
 * @param {unknown} value
 * @returns {'pass' | 'fail' | 'unverified' | 'na' | 'missing'}
 */
function normalizeStatus(value) {
  if (value === 'pass' || value === 'fail' || value === 'unverified' || value === 'na') {
    return value
  }
  if (value === 'missing' || value === undefined || value === null) {
    return 'missing'
  }
  throw new Error(`Unknown observation status in report: ${String(value)}`)
}

/**
 * @typedef {object} NormalizedCriterion
 * @property {string} criterionId
 * @property {number} ferroPoints
 * @property {number} yaakPoints
 * @property {number} ferroUnverifiedWeight
 * @property {number} yaakUnverifiedWeight
 * @property {boolean} ferroCriticalZeroed
 * @property {boolean} yaakCriticalZeroed
 * @property {NormalizedCheck[]} ferroChecks
 * @property {NormalizedCheck[]} yaakChecks
 */

/**
 * Normalize either a score report or explicit rubric/score/evidence inputs.
 * @param {any} input
 * @returns {Map<string, NormalizedCriterion>}
 */
function normalizeInput(input) {
  if (!isRecord(input)) {
    throw new TypeError('buildGapBacklog expects a score report or an explicit input object')
  }
  /** @type {Map<string, NormalizedCriterion>} */
  const result = new Map()

  if (Array.isArray(input.criteria)) {
    // Score report produced by buildScoreReport.
    if (input.criteria.length === 0) {
      throw new TypeError('Score report criteria must not be empty')
    }
    for (const criterion of input.criteria) {
      if (!isRecord(criterion) || typeof criterion.criterionId !== 'string') {
        throw new TypeError('Score report criterion is missing criterionId')
      }
      if (!isRecord(criterion.ferro) || !isRecord(criterion.yaak)) {
        throw new TypeError(
          `Score report criterion ${criterion.criterionId} is missing tool breakdowns`,
        )
      }
      if (!Array.isArray(criterion.checks)) {
        throw new TypeError(`Score report criterion ${criterion.criterionId} is missing checks`)
      }
      const ferroPoints = requireFiniteNumber(
        criterion.ferro.pointsEarned,
        `${criterion.criterionId}.ferro.pointsEarned`,
      )
      const yaakPoints = requireFiniteNumber(
        criterion.yaak.pointsEarned,
        `${criterion.criterionId}.yaak.pointsEarned`,
      )
      const ferroUnverifiedWeight = requireFiniteNumber(
        criterion.ferro.unverifiedPoints ?? 0,
        `${criterion.criterionId}.ferro.unverifiedPoints`,
      )
      const yaakUnverifiedWeight = requireFiniteNumber(
        criterion.yaak.unverifiedPoints ?? 0,
        `${criterion.criterionId}.yaak.unverifiedPoints`,
      )
      const ferroChecks = []
      const yaakChecks = []
      for (const check of criterion.checks) {
        if (!isRecord(check) || typeof check.checkId !== 'string') {
          throw new TypeError(
            `Score report criterion ${criterion.criterionId} has an invalid check entry`,
          )
        }
        const ferroView = isRecord(check.ferro) ? check.ferro : {}
        const yaakView = isRecord(check.yaak) ? check.yaak : {}
        ferroChecks.push({
          checkId: check.checkId,
          status: normalizeStatus(ferroView.status),
          evidenceRef:
            typeof ferroView.evidenceRef === 'string' && ferroView.evidenceRef.length > 0
              ? ferroView.evidenceRef
              : null,
        })
        yaakChecks.push({
          checkId: check.checkId,
          status: normalizeStatus(yaakView.status),
          evidenceRef:
            typeof yaakView.evidenceRef === 'string' && yaakView.evidenceRef.length > 0
              ? yaakView.evidenceRef
              : null,
        })
      }
      result.set(criterion.criterionId, {
        criterionId: criterion.criterionId,
        ferroPoints,
        yaakPoints,
        ferroUnverifiedWeight,
        yaakUnverifiedWeight,
        ferroCriticalZeroed: criterion.ferro.criticalZeroed === true,
        yaakCriticalZeroed: criterion.yaak.criticalZeroed === true,
        ferroChecks,
        yaakChecks,
      })
    }
    return result
  }

  // Explicit inputs: { rubric, ferroScore, yaakScore, ferroEvidence, yaakEvidence }.
  if (input.rubric !== undefined) {
    const validation = validateRubric(input.rubric)
    if (!validation.ok) {
      throw new Error(
        `Invalid benchmark rubric for gap backlog:\n${validation.errors
          .map((error) => `- ${error}`)
          .join('\n')}`,
      )
    }
  }
  for (const [label, evidence] of [
    ['ferroEvidence', input.ferroEvidence],
    ['yaakEvidence', input.yaakEvidence],
  ]) {
    const validation = validateToolEvidence(evidence)
    if (!validation.ok) {
      throw new Error(
        `Invalid ${label} for gap backlog:\n${validation.errors
          .map((error) => `- ${error}`)
          .join('\n')}`,
      )
    }
  }
  const ferroEvidence = input.ferroEvidence
  const yaakEvidence = input.yaakEvidence
  if (ferroEvidence.tool.id !== 'ferroapi') {
    throw new Error(`ferroEvidence must be for ferroapi, got ${ferroEvidence.tool.id}`)
  }
  if (yaakEvidence.tool.id !== 'yaak') {
    throw new Error(`yaakEvidence must be for yaak, got ${yaakEvidence.tool.id}`)
  }
  if (!isRecord(input.ferroScore) || !Array.isArray(input.ferroScore.perCriterion)) {
    throw new TypeError('ferroScore must be a computeToolScore result with perCriterion[]')
  }
  if (!isRecord(input.yaakScore) || !Array.isArray(input.yaakScore.perCriterion)) {
    throw new TypeError('yaakScore must be a computeToolScore result with perCriterion[]')
  }
  const ferroScoreMap = new Map(
    input.ferroScore.perCriterion.map((/** @type {any} */ entry) => [entry.criterionId, entry]),
  )
  const yaakScoreMap = new Map(
    input.yaakScore.perCriterion.map((/** @type {any} */ entry) => [entry.criterionId, entry]),
  )
  const ferroObs = new Map(
    ferroEvidence.observations.map((/** @type {any} */ observation) => [
      `${observation.criterionId}\u0000${observation.checkId}`,
      observation,
    ]),
  )
  const yaakObs = new Map(
    yaakEvidence.observations.map((/** @type {any} */ observation) => [
      `${observation.criterionId}\u0000${observation.checkId}`,
      observation,
    ]),
  )

  for (const meta of listCriteria()) {
    const ferroEntry = ferroScoreMap.get(meta.criterionId)
    const yaakEntry = yaakScoreMap.get(meta.criterionId)
    if (!isRecord(ferroEntry) || !isRecord(yaakEntry)) {
      throw new Error(`Score is missing criterion ${meta.criterionId}`)
    }
    const checks = listChecks(meta.criterionId)
    const ferroChecks = []
    const yaakChecks = []
    for (const check of checks) {
      const key = `${check.criterionId}\u0000${check.checkId}`
      const ferroObservation = ferroObs.get(key)
      const yaakObservation = yaakObs.get(key)
      ferroChecks.push({
        checkId: check.checkId,
        status: normalizeStatus(ferroObservation?.status),
        evidenceRef:
          typeof ferroObservation?.evidenceRef === 'string' &&
          ferroObservation.evidenceRef.length > 0
            ? ferroObservation.evidenceRef
            : null,
      })
      yaakChecks.push({
        checkId: check.checkId,
        status: normalizeStatus(yaakObservation?.status),
        evidenceRef:
          typeof yaakObservation?.evidenceRef === 'string' && yaakObservation.evidenceRef.length > 0
            ? yaakObservation.evidenceRef
            : null,
      })
    }
    result.set(meta.criterionId, {
      criterionId: meta.criterionId,
      ferroPoints: requireFiniteNumber(ferroEntry.earned, `ferroScore.${meta.criterionId}.earned`),
      yaakPoints: requireFiniteNumber(yaakEntry.earned, `yaakScore.${meta.criterionId}.earned`),
      ferroUnverifiedWeight: requireFiniteNumber(
        ferroEntry.unverifiedWeight ?? 0,
        `ferroScore.${meta.criterionId}.unverifiedWeight`,
      ),
      yaakUnverifiedWeight: requireFiniteNumber(
        yaakEntry.unverifiedWeight ?? 0,
        `yaakScore.${meta.criterionId}.unverifiedWeight`,
      ),
      ferroCriticalZeroed: ferroEntry.criticalZeroed === true,
      yaakCriticalZeroed: yaakEntry.criticalZeroed === true,
      ferroChecks,
      yaakChecks,
    })
  }
  return result
}

/**
 * @param {NormalizedCheck[]} checks
 * @param {'fail'} status
 * @returns {string[]}
 */
function checksWithStatus(checks, status) {
  return checks.filter((check) => check.status === status).map((check) => check.checkId)
}

/**
 * @param {NormalizedCheck[]} checks
 * @returns {string[]}
 */
function unverifiedCheckIds(checks) {
  return checks
    .filter((check) => check.status === 'unverified' || check.status === 'missing')
    .map((check) => check.checkId)
}

/**
 * @param {NormalizedCheck[]} ferroChecks
 * @param {NormalizedCheck[]} yaakChecks
 * @returns {string[]}
 */
function collectEvidenceRefs(ferroChecks, yaakChecks) {
  /** @type {string[]} */
  const refs = []
  for (const check of [...ferroChecks, ...yaakChecks]) {
    if (check.evidenceRef && !refs.includes(check.evidenceRef)) {
      refs.push(check.evidenceRef)
    }
  }
  return refs
}

/**
 * @param {NormalizedCriterion} normalized
 * @param {ReturnType<typeof listCriteria>[number]} meta
 * @param {'yaak-leads' | 'tie'} relation
 * @param {PriorityClass} priorityClass
 * @returns {GapBacklogEntry}
 */
function buildEntry(normalized, meta, relation, priorityClass) {
  const rubricCheckIds = listChecks(meta.criterionId).map((check) => check.checkId)
  const failedChecksFerro = checksWithStatus(normalized.ferroChecks, 'fail')
  const failedChecksYaak = checksWithStatus(normalized.yaakChecks, 'fail')
  const unverifiedChecksFerro = unverifiedCheckIds(normalized.ferroChecks)
  const evidenceRefs = collectEvidenceRefs(normalized.ferroChecks, normalized.yaakChecks)
  const focusSet = new Set([...failedChecksFerro, ...unverifiedChecksFerro])
  const focusCheckIds = rubricCheckIds.filter((checkId) => focusSet.has(checkId))
  const checkIds = focusCheckIds.length > 0 ? focusCheckIds : [...rubricCheckIds]
  const targetPoints = relation === 'yaak-leads' ? normalized.yaakPoints : normalized.ferroPoints
  const gapPoints = cleanNumber(normalized.yaakPoints - normalized.ferroPoints)
  const criticalNote =
    normalized.ferroCriticalZeroed && !normalized.yaakCriticalZeroed
      ? ' and clearing the FerroAPI critical failure'
      : ''
  const expected =
    relation === 'yaak-leads'
      ? `Re-score ${meta.criterionId} with FerroAPI earning >= ${formatPoints(targetPoints)}/${formatPoints(meta.weight)} points (matching Yaak ${formatPoints(normalized.yaakPoints)}) by passing the listed checks${criticalNote}.`
      : `Re-score ${meta.criterionId} with FerroAPI earning >= ${formatPoints(targetPoints)}/${formatPoints(meta.weight)} points (maintaining the tie with Yaak ${formatPoints(normalized.yaakPoints)}) with all listed checks verified${criticalNote}.`

  return {
    rank: 0,
    id: '',
    criterionId: meta.criterionId,
    criterionName: meta.name,
    areaId: meta.areaId,
    areaName: meta.areaName,
    relation,
    ferroPoints: cleanNumber(normalized.ferroPoints),
    yaakPoints: cleanNumber(normalized.yaakPoints),
    gapPoints,
    criterionWeight: meta.weight,
    priorityClass,
    failedChecksFerro,
    failedChecksYaak,
    unverifiedChecksFerro,
    evidenceRefs,
    action: CRITERION_ACTIONS[meta.criterionId] ?? `Close the ${meta.criterionId} gap.`,
    rescoreAcceptance: {
      checkIds,
      targetPoints: cleanNumber(targetPoints),
      expected,
    },
    effort: CRITERION_EFFORT[meta.criterionId] ?? 'M',
  }
}

/**
 * Classify a criterion that FerroAPI ties or trails into the required priority class.
 * @param {NormalizedCriterion} normalized
 * @param {ReturnType<typeof listCriteria>[number]} meta
 * @param {'yaak-leads' | 'tie'} relation
 * @returns {PriorityClass}
 */
function classifyPriority(normalized, meta, relation) {
  const ferroZeroedGap = normalized.ferroCriticalZeroed && !normalized.yaakCriticalZeroed
  if ((meta.safetyCritical && relation === 'yaak-leads') || ferroZeroedGap) {
    return 'P0-safety'
  }
  if (relation === 'yaak-leads') {
    return 'P1-gap'
  }
  const bothBelowFull =
    normalized.ferroPoints < meta.weight - EPSILON && normalized.yaakPoints < meta.weight - EPSILON
  if (normalized.ferroUnverifiedWeight > EPSILON || bothBelowFull) {
    return 'P2-parity'
  }
  return 'P3-maintain'
}

/**
 * Build the ranked gap backlog. Accepts either a score report from
 * buildScoreReport() or an object with { rubric, ferroScore, yaakScore,
 * ferroEvidence, yaakEvidence }.
 *
 * Only criteria where FerroAPI earned <= Yaak are included. `gapPoints` is
 * Yaak minus FerroAPI (0 for ties). Entries are ranked P0-safety, P1-gap,
 * P2-parity, P3-maintain with the orderings described in the Step 3 brief.
 * @param {any} input
 * @returns {GapBacklogEntry[]}
 */
export function buildGapBacklog(input) {
  const normalized = normalizeInput(input)
  const criteriaMeta = listCriteria()
  /** @type {Map<string, number>} */
  const rubricOrder = new Map(criteriaMeta.map((meta, index) => [meta.criterionId, index]))

  /** @type {Array<{ entry: GapBacklogEntry, order: number, unverifiedWeight: number }>} */
  const rows = []
  for (const meta of criteriaMeta) {
    const criterion = normalized.get(meta.criterionId)
    if (!criterion) {
      throw new Error(`Gap backlog input is missing criterion ${meta.criterionId}`)
    }
    const relation = comparePoints(criterion.ferroPoints, criterion.yaakPoints)
    if (relation === 'ferro-leads') {
      continue
    }
    /** @type {'yaak-leads' | 'tie'} */
    const includedRelation = relation === 'yaak-leads' ? 'yaak-leads' : 'tie'
    const priorityClass = classifyPriority(criterion, meta, includedRelation)
    const entry = buildEntry(criterion, meta, includedRelation, priorityClass)
    rows.push({
      entry,
      order: rubricOrder.get(meta.criterionId) ?? Number.MAX_SAFE_INTEGER,
      unverifiedWeight: criterion.ferroUnverifiedWeight,
    })
  }

  rows.sort((a, b) => {
    const priorityDelta =
      PRIORITY_ORDER[a.entry.priorityClass] - PRIORITY_ORDER[b.entry.priorityClass]
    if (priorityDelta !== 0) {
      return priorityDelta
    }
    const priorityClass = a.entry.priorityClass
    if (priorityClass === 'P0-safety' || priorityClass === 'P1-gap') {
      if (Math.abs(b.entry.gapPoints - a.entry.gapPoints) > EPSILON) {
        return b.entry.gapPoints - a.entry.gapPoints
      }
      if (Math.abs(b.entry.criterionWeight - a.entry.criterionWeight) > EPSILON) {
        return b.entry.criterionWeight - a.entry.criterionWeight
      }
      return a.order - b.order
    }
    if (priorityClass === 'P2-parity') {
      if (Math.abs(b.entry.criterionWeight - a.entry.criterionWeight) > EPSILON) {
        return b.entry.criterionWeight - a.entry.criterionWeight
      }
      if (Math.abs(b.unverifiedWeight - a.unverifiedWeight) > EPSILON) {
        return b.unverifiedWeight - a.unverifiedWeight
      }
      return a.order - b.order
    }
    if (Math.abs(b.entry.criterionWeight - a.entry.criterionWeight) > EPSILON) {
      return b.entry.criterionWeight - a.entry.criterionWeight
    }
    return a.order - b.order
  })

  return rows.map((row, index) => ({
    ...row.entry,
    rank: index + 1,
    id: `G-${String(index + 1).padStart(2, '0')}`,
  }))
}

export { RUBRIC, listCriteria }
