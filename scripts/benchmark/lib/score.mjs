// @ts-check
// Score report builder for the FerroAPI Step 3 benchmark.
// Validates tool/manual evidence, merges manual observations, and computes the
// rubric score, comparison verdict, per-area/criterion breakdown and evidence gaps.

import {
  EVIDENCE_SCHEMA_VERSION,
  TOOL_IDS,
  formatValidationResult,
  validateManualEvidence,
  validateToolEvidence,
} from './evidence-schema.mjs'
import {
  compareToolScores,
  computeCheckPoints,
  computeToolScore,
  listChecks,
  listCriteria,
} from './rubric.mjs'

/** @typedef {import('./evidence-schema.mjs').ToolEvidence} ToolEvidence */
/** @typedef {import('./evidence-schema.mjs').ManualEvidence} ManualEvidence */
/** @typedef {import('./evidence-schema.mjs').ManualObservation} ManualObservation */
/** @typedef {import('./evidence-schema.mjs').Observation} Observation */
/** @typedef {import('./evidence-schema.mjs').CriticalFailure} CriticalFailure */
/** @typedef {import('./evidence-schema.mjs').ToolId} ToolId */
/** @typedef {import('./rubric.mjs').ToolScore} ToolScore */

export const REPORT_VERSION = 1
export const MAX_REPORT_DETAIL_LENGTH = 500
const EPSILON = 1e-9

/**
 * Round a number for display to at most two decimals, preserving null.
 * @param {number | null | undefined} value
 * @returns {number | null}
 */
export function round2(value) {
  if (value === null || value === undefined) {
    return null
  }
  return Math.round((value + Number.EPSILON) * 100) / 100
}

/**
 * Normalize a tiny negative/positive floating-point residue to zero.
 * @param {number} value
 * @returns {number}
 */
function cleanNumber(value) {
  return Math.abs(value) < EPSILON ? 0 : value
}

/**
 * Compare earned points with a small tolerance for repeating decimals.
 * @param {number} ferroPoints
 * @param {number} yaakPoints
 * @returns {'ferro-leads' | 'yaak-leads' | 'tie'}
 */
