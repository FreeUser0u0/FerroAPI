// @vitest-environment node
// @ts-check

import { describe, expect, it } from 'vitest'

import { CRITERION_ACTIONS, CRITERION_EFFORT, buildGapBacklog } from './gap-backlog.mjs'
import { buildScoreReport } from './score.mjs'
import { RUBRIC, computeToolScore, listChecks, listCriteria, scoreMetricValue } from './rubric.mjs'

/** @typedef {import('./evidence-schema.mjs').ToolEvidence} ToolEvidence */
/** @typedef {import('./evidence-schema.mjs').Observation} Observation */
/** @typedef {import('./evidence-schema.mjs').CriticalFailure} CriticalFailure */
/** @typedef {import('./evidence-schema.mjs').ToolId} ToolId */
/** @typedef {import('./evidence-schema.mjs').EvidenceLabel} EvidenceLabel */

/**
 * @param {string} id
 * @returns {import('./evidence-schema.mjs').RunIdentity}
 */
function makeRun(id) {
  return {
    id,
    startedAt: '2026-09-01T00:00:00.000Z',
    finishedAt: '2026-09-01T00:05:00.000Z',
    host: { platform: 'win32', arch: 'x64' },
    repoCommit: 'abcdef1',
    corpusManifestSha256: 'a'.repeat(64),
    environment: { node: '22.0.0' },
  }
}

/**
 * @param {ToolId} toolId
 * @param {Observation[]} [observations]
 * @param {CriticalFailure[]} [criticalFailures]
 * @returns {ToolEvidence}
 */
function makeEvidence(toolId, observations = [], criticalFailures = []) {
  return {
    schemaVersion: 1,
    tool: {
      id: toolId,
      name: toolId === 'yaak' ? 'Yaak' : 'FerroAPI',
      version: toolId === 'yaak' ? '2026.9.1' : '0.1.0',
      commit: 'abcdef1',
    },
    run: makeRun(`${toolId}-run-1`),
    observations,
    criticalFailures,
  }
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {'pass' | 'fail' | 'unverified' | 'na'} [status]
 * @param {string} [detail]
 * @param {EvidenceLabel} [evidenceLabel]
 * @param {string} [evidenceRef]
 * @returns {Observation}
 */
function binaryObservation(
  criterionId,
  checkId,
  status = 'pass',
  detail = `${criterionId}/${checkId} ${status}`,
  evidenceLabel = status === 'pass' || status === 'fail' ? 'verified-runtime' : status,
  evidenceRef = undefined,
) {
  /** @type {Observation} */
  const observation = {
    criterionId,
    checkId,
    status,
    evidenceLabel,
    detail,
  }
  if (evidenceRef !== undefined) {
    observation.evidenceRef = evidenceRef
  }
  return observation
}

/**
 * Build valid pass/fail observations for every rubric check.
 * @param {'pass' | 'fail'} status
 * @returns {Observation[]}
 */
function allCheckObservations(status) {
  /** @type {Observation[]} */
  const observations = []
  for (const check of listChecks()) {
    /** @type {EvidenceLabel} */
    const label = check.manualOnly ? 'manual-observed' : 'verified-runtime'
    if (check.kind === 'metric') {
      if (!check.metric) throw new Error(`metric missing for ${check.checkId}`)
      const value =
        status === 'pass'
          ? 0
          : Math.max(...check.metric.thresholds.map((threshold) => threshold.max)) + 1
      const score = scoreMetricValue(check.criterionId, check.checkId, value)
      observations.push({
        criterionId: check.criterionId,
        checkId: check.checkId,
        status,
        evidenceLabel: label,
        detail: `metric ${status} for ${check.checkId}`,
        metric: { name: check.metric.name, value, unit: check.metric.unit, score },
      })
    } else if (check.kind === 'fidelity') {
      const total = check.subcheckCount ?? 1
      observations.push({
        criterionId: check.criterionId,
        checkId: check.checkId,
        status,
        evidenceLabel: label,
        detail: `fidelity ${status} for ${check.checkId}`,
        subchecks: { passed: status === 'pass' ? total : 0, total },
      })
    } else {
      observations.push(
        binaryObservation(check.criterionId, check.checkId, status, undefined, label),
      )
    }
  }
  return observations
}

/**
 * @param {Observation[]} observations
 * @param {string[]} criterionIds
 * @param {'pass' | 'fail'} status
 * @returns {Observation[]}
 */
function setCriteriaStatus(observations, criterionIds, status) {
  return observations.map((observation) =>
    criterionIds.includes(observation.criterionId) ? { ...observation, status } : observation,
  )
}

/**
 * @param {Observation[]} observations
 * @param {string} criterionId
 * @param {string} checkId
 * @param {'pass' | 'fail'} status
 * @returns {Observation[]}
 */
function setCheckStatus(observations, criterionId, checkId, status) {
  return observations.map((observation) =>
    observation.criterionId === criterionId && observation.checkId === checkId
      ? { ...observation, status }
      : observation,
  )
}

describe('gap backlog action and effort maps', () => {
  it('covers all 20 criteria with concrete actions and valid effort values', () => {
    const criteria = listCriteria()
    expect(criteria).toHaveLength(20)
    expect(Object.keys(CRITERION_ACTIONS).sort()).toEqual(
      criteria.map((criterion) => criterion.criterionId).sort(),
    )
    expect(Object.keys(CRITERION_EFFORT).sort()).toEqual(
      criteria.map((criterion) => criterion.criterionId).sort(),
    )
    for (const criterion of criteria) {
      expect(CRITERION_ACTIONS[criterion.criterionId].length).toBeGreaterThan(30)
      expect(['S', 'M', 'L']).toContain(CRITERION_EFFORT[criterion.criterionId])
    }
  })
})

describe('buildGapBacklog coverage and ordering', () => {
  it('includes every full-score tie as P3-maintain ordered by weight then rubric order', () => {
    const report = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', allCheckObservations('pass')),
      yaakEvidence: makeEvidence('yaak', allCheckObservations('pass')),
    })
    const backlog = buildGapBacklog(report)
    const metrics = listCriteria()
    expect(backlog).toHaveLength(20)
    expect(backlog.map((entry) => entry.relation)).toEqual(Array(20).fill('tie'))
    expect(backlog.map((entry) => entry.priorityClass)).toEqual(Array(20).fill('P3-maintain'))
    expect(backlog.map((entry) => entry.gapPoints)).toEqual(Array(20).fill(0))
    expect(backlog.map((entry) => entry.rank)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    expect(backlog.map((entry) => entry.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `G-${String(i + 1).padStart(2, '0')}`),
    )
    const expectedOrder = metrics
      .map((meta, index) => ({ meta, index }))
      .sort((a, b) => b.meta.weight - a.meta.weight || a.index - b.index)
      .map((item) => item.meta.criterionId)
    expect(backlog.map((entry) => entry.criterionId)).toEqual(expectedOrder)
    expect(backlog[0].criterionWeight).toBe(7)
    expect(backlog[19].criterionWeight).toBe(3)

    for (const entry of backlog) {
      const meta = metrics.find((criterion) => criterion.criterionId === entry.criterionId)
      if (!meta) throw new Error(`missing metadata for ${entry.criterionId}`)
      expect(entry.criterionName).toBe(meta.name)
      expect(entry.areaId).toBe(meta.areaId)
      expect(entry.areaName).toBe(meta.areaName)
      expect(entry.ferroPoints).toBeCloseTo(meta.weight, 9)
      expect(entry.yaakPoints).toBeCloseTo(meta.weight, 9)
      expect(entry.criterionWeight).toBe(meta.weight)
      expect(entry.failedChecksFerro).toEqual([])
      expect(entry.failedChecksYaak).toEqual([])
      expect(entry.unverifiedChecksFerro).toEqual([])
      expect(entry.evidenceRefs).toEqual([])
      expect(entry.action).toBe(CRITERION_ACTIONS[entry.criterionId])
      expect(['S', 'M', 'L']).toContain(entry.effort)
      expect(entry.rescoreAcceptance.checkIds).toEqual(
        listChecks(entry.criterionId).map((check) => check.checkId),
      )
      expect(entry.rescoreAcceptance.targetPoints).toBeCloseTo(meta.weight, 9)
      expect(entry.rescoreAcceptance.expected).toContain(entry.criterionId)
      expect(entry.rescoreAcceptance.expected).toContain('maintaining the tie')
    }
  })

  it('omits criteria where FerroAPI leads', () => {
    const report = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', allCheckObservations('pass')),
      yaakEvidence: makeEvidence('yaak', allCheckObservations('fail')),
    })
    expect(buildGapBacklog(report)).toEqual([])
  })

  it('ranks all Yaak leads with P0-safety first, then P1-gap by gap, weight and rubric order', () => {
    const report = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', allCheckObservations('fail')),
      yaakEvidence: makeEvidence('yaak', allCheckObservations('pass')),
    })
    const backlog = buildGapBacklog(report)
    const criteria = listCriteria()
    expect(backlog).toHaveLength(20)
    expect(backlog.every((entry) => entry.relation === 'yaak-leads')).toBe(true)
    const safety = criteria
      .map((meta, index) => ({ meta, index }))
      .filter((item) => item.meta.safetyCritical)
      .sort((a, b) => b.meta.weight - a.meta.weight || a.index - b.index)
      .map((item) => item.meta.criterionId)
    const gaps = criteria
      .map((meta, index) => ({ meta, index }))
      .filter((item) => !item.meta.safetyCritical)
      .sort((a, b) => b.meta.weight - a.meta.weight || a.index - b.index)
    const expectedOrder = [...safety, ...gaps.map((item) => item.meta.criterionId)]
    expect(backlog.map((entry) => entry.criterionId)).toEqual(expectedOrder)
    const priorityIndex = { 'P0-safety': 0, 'P1-gap': 1, 'P2-parity': 2, 'P3-maintain': 3 }
    for (let i = 1; i < backlog.length; i += 1) {
      expect(priorityIndex[backlog[i].priorityClass]).toBeGreaterThanOrEqual(
        priorityIndex[backlog[i - 1].priorityClass],
      )
    }
    for (const entry of backlog) {
      const meta = criteria.find((criterion) => criterion.criterionId === entry.criterionId)
      if (!meta) throw new Error(`missing metadata for ${entry.criterionId}`)
      expect(entry.gapPoints).toBeCloseTo(meta.weight, 9)
      expect(entry.ferroPoints).toBe(0)
      expect(entry.yaakPoints).toBeCloseTo(meta.weight, 9)
      expect(entry.priorityClass).toBe(meta.safetyCritical ? 'P0-safety' : 'P1-gap')
      expect(entry.failedChecksFerro).toEqual(
        listChecks(entry.criterionId).map((check) => check.checkId),
      )
      expect(entry.failedChecksYaak).toEqual([])
      expect(entry.unverifiedChecksFerro).toEqual([])
      expect(entry.rescoreAcceptance.checkIds).toEqual(
        listChecks(entry.criterionId).map((check) => check.checkId),
      )
      expect(entry.rescoreAcceptance.targetPoints).toBeCloseTo(meta.weight, 9)
      expect(entry.rescoreAcceptance.expected).toContain(entry.criterionId)
      expect(entry.rescoreAcceptance.expected).toContain('matching Yaak')
      expect(entry.action).toBe(CRITERION_ACTIONS[entry.criterionId])
      expect(['S', 'M', 'L']).toContain(entry.effort)
    }
    expect(backlog[0].criterionId).toBe('C2')
    expect(backlog[0].priorityClass).toBe('P0-safety')
  })

  it('uses evidence refs, failed checks and unverified checks for a partial P1 gap', () => {
    const p1Checks = listChecks('P1')
    const ferroObservations = [
      binaryObservation(
        'P1',
        'P1.http-get-json',
        'fail',
        'GET failed',
        'verified-runtime',
        'ferro://p1/get-json',
      ),
      binaryObservation(
        'P1',
        'P1.http-post-json',
        'unverified',
        'not yet run',
        'unverified',
        'ferro://p1/post-json',
      ),
    ]
    const yaakObservations = p1Checks.map((check) =>
      check.checkId === 'P1.http-put-text'
        ? binaryObservation(
            'P1',
            check.checkId,
            'fail',
            'PUT failed',
            'verified-runtime',
            'yaak://p1/put-text',
          )
        : binaryObservation('P1', check.checkId, 'pass'),
    )
    const ferro = makeEvidence('ferroapi', ferroObservations)
    const yaak = makeEvidence('yaak', yaakObservations)
    const report = buildScoreReport({ ferroEvidence: ferro, yaakEvidence: yaak })
    const backlog = buildGapBacklog(report)
    const p1 = backlog.find((entry) => entry.criterionId === 'P1')
    expect(p1).toBeDefined()
    if (!p1) throw new Error('P1 missing from backlog')
    expect(p1.relation).toBe('yaak-leads')
    expect(p1.priorityClass).toBe('P1-gap')
    expect(p1.ferroPoints).toBe(0)
    expect(p1.yaakPoints).toBeCloseTo(15 * (7 / 16), 9)
    expect(p1.gapPoints).toBeCloseTo(15 * (7 / 16), 9)
    expect(p1.failedChecksFerro).toEqual(['P1.http-get-json'])
    const allP1Ids = p1Checks.map((check) => check.checkId)
    expect(p1.unverifiedChecksFerro).toEqual(allP1Ids.filter((id) => id !== 'P1.http-get-json'))
    expect(p1.failedChecksYaak).toEqual(['P1.http-put-text'])
    expect(p1.evidenceRefs).toEqual([
      'ferro://p1/get-json',
      'ferro://p1/post-json',
      'yaak://p1/put-text',
    ])
    expect(p1.rescoreAcceptance.checkIds).toEqual(allP1Ids)
    expect(p1.rescoreAcceptance.targetPoints).toBeCloseTo(15 * (7 / 16), 9)
    expect(p1.rescoreAcceptance.expected).toContain('P1')

    // The explicit input form must produce the same backlog as the report form.
    const explicit = buildGapBacklog({
      rubric: RUBRIC,
      ferroScore: computeToolScore(ferro.observations, ferro.criticalFailures),
      yaakScore: computeToolScore(yaak.observations, yaak.criticalFailures),
      ferroEvidence: ferro,
      yaakEvidence: yaak,
    })
    expect(explicit).toEqual(backlog)
  })

  it('puts safety-critical Yaak leads and FerroAPI critical zeroes in P0-safety', () => {
    const ferroObservations = setCheckStatus(
      allCheckObservations('pass'),
      'C2',
      'C2.server-start-connect',
      'fail',
    )
    const ferro = makeEvidence('ferroapi', ferroObservations, [
      {
        criterionId: 'P1',
        description: 'critical failure',
        evidenceLabel: 'verified-runtime',
      },
    ])
    const yaakObservations = setCriteriaStatus(allCheckObservations('pass'), ['P1'], 'fail')
    const yaak = makeEvidence('yaak', yaakObservations)
    const report = buildScoreReport({ ferroEvidence: ferro, yaakEvidence: yaak })
    const backlog = buildGapBacklog(report)
    const p0 = backlog.filter((entry) => entry.priorityClass === 'P0-safety')
    expect(p0.map((entry) => entry.criterionId)).toEqual(['C2', 'P1'])
    expect(p0[0].relation).toBe('yaak-leads')
    expect(p0[0].gapPoints).toBeCloseTo(1, 9)
    expect(p0[0].failedChecksFerro).toEqual(['C2.server-start-connect'])
    expect(p0[1].relation).toBe('tie')
    expect(p0[1].gapPoints).toBe(0)
    expect(p0[1].rescoreAcceptance.expected).toContain('clearing the FerroAPI critical failure')
    expect(backlog[0].id).toBe('G-01')
    expect(backlog[0].rank).toBe(1)
    expect(backlog.filter((entry) => entry.priorityClass === 'P3-maintain')).toHaveLength(18)
    expect(
      backlog.some((entry) => entry.criterionId === 'P1' && entry.failedChecksYaak.length === 16),
    ).toBe(true)
  })

  it('classifies non-safety ties as P2-parity and orders by weight then unverified weight', () => {
    // U2 (weight 5) is fully verified below full; E1 (weight 5) has unverified weight.
    const u2Checks = listChecks('U2')
    const e1Checks = listChecks('E1')
    const ferroObservations = [
      ...u2Checks.map((check) => binaryObservation(check.criterionId, check.checkId, 'fail')),
      binaryObservation('E1', e1Checks[0].checkId, 'pass'),
    ]
    const yaakObservations = [
      ...u2Checks.map((check) => binaryObservation(check.criterionId, check.checkId, 'fail')),
      binaryObservation('E1', e1Checks[0].checkId, 'pass'),
    ]
    const report = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', ferroObservations),
      yaakEvidence: makeEvidence('yaak', yaakObservations),
    })
    const backlog = buildGapBacklog(report)
    const u2 = backlog.find((entry) => entry.criterionId === 'U2')
    const e1 = backlog.find((entry) => entry.criterionId === 'E1')
    expect(u2).toBeDefined()
    expect(e1).toBeDefined()
    if (!u2 || !e1) throw new Error('expected U2 and E1 entries')
    expect(u2.priorityClass).toBe('P2-parity')
    expect(e1.priorityClass).toBe('P2-parity')
    expect(u2.relation).toBe('tie')
    expect(e1.relation).toBe('tie')
    expect(u2.unverifiedChecksFerro).toEqual([])
    expect(e1.unverifiedChecksFerro).toEqual(e1Checks.slice(1).map((check) => check.checkId))
    expect(e1.rescoreAcceptance.checkIds).toEqual(e1Checks.slice(1).map((check) => check.checkId))
    expect(backlog.indexOf(e1)).toBeLessThan(backlog.indexOf(u2))
    expect(e1.rank).toBeLessThan(u2.rank)
    // All other criteria are unobserved ties with unverified weight, so P2 too.
    expect(backlog.every((entry) => entry.priorityClass === 'P2-parity')).toBe(true)
    for (let i = 1; i < backlog.length; i += 1) {
      expect(backlog[i - 1].criterionWeight).toBeGreaterThanOrEqual(backlog[i].criterionWeight)
    }
  })
})