export function comparePoints(ferroPoints, yaakPoints) {
  if (ferroPoints + EPSILON < yaakPoints) {
    return 'yaak-leads'
  }
  if (yaakPoints + EPSILON < ferroPoints) {
    return 'ferro-leads'
  }
  return 'tie'
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {string} detail
 * @param {number} maxLength
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateDetail(detail, maxLength = MAX_REPORT_DETAIL_LENGTH) {
  if (detail.length <= maxLength) {
    return { text: detail, truncated: false }
  }
  return { text: `${detail.slice(0, maxLength - 1)}…`, truncated: true }
}

/**
 * @param {string} label
 * @param {unknown} value
 * @returns {ToolEvidence}
 */
function assertToolEvidence(label, value) {
  const result = validateToolEvidence(value)
  if (!result.ok) {
    throw new Error(`Invalid ${label} evidence: ${formatValidationResult(result)}`)
  }
  return /** @type {ToolEvidence} */ (value)
}

/**
 * @param {unknown} value
 * @returns {ManualEvidence}
 */
function assertManualEvidence(value) {
  const result = validateManualEvidence(value)
  if (!result.ok) {
    throw new Error(`Invalid manual evidence: ${formatValidationResult(result)}`)
  }
  return /** @type {ManualEvidence} */ (value)
}

/**
 * Copy a manual observation without the transport-level `toolId` key.
 * @param {ManualObservation} observation
 * @returns {Observation}
 */
function stripObservationToolId(observation) {
  /** @type {Observation} */
  const clean = {
    criterionId: observation.criterionId,
    checkId: observation.checkId,
    status: observation.status,
    evidenceLabel: observation.evidenceLabel,
    detail: observation.detail,
  }
  if (observation.taskId !== undefined) clean.taskId = observation.taskId
  if (observation.metric !== undefined) clean.metric = cloneJson(observation.metric)
  if (observation.observedAt !== undefined) clean.observedAt = observation.observedAt
  if (observation.evidenceRef !== undefined) clean.evidenceRef = observation.evidenceRef
  if (observation.subchecks !== undefined) clean.subchecks = cloneJson(observation.subchecks)
  return clean
}

/**
 * Copy a manual critical failure without the transport-level `toolId` key.
 * @param {import('./evidence-schema.mjs').ManualCriticalFailure} failure
 * @returns {CriticalFailure}
 */
function stripFailureToolId(failure) {
  /** @type {CriticalFailure} */
  const clean = {
    criterionId: failure.criterionId,
    description: failure.description,
    evidenceLabel: failure.evidenceLabel,
  }
  if (failure.checkId !== undefined) clean.checkId = failure.checkId
  return clean
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @returns {string}
 */
function observationKey(criterionId, checkId) {
  return `${criterionId}\u0000${checkId}`
}

/**
 * @param {CriticalFailure} failure
 * @returns {string}
 */
function failureKey(failure) {
  return `${failure.criterionId}\u0000${failure.checkId ?? ''}\u0000${failure.description}`
}

/**
 * Validate and merge manual evidence for one tool into its tool evidence.
 * Manual observations/failures for other tools are ignored. Duplicate
 * observations and duplicate critical failures are rejected.
 * @param {ToolEvidence} toolEvidence
 * @param {ManualEvidence | null | undefined} manualEvidence
 * @param {ToolId} toolId
 * @returns {ToolEvidence}
 */
export function mergeToolEvidence(toolEvidence, manualEvidence, toolId) {
  if (!(/** @type {readonly string[]} */ (TOOL_IDS).includes(toolId))) {
    throw new Error(`Unknown tool id for evidence merge: ${String(toolId)}`)
  }
  const validated = assertToolEvidence(toolId, toolEvidence)
  if (validated.tool.id !== toolId) {
    throw new Error(`Tool evidence id mismatch: expected ${toolId}, got ${validated.tool.id}`)
  }
  const base = cloneJson(validated)
  if (manualEvidence === null || manualEvidence === undefined) {
    return base
  }
  const manual = assertManualEvidence(manualEvidence)

  const seenObservations = new Set(
    base.observations.map((observation) =>
      observationKey(observation.criterionId, observation.checkId),
    ),
  )
  for (const observation of manual.observations) {
    if (observation.toolId !== toolId) {
      continue
    }
    const key = observationKey(observation.criterionId, observation.checkId)
    if (seenObservations.has(key)) {
      throw new Error(
        `Duplicate observation while merging manual evidence for ${toolId}: ${observation.criterionId}/${observation.checkId}`,
      )
    }
    seenObservations.add(key)
    base.observations.push(stripObservationToolId(observation))
  }

  const seenFailures = new Set(base.criticalFailures.map((failure) => failureKey(failure)))
  for (const failure of manual.criticalFailures) {
    if (failure.toolId !== toolId) {
      continue
    }
    const key = failureKey(failure)
    if (seenFailures.has(key)) {
      throw new Error(
        `Duplicate critical failure while merging manual evidence for ${toolId}: ${failure.criterionId}${
          failure.checkId ? `/${failure.checkId}` : ''
        }`,
      )
    }
    seenFailures.add(key)
    base.criticalFailures.push(stripFailureToolId(failure))
  }
  return base
}

/**
 * @typedef {object} ToolSummary
 * @property {ToolId} id
 * @property {string} name
 * @property {string} version
 * @property {string | null} commit
 * @property {string | null} binarySha256
 * @property {{ sourceUrl: string | null, sha256: string | null, sizeBytes: number | null } | null} installer
 * @property {string | null} notes
 * @property {import('./evidence-schema.mjs').RunIdentity} run
 */

/**
 * @param {ToolEvidence} evidence
 * @returns {ToolSummary}
 */
function buildToolSummary(evidence) {
  const tool = evidence.tool
  return {
    id: tool.id,
    name: tool.name,
    version: tool.version,
    commit: tool.commit ?? null,
    binarySha256: tool.binarySha256 ?? null,
    installer: tool.installer
      ? {
          sourceUrl: tool.installer.sourceUrl ?? null,
          sha256: tool.installer.sha256 ?? null,
          sizeBytes: tool.installer.sizeBytes ?? null,
        }
      : null,
    notes: tool.notes ?? null,
    run: cloneJson(evidence.run),
  }
}

/**
 * @param {number[]} values
 * @returns {number}
 */
function sum(values) {
  return values.reduce((total, value) => total + value, 0)
}

/**
 * @param {number} earned
 * @param {number} possible
 * @param {number} verified
 * @param {number} unverified
 * @param {number} na
 * @param {boolean} criticalZeroed
 */
function pointsBreakdown(earned, possible, verified, unverified, na, criticalZeroed) {
  const cleanEarned = cleanNumber(earned)
  const cleanVerified = cleanNumber(verified)
  const cleanUnverified = cleanNumber(unverified)
  const cleanNa = cleanNumber(na)
  return {
    pointsEarned: cleanEarned,
    pointsPossible: possible,
    verifiedPoints: cleanVerified,
    unverifiedPoints: cleanUnverified,
    naPoints: cleanNa,
    criticalZeroed,
    display: {
      pointsEarned: round2(cleanEarned),
      pointsPossible: round2(possible),
      verifiedPoints: round2(cleanVerified),
      unverifiedPoints: round2(cleanUnverified),
      naPoints: round2(cleanNa),
    },
  }
}

/**
 * @typedef {object} CheckView
 * @property {'pass' | 'fail' | 'unverified' | 'na' | 'missing'} status
 * @property {string | null} evidenceLabel
 * @property {string | null} detail
 * @property {boolean} detailTruncated
 * @property {string | null} evidenceRef
 * @property {number} pointsEarned
 * @property {{ pointsEarned: number | null }} display
 * @property {{ name: string, value: number, unit: string, score: number }} [metric]
 * @property {{ passed: number, total: number }} [subchecks]
 */

/**
 * @param {Observation | undefined} observation
 * @returns {CheckView}
 */
function checkView(observation) {
  const detail = observation ? truncateDetail(observation.detail) : null
  /** @type {CheckView} */
  const base = {
    status: observation ? observation.status : 'missing',
    evidenceLabel: observation ? observation.evidenceLabel : null,
    detail: detail ? detail.text : null,
    detailTruncated: detail ? detail.truncated : false,
    evidenceRef: observation?.evidenceRef ?? null,
    pointsEarned: 0,
    display: { pointsEarned: 0 },
  }
  if (observation?.metric) {
    base.metric = { ...observation.metric }
  }
  if (observation?.subchecks) {
    base.subchecks = { ...observation.subchecks }
  }
  return base
}

/**
 * Build the complete benchmark score report.
 * @param {{
 *   ferroEvidence: ToolEvidence,
 *   yaakEvidence: ToolEvidence,
 *   manualEvidence?: ManualEvidence | null,
 *   comparisonLabel?: string | null,
 * }} input
 * @returns {{
 *   reportVersion: 1,
 *   comparisonLabel: string | null,
 *   manualEvidence: {
 *     present: boolean,
 *     runId: string | null,
 *     observations: Record<ToolId, number>,
 *     criticalFailures: Record<ToolId, number>,
 *   },
 *   tools: Record<ToolId, ToolSummary>,
 *   scores: Record<ToolId, ToolScore & { display: Record<string, any> }>,
 *   comparison: ReturnType<typeof compareToolScores> & {
 *     leaderTool: ToolId | null,
 *     display: Record<string, any>,
 *   },
 *   points: {
 *     ferro: number,
 *     yaak: number,
 *     gap: number,
 *     display: { ferro: number | null, yaak: number | null, gap: number | null },
 *   },
 *   checkStatusCounts: Record<ToolId, { pass: number, fail: number, unverified: number, na: number, missing: number, total: number }>,
 *   areas: Array<Record<string, any>>,
 *   criteria: Array<Record<string, any>>,
 *   evidenceGaps: Array<Record<string, any>>,
 *   criticalFailures: Array<CriticalFailure & { toolId: ToolId }>,
 * }}
 */
export function buildScoreReport(input) {
  if (!isRecord(input)) {
    throw new TypeError('buildScoreReport expects an object')
  }
  const ferroValidated = assertToolEvidence('ferroapi', input.ferroEvidence)
  if (ferroValidated.tool.id !== 'ferroapi') {
    throw new Error(`Expected ferroapi evidence, got tool id ${ferroValidated.tool.id}`)
  }
  const yaakValidated = assertToolEvidence('yaak', input.yaakEvidence)
  if (yaakValidated.tool.id !== 'yaak') {
    throw new Error(`Expected yaak evidence, got tool id ${yaakValidated.tool.id}`)
  }
  let manual = null
  if (input.manualEvidence !== null && input.manualEvidence !== undefined) {
    manual = assertManualEvidence(input.manualEvidence)
  }

  if (manual) {
    for (const observation of manual.observations) {
      if (!(/** @type {readonly string[]} */ (TOOL_IDS).includes(observation.toolId))) {
        throw new Error(`Manual evidence references unknown tool ${String(observation.toolId)}`)
      }
    }
  }

  const ferroEvidence = mergeToolEvidence(ferroValidated, manual, 'ferroapi')
  const yaakEvidence = mergeToolEvidence(yaakValidated, manual, 'yaak')

  const ferroScore = computeToolScore(ferroEvidence.observations, ferroEvidence.criticalFailures)
  const yaakScore = computeToolScore(yaakEvidence.observations, yaakEvidence.criticalFailures)
  const comparison = compareToolScores(ferroScore, yaakScore)

  const criteriaMeta = listCriteria()
  const checksMeta = listChecks()
  const checksByCriterion = new Map()
  for (const check of checksMeta) {
    const list = checksByCriterion.get(check.criterionId) ?? []
    list.push(check)
    checksByCriterion.set(check.criterionId, list)
  }

  /** @type {Map<string, Observation>} */
  const ferroObs = new Map(
    ferroEvidence.observations.map((observation) => [
      observationKey(observation.criterionId, observation.checkId),
      observation,
    ]),
  )
  /** @type {Map<string, Observation>} */
  const yaakObs = new Map(
    yaakEvidence.observations.map((observation) => [
      observationKey(observation.criterionId, observation.checkId),
      observation,
    ]),
  )
  const ferroScoreByCriterion = new Map(
    ferroScore.perCriterion.map((entry) => [entry.criterionId, entry]),
  )
  const yaakScoreByCriterion = new Map(
    yaakScore.perCriterion.map((entry) => [entry.criterionId, entry]),
  )

  /** @type {Record<ToolId, { pass: number, fail: number, unverified: number, na: number, missing: number, total: number }>} */
  const checkStatusCounts = {
    ferroapi: { pass: 0, fail: 0, unverified: 0, na: 0, missing: 0, total: checksMeta.length },
    yaak: { pass: 0, fail: 0, unverified: 0, na: 0, missing: 0, total: checksMeta.length },
  }
  /** @type {Array<Record<string, any>>} */
  const evidenceGaps = []
  /** @type {Array<Record<string, any>>} */
  const criteria = []

  for (const criterion of criteriaMeta) {
    const criterionChecks = checksByCriterion.get(criterion.criterionId) ?? []
    const ferroCriterion = ferroScoreByCriterion.get(criterion.criterionId)
    const yaakCriterion = yaakScoreByCriterion.get(criterion.criterionId)
    if (!ferroCriterion || !yaakCriterion) {
      throw new Error(`Score breakdown missing criterion ${criterion.criterionId}`)
    }
    const checkEntries = []
    for (const check of criterionChecks) {
      const key = observationKey(check.criterionId, check.checkId)
      const ferroObservation = ferroObs.get(key)
      const yaakObservation = yaakObs.get(key)
      const ferroView = checkView(ferroObservation)
      const yaakView = checkView(yaakObservation)

      /** @type {Array<[ToolId, Observation | undefined, CheckView]>} */
      const toolViews = [
        ['ferroapi', ferroObservation, ferroView],
        ['yaak', yaakObservation, yaakView],
      ]
      for (const [toolId, observation, view] of toolViews) {
        const counts = checkStatusCounts[toolId]
        const status = view.status
        counts[status] += 1
        if (status === 'unverified' || status === 'na' || status === 'missing') {
          evidenceGaps.push({
            toolId,
            areaId: criterion.areaId,
            areaName: criterion.areaName,
            criterionId: criterion.criterionId,
            criterionName: criterion.name,
            checkId: check.checkId,
            checkDescription: check.description,
            kind: check.kind,
            possiblePoints: check.possiblePoints,
            gapType: status,
            status,
            evidenceLabel: view.evidenceLabel,
            detail: view.detail,
            evidenceRef: view.evidenceRef,
            display: { possiblePoints: round2(check.possiblePoints) },
          })
        }
        if (observation) {
          // verified check points come from the rubric formula
          const observationCopy = { ...observation }
          const points =
            view.status === 'pass' || view.status === 'fail'
              ? computePointsSafe(observationCopy)
              : 0
          view.pointsEarned = points
          view.display.pointsEarned = round2(points)
        }
      }

      checkEntries.push({
        checkId: check.checkId,
        kind: check.kind,
        description: check.description,
        possiblePoints: check.possiblePoints,
        display: { possiblePoints: round2(check.possiblePoints) },
        manualOnly: check.manualOnly,
        docsAllowed: check.docsAllowed,
        ferro: ferroView,
        yaak: yaakView,
      })
    }

    const ferroPoints = pointsBreakdown(
      ferroCriterion.earned,
      ferroCriterion.possible,
      ferroCriterion.verifiedWeight,
      ferroCriterion.unverifiedWeight,
      ferroCriterion.naWeight,
      ferroCriterion.criticalZeroed,
    )
    const yaakPoints = pointsBreakdown(
      yaakCriterion.earned,
      yaakCriterion.possible,
      yaakCriterion.verifiedWeight,
      yaakCriterion.unverifiedWeight,
      yaakCriterion.naWeight,
      yaakCriterion.criticalZeroed,
    )
    const gapPoints = cleanNumber(ferroCriterion.earned - yaakCriterion.earned)
    criteria.push({
      areaId: criterion.areaId,
      areaName: criterion.areaName,
      criterionId: criterion.criterionId,
      criterionName: criterion.name,
      description: criterion.description,
      weight: criterion.weight,
      checkCount: criterion.checkCount,
      manualOnly: criterion.manualOnly,
      docsAllowed: criterion.docsAllowed,
      safetyCritical: criterion.safetyCritical,
      ferro: ferroPoints,
      yaak: yaakPoints,
      gapPoints,
      relation: comparePoints(ferroCriterion.earned, yaakCriterion.earned),
      display: { gapPoints: round2(gapPoints) },
      checks: checkEntries,
    })
  }

  /** @type {Array<Record<string, any>>} */
  const areas = []
  /** @type {string[]} */
  const areaIds = []
  for (const criterion of criteriaMeta) {
    if (!areaIds.includes(criterion.areaId)) {
      areaIds.push(criterion.areaId)
    }
  }
  for (const areaId of areaIds) {
    const areaCriteria = criteria.filter((entry) => entry.areaId === areaId)
    const areaName = areaCriteria[0]?.areaName ?? areaId
    const weight = sum(areaCriteria.map((entry) => entry.weight))
    const ferroEarned = sum(areaCriteria.map((entry) => entry.ferro.pointsEarned))
    const yaakEarned = sum(areaCriteria.map((entry) => entry.yaak.pointsEarned))
    const areaGap = cleanNumber(ferroEarned - yaakEarned)
    areas.push({
      areaId,
      areaName,
      weight,
      ferro: pointsBreakdown(
        ferroEarned,
        weight,
        sum(areaCriteria.map((entry) => entry.ferro.verifiedPoints)),
        sum(areaCriteria.map((entry) => entry.ferro.unverifiedPoints)),
        sum(areaCriteria.map((entry) => entry.ferro.naPoints)),
        areaCriteria.some((entry) => entry.ferro.criticalZeroed),
      ),
      yaak: pointsBreakdown(
        yaakEarned,
        weight,
        sum(areaCriteria.map((entry) => entry.yaak.verifiedPoints)),
        sum(areaCriteria.map((entry) => entry.yaak.unverifiedPoints)),
        sum(areaCriteria.map((entry) => entry.yaak.naPoints)),
        areaCriteria.some((entry) => entry.yaak.criticalZeroed),
      ),
      gapPoints: areaGap,
      relation: comparePoints(ferroEarned, yaakEarned),
      display: { gapPoints: round2(areaGap) },
    })
  }

  const heightenScore = (/** @type {ToolScore} */ score) => ({
    ...score,
    perCriterion: score.perCriterion.map((entry) => ({ ...entry })),
    range: { ...score.range },
    display: {
      earned: round2(score.earned),
      possible: round2(score.possible),
      verifiedWeight: round2(score.verifiedWeight),
      unverifiedWeight: round2(score.unverifiedWeight),
      naWeight: round2(score.naWeight),
      range: { min: round2(score.range.min), max: round2(score.range.max) },
      provisionalNormalized: round2(score.provisionalNormalized),
    },
  })

  /** @type {ToolId | null} */
  const leaderTool =
    comparison.leader === 'a' ? 'ferroapi' : comparison.leader === 'b' ? 'yaak' : null
  const gap = cleanNumber(ferroScore.earned - yaakScore.earned)
  const manualPresent = manual !== null

  return {
    reportVersion: REPORT_VERSION,
    comparisonLabel: input.comparisonLabel ?? null,
    manualEvidence: {
      present: manualPresent,
      runId: manual ? manual.run.id : null,
      observations: {
        ferroapi: manual
          ? manual.observations.filter((entry) => entry.toolId === 'ferroapi').length
          : 0,
        yaak: manual ? manual.observations.filter((entry) => entry.toolId === 'yaak').length : 0,
      },
      criticalFailures: {
        ferroapi: manual
          ? manual.criticalFailures.filter((entry) => entry.toolId === 'ferroapi').length
          : 0,
        yaak: manual
          ? manual.criticalFailures.filter((entry) => entry.toolId === 'yaak').length
          : 0,
      },
    },
    tools: {
      ferroapi: buildToolSummary(ferroEvidence),
      yaak: buildToolSummary(yaakEvidence),
    },
    scores: {
      ferroapi: heightenScore(ferroScore),
      yaak: heightenScore(yaakScore),
    },
    comparison: {
      ...comparison,
      rangeA: { ...comparison.rangeA },
      rangeB: { ...comparison.rangeB },
      leaderTool,
      display: {
        difference: round2(comparison.difference),
        separation: round2(comparison.separation),
        rangeA: { min: round2(comparison.rangeA.min), max: round2(comparison.rangeA.max) },
        rangeB: { min: round2(comparison.rangeB.min), max: round2(comparison.rangeB.max) },
        normalizedA: round2(comparison.normalizedA),
        normalizedB: round2(comparison.normalizedB),
      },
    },
    points: {
      ferro: cleanNumber(ferroScore.earned),
      yaak: cleanNumber(yaakScore.earned),
      gap,
      display: {
        ferro: round2(ferroScore.earned),
        yaak: round2(yaakScore.earned),
        gap: round2(gap),
      },
    },
    checkStatusCounts,
    areas,
    criteria,
    evidenceGaps,
    criticalFailures: [
      ...ferroEvidence.criticalFailures.map((failure) => ({
        ...failure,
        toolId: /** @type {ToolId} */ ('ferroapi'),
      })),
      ...yaakEvidence.criticalFailures.map((failure) => ({
        ...failure,
        toolId: /** @type {ToolId} */ ('yaak'),
      })),
    ],
  }
}

/**
 * @param {Observation} observation
 * @returns {number}
 */
function computePointsSafe(observation) {
  try {
    return computeCheckPoints(observation)
  } catch {
    return 0
  }
}

export { EVIDENCE_SCHEMA_VERSION }