describe('buildGapBacklog validation', () => {
  it('rejects malformed input, rubric, evidence and scores', () => {
    expect(() => buildGapBacklog(null)).toThrow(/expects a score report/i)
    expect(() => buildGapBacklog('nope')).toThrow(/expects a score report/i)
    expect(() => buildGapBacklog({ criteria: [{}] })).toThrow(/missing criterionId/i)
    expect(() =>
      buildGapBacklog({
        criteria: [
          {
            criterionId: 'P1',
            ferro: { pointsEarned: 0 },
            yaak: { pointsEarned: 0 },
          },
        ],
      }),
    ).toThrow(/missing checks/i)

    const goodEvidence = makeEvidence('ferroapi', [])
    const goodYaakEvidence = makeEvidence('yaak', [])
    const goodScore = computeToolScore([], [])
    expect(() =>
      buildGapBacklog({
        rubric: {},
        ferroScore: goodScore,
        yaakScore: goodScore,
        ferroEvidence: goodEvidence,
        yaakEvidence: goodYaakEvidence,
      }),
    ).toThrow(/Invalid benchmark rubric/i)
    expect(() =>
      buildGapBacklog({
        rubric: RUBRIC,
        ferroScore: goodScore,
        yaakScore: goodScore,
        ferroEvidence: {},
        yaakEvidence: goodYaakEvidence,
      }),
    ).toThrow(/Invalid ferroEvidence/i)
    expect(() =>
      buildGapBacklog({
        rubric: RUBRIC,
        ferroScore: goodScore,
        yaakScore: goodScore,
        ferroEvidence: makeEvidence('yaak', []),
        yaakEvidence: goodYaakEvidence,
      }),
    ).toThrow(/ferroEvidence must be for ferroapi/i)
    expect(() =>
      buildGapBacklog({
        rubric: RUBRIC,
        ferroScore: goodScore,
        yaakScore: goodScore,
        ferroEvidence: goodEvidence,
        yaakEvidence: makeEvidence('ferroapi', []),
      }),
    ).toThrow(/yaakEvidence must be for yaak/i)
    expect(() =>
      buildGapBacklog({
        rubric: RUBRIC,
        ferroScore: {},
        yaakScore: goodScore,
        ferroEvidence: goodEvidence,
        yaakEvidence: goodYaakEvidence,
      }),
    ).toThrow(/ferroScore must be/i)
    expect(() =>
      buildGapBacklog({
        rubric: RUBRIC,
        ferroScore: { perCriterion: [] },
        yaakScore: goodScore,
        ferroEvidence: goodEvidence,
        yaakEvidence: goodYaakEvidence,
      }),
    ).toThrow(/Score is missing criterion P1/i)
  })
})
