// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  EVIDENCE_LABELS,
  EXPECTED_CHECK_COUNTS,
  OBSERVATION_STATUSES,
  RUBRIC,
  compareToolScores,
  computeCheckPoints,
  computeToolScore,
  findCheck,
  listChecks,
  listCriteria,
  possiblePoints,
  scoreMetricValue,
  validateRubric,
} from './rubric.mjs'
import {
  EVIDENCE_SCHEMA_VERSION,
  TOOL_IDS,
  formatManualEvidenceSummary,
  formatToolEvidenceSummary,
  formatValidationResult,
  validateManualEvidence,
  validateToolEvidence,
} from './evidence-schema.mjs'

const STARTED_AT = '2026-12-19T10:00:00.000Z'

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {Record<string, unknown>} [extra]
 * @returns {any}
 */
function pass(criterionId, checkId, extra = {}) {
  return {
    criterionId,
    checkId,
    status: 'pass',
    evidenceLabel: 'verified-runtime',
    detail: 'observed',
    ...extra,
  }
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {Record<string, unknown>} [extra]
 * @returns {any}
 */
function fail(criterionId, checkId, extra = {}) {
  return {
    criterionId,
    checkId,
    status: 'fail',
    evidenceLabel: 'verified-runtime',
    detail: 'observed failure',
    ...extra,
  }
}

/**
 * @returns {any[]}
 */
function allPass() {
  return listChecks().map((entry) => {
    if (entry.manualOnly) {
      return pass(entry.criterionId, entry.checkId, { evidenceLabel: 'manual-observed' })
    }
    if (entry.kind === 'metric' && entry.metric) {
      return pass(entry.criterionId, entry.checkId, {
        metric: {
          name: entry.metric.name,
          value: 0,
          unit: entry.metric.unit,
          score: 4,
        },
      })
    }
    if (entry.kind === 'fidelity') {
      return pass(entry.criterionId, entry.checkId, {
        subchecks: { passed: 15, total: 15 },
      })
    }
    return pass(entry.criterionId, entry.checkId)
  })
}

/**
 * @param {any[]} observations
 * @returns {any}
 */
function toolEvidence(observations) {
  return {
    schemaVersion: 1,
    tool: { id: 'ferroapi', name: 'FerroAPI', version: '0.1.0' },
    run: { id: 'run-1', startedAt: STARTED_AT },
    observations,
    criticalFailures: [],
  }
}

/**
 * @param {any[]} observations
 * @param {any[]} [criticalFailures]
 * @returns {any}
 */
function manualEvidence(observations, criticalFailures = []) {
  return {
    schemaVersion: 1,
    run: { id: 'manual-run-1', startedAt: STARTED_AT },
    observations,
    criticalFailures,
  }
}

/**
 * @param {{ earned: number, verified: number, unverified?: number, na?: number }} input
 * @returns {any}
 */
function scoreStub({ earned, verified, unverified = 0, na = 0 }) {
  return {
    earned,
    possible: 100,
    verifiedWeight: verified,
    unverifiedWeight: unverified,
    naWeight: na,
    range: { min: earned, max: earned + unverified },
    provisionalNormalized: verified > 0 ? (earned / verified) * 100 : null,
    fullyVerified: unverified === 0 && na === 0,
    criticalZeroedCriteria: [],
    perCriterion: [],
  }
}

describe('rubric weights and structure', () => {
  it('has five areas worth 20 each and a total of 100', () => {
    expect(RUBRIC.areas).toHaveLength(5)
    for (const area of RUBRIC.areas) {
      expect(area.weight).toBe(20)
    }
    expect(RUBRIC.areas.reduce((sum, area) => sum + area.weight, 0)).toBe(100)
    expect(RUBRIC.totalWeight).toBe(100)
  })

  it('has criterion weights summing to each area weight', () => {
    for (const area of RUBRIC.areas) {
      const sum = area.criteria.reduce((total, criterion) => total + criterion.weight, 0)
      expect(sum).toBe(area.weight)
    }
    const criteria = listCriteria()
    expect(criteria).toHaveLength(20)
    expect(criteria.reduce((sum, criterion) => sum + criterion.weight, 0)).toBe(100)
  })

  it('has the approved check count per criterion', () => {
    const criteria = listCriteria()
    expect(Object.keys(EXPECTED_CHECK_COUNTS)).toHaveLength(20)
    for (const [criterionId, count] of Object.entries(EXPECTED_CHECK_COUNTS)) {
      const criterion = criteria.find((entry) => entry.criterionId === criterionId)
      expect(criterion, `missing criterion ${criterionId}`).toBeDefined()
      expect(criterion?.checkCount).toBe(count)
    }
    expect(listChecks()).toHaveLength(146)
    for (const count of [
      EXPECTED_CHECK_COUNTS.P1,
      EXPECTED_CHECK_COUNTS.P2,
      EXPECTED_CHECK_COUNTS.P3,
      EXPECTED_CHECK_COUNTS.P4,
      EXPECTED_CHECK_COUNTS.I1,
      EXPECTED_CHECK_COUNTS.I2,
      EXPECTED_CHECK_COUNTS.I3,
      EXPECTED_CHECK_COUNTS.I4,
      EXPECTED_CHECK_COUNTS.C1,
      EXPECTED_CHECK_COUNTS.C2,
      EXPECTED_CHECK_COUNTS.C3,
      EXPECTED_CHECK_COUNTS.U1,
      EXPECTED_CHECK_COUNTS.U2,
      EXPECTED_CHECK_COUNTS.U3,
      EXPECTED_CHECK_COUNTS.U4,
      EXPECTED_CHECK_COUNTS.E1,
      EXPECTED_CHECK_COUNTS.E2,
      EXPECTED_CHECK_COUNTS.E3,
      EXPECTED_CHECK_COUNTS.E4,
      EXPECTED_CHECK_COUNTS.E5,
    ]) {
      expect(Number.isInteger(count)).toBe(true)
      expect(count).toBeGreaterThan(0)
    }
  })

  it('has unique area, criterion and check IDs with criterion prefixes', () => {
    const areaIds = RUBRIC.areas.map((area) => area.id)
    const criterionIds = RUBRIC.areas.flatMap((area) =>
      area.criteria.map((criterion) => criterion.id),
    )
    const checkIds = RUBRIC.areas.flatMap((area) =>
      area.criteria.flatMap((criterion) => criterion.checks.map((check) => check.id)),
    )
    expect(new Set(areaIds).size).toBe(areaIds.length)
    expect(new Set(criterionIds).size).toBe(criterionIds.length)
    expect(new Set(checkIds).size).toBe(checkIds.length)
    for (const area of RUBRIC.areas) {
      for (const criterion of area.criteria) {
        for (const check of criterion.checks) {
          expect(check.id.startsWith(`${criterion.id}.`)).toBe(true)
        }
      }
    }
  })

  it('pins the approved special criteria flags', () => {
    expect(findCheck('U3', 'U3.launch-open-workspace')?.criterion.manualOnly).toBe(true)
    expect(findCheck('U4', 'U4.themes')?.criterion.manualOnly).toBe(true)
    expect(findCheck('U1', 'U1.cold-cli-single-request')?.criterion.manualOnly).toBeUndefined()
    expect(findCheck('E4', 'E4.license-terms')?.criterion.docsAllowed).toBe(true)
    expect(findCheck('E5', 'E5.getting-started-docs')?.criterion.docsAllowed).toBe(true)
    expect(findCheck('C3', 'C3.agent-automation-docs')?.criterion.docsAllowed).toBe(true)
    expect(findCheck('P1', 'P1.http-get-json')?.criterion.docsAllowed).toBeUndefined()
    expect(findCheck('E4', 'E4.license-terms')?.check.docsAllowed).toBe(true)
    expect(findCheck('C3', 'C3.agent-automation-docs')?.check.docsAllowed).toBe(true)
    expect(findCheck('C3', 'C3.headless-import-real-format')?.check.docsAllowed).toBeUndefined()
    expect(findCheck('E5', 'E5.getting-started-docs')?.check.docsAllowed).toBe(true)
    expect(findCheck('E5', 'E5.extensibility-docs-local-test')?.check.docsAllowed).toBeUndefined()
    expect(findCheck('E5', 'E5.offline-core-execution')?.check.docsAllowed).toBeUndefined()
    expect(findCheck('C2', 'C2.server-start-connect')?.criterion.safetyCritical).toBe(true)
    expect(findCheck('E1', 'E1.download-digest-verified')?.criterion.safetyCritical).toBe(true)
    expect(findCheck('E3', 'E3.no-fake-secret-in-logs')?.criterion.safetyCritical).toBe(true)
  })

  it('pins the 16 HTTP, 12 GraphQL, 25 import and 3 streaming checks', () => {
    expect(listChecks('P1')).toHaveLength(16)
    expect(listChecks('P1').map((entry) => entry.checkId)).toContain('P1.http-secret-redaction')
    expect(listChecks('P1').map((entry) => entry.checkId)).toContain('P1.http-get-json')
    expect(listChecks('P2')).toHaveLength(12)
    expect(listChecks('P2').map((entry) => entry.checkId)).toContain('P2.github-viewer')
    expect(listChecks('I1')).toHaveLength(25)
    expect(listChecks('I1').map((entry) => entry.checkId)).toContain('I1.swagger-petstore-openapi')
    expect(listChecks('I1').map((entry) => entry.checkId)).toContain('I1.stripe-openapi3')
    expect(listChecks('P4')).toHaveLength(3)
    expect(
      findCheck('P4', 'P4.websocket-connect-send-receive')?.criterion.supplementaryEvidence,
    ).toEqual([expect.objectContaining({ id: 'P4.grpc' })])
    expect(listChecks().some((entry) => entry.checkId === 'P4.grpc')).toBe(false)
  })

  it('defines 12 fidelity field checks over 15 subchecks each and 180 total', () => {
    const criterion = findCheck('I2', 'I2.method')?.criterion
    expect(criterion?.sampling).toBeDefined()
    expect(criterion?.sampling?.artifactCount).toBe(5)
    expect(criterion?.sampling?.requestsPerArtifact).toBe(3)
    expect(criterion?.sampling?.fieldCount).toBe(12)
    expect(criterion?.sampling?.subchecksPerField).toBe(15)
    expect(criterion?.sampling?.totalSubchecks).toBe(180)
    expect(criterion?.sampling?.fields).toEqual([
      'method',
      'url-path',
      'headers',
      'query-params',
      'body',
      'auth',
      'variables',
      'folders',
      'names',
      'examples',
      'environment-references',
      'protocol-request-type',
    ])
    expect(5 * 3).toBe(15)
    expect(12 * 15).toBe(180)
    for (const entry of listChecks('I2')) {
      expect(entry.kind).toBe('fidelity')
      expect(entry.subcheckCount).toBe(15)
      expect(entry.possiblePoints).toBeCloseTo(0.5, 12)
    }
  })

  it('uses homogeneous check kinds and positive weights throughout', () => {
    for (const area of RUBRIC.areas) {
      expect(area.weight).toBeGreaterThan(0)
      for (const criterion of area.criteria) {
        expect(criterion.weight).toBeGreaterThan(0)
        const kinds = new Set(criterion.checks.map((check) => check.kind))
        expect(kinds.size).toBe(1)
      }
    }
  })

  it('validates the frozen rubric itself', () => {
    expect(validateRubric(RUBRIC)).toEqual({ ok: true, errors: [] })
    expect(validateRubric()).toEqual({ ok: true, errors: [] })
  })

  it('lists criteria and checks through the public helpers', () => {
    expect(listCriteria()).toHaveLength(20)
    expect(listChecks()).toHaveLength(146)
    expect(listChecks('P1')).toHaveLength(16)
    expect(listChecks('U1').map((entry) => entry.checkId)).toEqual([
      'U1.cold-cli-single-request',
      'U1.largest-spec-import',
      'U1.batch-100-loopback',
      'U1.peak-rss',
      'U1.installed-footprint',
    ])
    expect(findCheck('P1', 'P1.http-get-json')?.criterion.id).toBe('P1')
    expect(findCheck('P1', 'NOPE')).toBeNull()
    expect(() => possiblePoints('P1', 'P1.nope')).toThrow(/Unknown benchmark check/)
  })
})

describe('performance metric thresholds', () => {
  it('defines five U1 metric checks with complete monotonic thresholds', () => {
    const checks = listChecks('U1')
    expect(checks).toHaveLength(5)
    for (const entry of checks) {
      expect(entry.kind).toBe('metric')
      expect(entry.possiblePoints).toBeCloseTo(1.2, 12)
      expect(entry.metric?.direction).toBe('lower-is-better')
      expect(entry.metric?.thresholds.map((threshold) => threshold.score)).toEqual([4, 3, 2, 1])
      const maxima = entry.metric?.thresholds.map((threshold) => threshold.max) ?? []
      expect(maxima).toHaveLength(4)
      for (let index = 1; index < maxima.length; index += 1) {
        expect(maxima[index]).toBeGreaterThan(maxima[index - 1] ?? 0)
      }
    }
    expect(listChecks('U1').map((entry) => entry.metric?.thresholds.map((t) => t.max))).toEqual([
      [0.5, 1, 2, 5],
      [30, 90, 180, 300],
      [5, 15, 30, 60],
      [150, 300, 600, 1024],
      [150, 300, 750, 1536],
    ])
    expect(listChecks('U1').map((entry) => entry.metric?.unit)).toEqual(['s', 's', 's', 'MB', 'MB'])
  })

  it('maps cold CLI single-request thresholds at boundaries', () => {
    const id = 'U1.cold-cli-single-request'
    expect(scoreMetricValue('U1', id, 0)).toBe(4)
    expect(scoreMetricValue('U1', id, 0.5)).toBe(4)
    expect(scoreMetricValue('U1', id, 0.5001)).toBe(3)
    expect(scoreMetricValue('U1', id, 1)).toBe(3)
    expect(scoreMetricValue('U1', id, 1.0001)).toBe(2)
    expect(scoreMetricValue('U1', id, 2)).toBe(2)
    expect(scoreMetricValue('U1', id, 2.0001)).toBe(1)
    expect(scoreMetricValue('U1', id, 5)).toBe(1)
    expect(scoreMetricValue('U1', id, 5.0001)).toBe(0)
  })

  it('maps largest import thresholds at boundaries', () => {
    const id = 'U1.largest-spec-import'
    expect(scoreMetricValue('U1', id, 30)).toBe(4)
    expect(scoreMetricValue('U1', id, 30.1)).toBe(3)
    expect(scoreMetricValue('U1', id, 90)).toBe(3)
    expect(scoreMetricValue('U1', id, 90.1)).toBe(2)
    expect(scoreMetricValue('U1', id, 180)).toBe(2)
    expect(scoreMetricValue('U1', id, 180.1)).toBe(1)
    expect(scoreMetricValue('U1', id, 300)).toBe(1)
    expect(scoreMetricValue('U1', id, 300.1)).toBe(0)
  })

  it('maps batch, RSS and footprint thresholds at boundaries', () => {
    const batch = 'U1.batch-100-loopback'
    expect(scoreMetricValue('U1', batch, 5)).toBe(4)
    expect(scoreMetricValue('U1', batch, 15)).toBe(3)
    expect(scoreMetricValue('U1', batch, 30)).toBe(2)
    expect(scoreMetricValue('U1', batch, 60)).toBe(1)
    expect(scoreMetricValue('U1', batch, 60.1)).toBe(0)

    const rss = 'U1.peak-rss'
    expect(scoreMetricValue('U1', rss, 150)).toBe(4)
    expect(scoreMetricValue('U1', rss, 300)).toBe(3)
    expect(scoreMetricValue('U1', rss, 600)).toBe(2)
    expect(scoreMetricValue('U1', rss, 1024)).toBe(1)
    expect(scoreMetricValue('U1', rss, 1024.1)).toBe(0)

    const footprint = 'U1.installed-footprint'
    expect(scoreMetricValue('U1', footprint, 150)).toBe(4)
    expect(scoreMetricValue('U1', footprint, 300)).toBe(3)
    expect(scoreMetricValue('U1', footprint, 750)).toBe(2)
    expect(scoreMetricValue('U1', footprint, 1536)).toBe(1)
    expect(scoreMetricValue('U1', footprint, 1536.1)).toBe(0)
  })

  it('rejects invalid metric inputs and non-metric checks', () => {
    expect(() => scoreMetricValue('U1', 'U1.peak-rss', -1)).toThrow(TypeError)
    expect(() => scoreMetricValue('U1', 'U1.peak-rss', Number.NaN)).toThrow(TypeError)
    expect(() => scoreMetricValue('U1', 'U1.peak-rss', Number.POSITIVE_INFINITY)).toThrow(TypeError)
    expect(() => scoreMetricValue('P1', 'P1.http-get-json', 1)).toThrow(/not a metric check/)
    expect(() => scoreMetricValue('U1', 'U1.nope', 1)).toThrow(/Unknown benchmark check/)
  })
})

describe('check and tool scoring', () => {
  it('computes per-check possible points from criterion weights and check counts', () => {
    expect(possiblePoints('P1', 'P1.http-get-json')).toBeCloseTo(7 / 16, 12)
    expect(possiblePoints('P2', 'P2.countries-list')).toBeCloseTo(5 / 12, 12)
    expect(possiblePoints('P3', 'P3.env-substitution')).toBeCloseTo(4 / 5, 12)
    expect(possiblePoints('P4', 'P4.websocket-connect-send-receive')).toBeCloseTo(4 / 3, 12)
    expect(possiblePoints('I1', 'I1.stripe-openapi3')).toBeCloseTo(6 / 25, 12)
    expect(possiblePoints('I2', 'I2.method')).toBeCloseTo(0.5, 12)
    expect(possiblePoints('U1', 'U1.peak-rss')).toBeCloseTo(1.2, 12)
    expect(possiblePoints('C1', 'C1.non-interactive-single-request')).toBeCloseTo(1, 12)
    expect(possiblePoints('E5', 'E5.offline-core-execution')).toBeCloseTo(1, 12)
  })

  it('computes binary check points', () => {
    const dynamic = pass('P1', 'P1.http-get-json')
    expect(computeCheckPoints(dynamic)).toBeCloseTo(7 / 16, 12)
    expect(computeCheckPoints(fail('P1', 'P1.http-get-json'))).toBe(0)
    expect(
      computeCheckPoints({
        ...pass('P1', 'P1.http-get-json'),
        status: 'unverified',
        evidenceLabel: 'unverified',
      }),
    ).toBe(0)
    expect(
      computeCheckPoints({
        ...pass('P1', 'P1.http-get-json'),
        status: 'na',
        evidenceLabel: 'na',
      }),
    ).toBe(0)
  })

  it('computes metric check points from the 0-4 score', () => {
    /**
     * @param {number} score
     * @param {'pass' | 'fail'} [status]
     */
    const metric = (score, status = 'pass') =>
      pass('U1', 'U1.peak-rss', {
        status,
        metric: { name: 'Peak RSS batch or held MCP session', value: 200, unit: 'MB', score },
      })
    expect(computeCheckPoints(metric(4))).toBeCloseTo(1.2, 12)
    expect(computeCheckPoints(metric(3))).toBeCloseTo(0.9, 12)
    expect(computeCheckPoints(metric(2))).toBeCloseTo(0.6, 12)
    expect(computeCheckPoints(metric(1))).toBeCloseTo(0.3, 12)
    expect(computeCheckPoints(metric(0, 'fail'))).toBe(0)
    expect(() => computeCheckPoints(metric(0, 'pass'))).toThrow(/score from 1 to 4/)
    expect(() =>
      computeCheckPoints({
        ...pass('U1', 'U1.peak-rss'),
        metric: { name: 'Peak RSS batch or held MCP session', value: 200, unit: 'MB', score: 5 },
      }),
    ).toThrow(/score from 0 to 4/)
  })

  it('computes fidelity check points proportionally to passed subchecks', () => {
    expect(
      computeCheckPoints(pass('I2', 'I2.method', { subchecks: { passed: 15, total: 15 } })),
    ).toBeCloseTo(0.5, 12)
    expect(
      computeCheckPoints(fail('I2', 'I2.method', { subchecks: { passed: 10, total: 15 } })),
    ).toBeCloseTo(1 / 3, 12)
    expect(
      computeCheckPoints(fail('I2', 'I2.method', { subchecks: { passed: 0, total: 15 } })),
    ).toBe(0)
    expect(() =>
      computeCheckPoints(pass('I2', 'I2.method', { subchecks: { passed: 14, total: 15 } })),
    ).toThrow(/all subchecks/)
    expect(() =>
      computeCheckPoints(fail('I2', 'I2.method', { subchecks: { passed: 15, total: 15 } })),
    ).toThrow(/fewer than all subchecks/)
    expect(() =>
      computeCheckPoints(pass('I2', 'I2.method', { subchecks: { passed: 15, total: 14 } })),
    ).toThrow(/valid subchecks/)
  })

  it('scores a fully passing tool at 100 with a single-point range', () => {
    const score = computeToolScore(allPass())
    expect(score.earned).toBeCloseTo(100, 10)
    expect(score.possible).toBe(100)
    expect(score.verifiedWeight).toBeCloseTo(100, 10)
    expect(score.unverifiedWeight).toBe(0)
    expect(score.naWeight).toBe(0)
    expect(score.range.min).toBeCloseTo(100, 10)
    expect(score.range.max).toBeCloseTo(100, 10)
    expect(score.provisionalNormalized).toBeCloseTo(100, 10)
    expect(score.fullyVerified).toBe(true)
    expect(score.perCriterion).toHaveLength(20)
  })

  it('treats missing checks as unverified in the range and normalization', () => {
    const observations = [
      ...listChecks('P1').map((entry) => pass('P1', entry.checkId)),
      ...listChecks('P2').map((entry) => fail('P2', entry.checkId)),
    ]
    const score = computeToolScore(observations)
    expect(score.earned).toBeCloseTo(7, 10)
    expect(score.verifiedWeight).toBeCloseTo(12, 10)
    expect(score.unverifiedWeight).toBeCloseTo(88, 10)
    expect(score.range.min).toBeCloseTo(7, 10)
    expect(score.range.max).toBeCloseTo(95, 10)
    expect(score.provisionalNormalized).toBeCloseTo((7 / 12) * 100, 10)
    expect(score.fullyVerified).toBe(false)
  })

  it('separates unverified checks from verified failures', () => {
    const observations = allPass().map((observation) => {
      if (observation.checkId === 'P1.http-get-json') {
        return { ...observation, status: 'unverified', evidenceLabel: 'unverified' }
      }
      if (observation.checkId === 'P1.http-post-json') {
        return { ...observation, status: 'fail', evidenceLabel: 'verified-runtime' }
      }
      return observation
    })
    const score = computeToolScore(observations)
    const unit = 7 / 16
    expect(score.earned).toBeCloseTo(100 - 2 * unit, 10)
    expect(score.verifiedWeight).toBeCloseTo(100 - unit, 10)
    expect(score.unverifiedWeight).toBeCloseTo(unit, 10)
    expect(score.range.min).toBeCloseTo(100 - 2 * unit, 10)
    expect(score.range.max).toBeCloseTo(100 - unit, 10)
    expect(score.provisionalNormalized).toBeCloseTo(((100 - 2 * unit) / (100 - unit)) * 100, 10)
    expect(score.fullyVerified).toBe(false)
  })

  it('excludes na checks from both earned and verified weight', () => {
    const observations = allPass().map((observation) =>
      observation.checkId === 'P1.http-get-json'
        ? { ...observation, status: 'na', evidenceLabel: 'na' }
        : observation,
    )
    const score = computeToolScore(observations)
    const unit = 7 / 16
    expect(score.earned).toBeCloseTo(100 - unit, 10)
    expect(score.verifiedWeight).toBeCloseTo(100 - unit, 10)
    expect(score.naWeight).toBeCloseTo(unit, 10)
    expect(score.range.max).toBeCloseTo(score.range.min, 10)
    expect(score.provisionalNormalized).toBeCloseTo(100, 10)
    expect(score.fullyVerified).toBe(false)
  })

  it('zeros a criterion on a critical failure without unverifying it', () => {
    const score = computeToolScore(allPass(), [{ criterionId: 'E3' }])
    expect(score.earned).toBeCloseTo(95, 10)
    expect(score.verifiedWeight).toBeCloseTo(100, 10)
    expect(score.range).toEqual({ min: expect.closeTo(95, 10), max: expect.closeTo(95, 10) })
    expect(score.fullyVerified).toBe(true)
    expect(score.criticalZeroedCriteria).toEqual(['E3'])
    const e3 = score.perCriterion.find((entry) => entry.criterionId === 'E3')
    expect(e3?.earned).toBe(0)
    expect(e3?.criticalZeroed).toBe(true)
  })

  it('rejects duplicate or unknown observations', () => {
    const observation = pass('P1', 'P1.http-get-json')
    expect(() => computeToolScore([observation, observation])).toThrow(/Duplicate observation/)
    expect(() => computeToolScore([pass('P1', 'P1.nope')])).toThrow(/Unknown benchmark check/)
    expect(() => computeToolScore(allPass(), [{ criterionId: 'ZZ' }])).toThrow(/unknown criterion/)
  })

  it('compares fully verified scores with the approved verdict thresholds', () => {
    const clear = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 84, verified: 100 }),
    )
    expect(clear.verdict).toBe('clear')
    expect(clear.leader).toBe('a')
    expect(clear.difference).toBeCloseTo(6, 10)
    expect(clear.separation).toBeCloseTo(6, 10)
    expect(clear.overlap).toBe(false)
    expect(clear.fullyVerified).toBe(true)

    const clearBoundary = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 85, verified: 100 }),
    )
    expect(clearBoundary.verdict).toBe('clear')
    expect(clearBoundary.leader).toBe('a')
    expect(clearBoundary.separation).toBeCloseTo(5, 10)

    const justBelowClear = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 85.01, verified: 100 }),
    )
    expect(justBelowClear.verdict).toBe('modest')
    expect(justBelowClear.leader).toBe('a')

    const modestBoundary = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 88, verified: 100 }),
    )
    expect(modestBoundary.verdict).toBe('modest')
    expect(modestBoundary.leader).toBe('a')
    expect(modestBoundary.separation).toBeCloseTo(2, 10)

    const justBelowModest = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 88.01, verified: 100 }),
    )
    expect(justBelowModest.verdict).toBe('tie')
    expect(justBelowModest.leader).toBeNull()
    expect(justBelowModest.separation).toBeCloseTo(1.99, 10)

    const tie = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 88.1, verified: 100 }),
    )
    expect(tie.verdict).toBe('tie')
    expect(tie.leader).toBeNull()

    const reversed = compareToolScores(
      scoreStub({ earned: 80, verified: 100 }),
      scoreStub({ earned: 90, verified: 100 }),
    )
    expect(reversed.verdict).toBe('clear')
    expect(reversed.leader).toBe('b')
    expect(reversed.difference).toBeCloseTo(10, 10)
  })

  it('returns tie with no leader for fully verified differences below 2', () => {
    const equal = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 90, verified: 100 }),
    )
    expect(equal.verdict).toBe('tie')
    expect(equal.leader).toBeNull()
    expect(equal.difference).toBe(0)
    expect(equal.separation).toBe(0)
    expect(equal.overlap).toBe(true)
    expect(equal.fullyVerified).toBe(true)

    const slightDifference = compareToolScores(
      scoreStub({ earned: 90, verified: 100 }),
      scoreStub({ earned: 89.5, verified: 100 }),
    )
    expect(slightDifference.verdict).toBe('tie')
    expect(slightDifference.leader).toBeNull()
    expect(slightDifference.difference).toBeCloseTo(0.5, 10)
    expect(slightDifference.separation).toBeCloseTo(0.5, 10)
  })

  it('returns inconclusive with no leader for overlapping unverified ranges', () => {
    const overlap = compareToolScores(
      scoreStub({ earned: 80, verified: 100, unverified: 10 }),
      scoreStub({ earned: 85, verified: 100, unverified: 10 }),
    )
    expect(overlap.overlap).toBe(true)
    expect(overlap.fullyVerified).toBe(false)
    expect(overlap.verdict).toBe('inconclusive')
    expect(overlap.leader).toBeNull()
    expect(overlap.separation).toBe(0)
    expect(overlap.difference).toBeCloseTo(5, 10)

    const touching = compareToolScores(
      scoreStub({ earned: 80, verified: 90, unverified: 10 }),
      scoreStub({ earned: 90, verified: 95, unverified: 5 }),
    )
    expect(touching.overlap).toBe(true)
    expect(touching.verdict).toBe('inconclusive')
    expect(touching.leader).toBeNull()
  })

  it('picks the higher raw range over the provisional normalized leader when disjoint', () => {
    const a = scoreStub({ earned: 70, verified: 95, unverified: 10 })
    const b = scoreStub({ earned: 55, verified: 55, unverified: 5 })
    expect(b.provisionalNormalized).toBeGreaterThan(a.provisionalNormalized ?? 0)
    const result = compareToolScores(a, b)
    expect(result.overlap).toBe(false)
    expect(result.leader).toBe('a')
    expect(result.verdict).toBe('clear')
    expect(result.separation).toBeCloseTo(10, 10)
    expect(result.difference).toBeCloseTo(15, 10)
    expect(result.normalizedA).toBeCloseTo((70 / 95) * 100, 10)
    expect(result.normalizedB).toBeCloseTo(100, 10)
  })

  it('uses narrow for disjoint ranges separated by less than 2 points', () => {
    const narrow = compareToolScores(
      scoreStub({ earned: 70, verified: 80, unverified: 10 }),
      scoreStub({ earned: 60, verified: 70, unverified: 8.5 }),
    )
    expect(narrow.overlap).toBe(false)
    expect(narrow.verdict).toBe('narrow')
    expect(narrow.leader).toBe('a')
    expect(narrow.separation).toBeCloseTo(1.5, 10)
    expect(narrow.difference).toBeCloseTo(10, 10)

    const reversed = compareToolScores(
      scoreStub({ earned: 60, verified: 70, unverified: 8.5 }),
      scoreStub({ earned: 70, verified: 80, unverified: 10 }),
    )
    expect(reversed.verdict).toBe('narrow')
    expect(reversed.leader).toBe('b')
    expect(reversed.separation).toBeCloseTo(1.5, 10)

    const modestBoundary = compareToolScores(
      scoreStub({ earned: 70, verified: 80, unverified: 10 }),
      scoreStub({ earned: 60, verified: 70, unverified: 8 }),
    )
    expect(modestBoundary.separation).toBeCloseTo(2, 10)
    expect(modestBoundary.verdict).toBe('modest')
    expect(modestBoundary.leader).toBe('a')

    const clearBoundary = compareToolScores(
      scoreStub({ earned: 70, verified: 80, unverified: 10 }),
      scoreStub({ earned: 60, verified: 70, unverified: 5 }),
    )
    expect(clearBoundary.separation).toBeCloseTo(5, 10)
    expect(clearBoundary.verdict).toBe('clear')
    expect(clearBoundary.leader).toBe('a')
  })

  it('returns inconclusive with no leader when either normalized score is null', () => {
    const noVerifiedWeight = compareToolScores(
      scoreStub({ earned: 0, verified: 0, unverified: 100 }),
      scoreStub({ earned: 100, verified: 100 }),
    )
    expect(noVerifiedWeight.verdict).toBe('inconclusive')
    expect(noVerifiedWeight.leader).toBeNull()
    expect(noVerifiedWeight.difference).toBeCloseTo(100, 10)
    expect(noVerifiedWeight.normalizedA).toBeNull()
    expect(noVerifiedWeight.separation).toBe(0)

    const otherNull = compareToolScores(
      scoreStub({ earned: 100, verified: 100 }),
      scoreStub({ earned: 0, verified: 0, unverified: 100 }),
    )
    expect(otherNull.verdict).toBe('inconclusive')
    expect(otherNull.leader).toBeNull()
  })
})

describe('rubric mutation validation', () => {
  /** @returns {any} */
  const cloneRubric = () => /** @type {any} */ (structuredClone(RUBRIC))

  it('rejects a non-object rubric', () => {
    expect(validateRubric(null).ok).toBe(false)
    expect(validateRubric({}).ok).toBe(false)
    expect(validateRubric('nope').ok).toBe(false)
  })

  it('rejects an area weight that is not 20', () => {
    const clone = cloneRubric()
    clone.areas[0].weight = 19
    const result = validateRubric(clone)
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/area A weight must be 20/)
    expect(result.errors.join('\n')).toMatch(/must sum to 100/)
  })

  it('rejects criterion weights that do not sum to the area weight', () => {
    const clone = cloneRubric()
    clone.areas[0].criteria[0].weight = 8
    const result = validateRubric(clone)
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/criterion weights must sum to 20, got 21/)
  })

  it('rejects duplicate criterion and check IDs', () => {
    const duplicateCheck = cloneRubric()
    duplicateCheck.areas[0].criteria[0].checks[1].id =
      duplicateCheck.areas[0].criteria[0].checks[0].id
    const checkResult = validateRubric(duplicateCheck)
    expect(checkResult.ok).toBe(false)
    expect(checkResult.errors.join('\n')).toMatch(/duplicate check id/)

    const duplicateCriterion = cloneRubric()
    duplicateCriterion.areas[0].criteria[1].id = 'P1'
    const criterionResult = validateRubric(duplicateCriterion)
    expect(criterionResult.ok).toBe(false)
    expect(criterionResult.errors.join('\n')).toMatch(/duplicate criterion id/)
  })

  it('rejects non-positive weights and wrong total weights', () => {
    const nonPositive = cloneRubric()
    nonPositive.areas[1].criteria[0].weight = 0
    expect(validateRubric(nonPositive).ok).toBe(false)

    const negative = cloneRubric()
    negative.areas[1].criteria[0].weight = -1
    expect(validateRubric(negative).ok).toBe(false)

    const total = cloneRubric()
    total.totalWeight = 99
    const result = validateRubric(total)
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/totalWeight must be 100/)
  })

  it('rejects incomplete or non-monotonic metric thresholds', () => {
    const missing = cloneRubric()
    const u1 = missing.areas[3].criteria[0]
    u1.checks[0].metric.thresholds.pop()
    const missingResult = validateRubric(missing)
    expect(missingResult.ok).toBe(false)
    expect(missingResult.errors.join('\n')).toMatch(/exactly 4 thresholds/)

    const nonMonotonic = cloneRubric()
    nonMonotonic.areas[3].criteria[0].checks[0].metric.thresholds[1].max = 0.4
    const monotonicResult = validateRubric(nonMonotonic)
    expect(monotonicResult.ok).toBe(false)
    expect(monotonicResult.errors.join('\n')).toMatch(/strictly increasing/)

    const wrongScore = cloneRubric()
    wrongScore.areas[3].criteria[0].checks[0].metric.thresholds[0].score = 3
    const scoreResult = validateRubric(wrongScore)
    expect(scoreResult.ok).toBe(false)
    expect(scoreResult.errors.join('\n')).toMatch(/score must be 4/)

    const nonPositiveMax = cloneRubric()
    nonPositiveMax.areas[3].criteria[0].checks[0].metric.thresholds[0].max = 0
    expect(validateRubric(nonPositiveMax).ok).toBe(false)
  })

  it('rejects broken fidelity sampling metadata', () => {
    const clone = cloneRubric()
    const i2 = clone.areas[1].criteria[1]
    i2.sampling.totalSubchecks = 179
    const result = validateRubric(clone)
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/sampling.totalSubchecks must be 180/)
    expect(result.errors.join('\n')).toMatch(/fieldCount \* subchecksPerField/)
  })
})

describe('evidence schema constants', () => {
  it('exposes the approved labels, statuses, schema version and tools', () => {
    expect(EVIDENCE_LABELS).toEqual([
      'verified-runtime',
      'manual-observed',
      'docs-verified',
      'unverified',
      'na',
    ])
    expect(OBSERVATION_STATUSES).toEqual(['pass', 'fail', 'unverified', 'na'])
    expect(EVIDENCE_SCHEMA_VERSION).toBe(1)
    expect(TOOL_IDS).toEqual(['ferroapi', 'yaak'])
  })
})

describe('validateToolEvidence', () => {
  it('accepts a minimal valid pass observation', () => {
    const doc = toolEvidence([pass('P1', 'P1.http-get-json')])
    const result = validateToolEvidence(doc)
    expect(result).toEqual({ ok: true, errors: [] })
    expect(formatValidationResult(result)).toBe('valid')
    expect(formatToolEvidenceSummary(doc)).toBe(
      'ferroapi FerroAPI 0.1.0 run run-1: pass=1 fail=0 unverified=0 na=0; criticalFailures=0',
    )
  })

  it('accepts every check in the rubric with valid passing observations', () => {
    const doc = toolEvidence(allPass())
    const result = validateToolEvidence(doc)
    expect(result).toEqual({ ok: true, errors: [] })
    expect(formatToolEvidenceSummary(doc)).toContain('pass=146')
  })

  it('accepts unverified and na observations with matching labels', () => {
    const unverified = toolEvidence([
      {
        criterionId: 'P1',
        checkId: 'P1.http-get-json',
        status: 'unverified',
        evidenceLabel: 'unverified',
        detail: 'not run',
      },
    ])
    expect(validateToolEvidence(unverified).ok).toBe(true)

    const na = toolEvidence([
      {
        criterionId: 'P1',
        checkId: 'P1.http-get-json',
        status: 'na',
        evidenceLabel: 'na',
        detail: 'not applicable',
      },
    ])
    expect(validateToolEvidence(na).ok).toBe(true)
  })

  it('rejects mismatched labels for unverified and na observations', () => {
    const badUnverified = toolEvidence([
      {
        criterionId: 'P1',
        checkId: 'P1.http-get-json',
        status: 'unverified',
        evidenceLabel: 'verified-runtime',
        detail: 'not run',
      },
    ])
    expect(validateToolEvidence(badUnverified).ok).toBe(false)

    const badNa = toolEvidence([
      {
        criterionId: 'P1',
        checkId: 'P1.http-get-json',
        status: 'na',
        evidenceLabel: 'unverified',
        detail: 'not applicable',
      },
    ])
    expect(validateToolEvidence(badNa).ok).toBe(false)
  })

  it('rejects unknown checks and invalid status or label values', () => {
    const unknown = validateToolEvidence(toolEvidence([pass('P1', 'P1.nope')]))
    expect(unknown.ok).toBe(false)
    expect(unknown.errors.join('\n')).toMatch(/references unknown check P1\/P1\.nope/)

    const badStatus = validateToolEvidence(
      toolEvidence([pass('P1', 'P1.http-get-json', { status: 'ok' })]),
    )
    expect(badStatus.ok).toBe(false)
    expect(badStatus.errors.join('\n')).toMatch(/status must be one of/)

    const badLabel = validateToolEvidence(
      toolEvidence([pass('P1', 'P1.http-get-json', { evidenceLabel: 'trusted' })]),
    )
    expect(badLabel.ok).toBe(false)
    expect(badLabel.errors.join('\n')).toMatch(/evidenceLabel must be one of/)
  })

  it('allows docs-verified only for explicitly docs-allowed checks', () => {
    const p1Docs = validateToolEvidence(
      toolEvidence([pass('P1', 'P1.http-get-json', { evidenceLabel: 'docs-verified' })]),
    )
    expect(p1Docs.ok).toBe(false)
    expect(p1Docs.errors.join('\n')).toMatch(/docs-verified is not allowed/)

    const e4Docs = validateToolEvidence(
      toolEvidence([pass('E4', 'E4.license-terms', { evidenceLabel: 'docs-verified' })]),
    )
    expect(e4Docs.ok).toBe(true)

    const e4FailDocs = validateToolEvidence(
      toolEvidence([fail('E4', 'E4.license-terms', { evidenceLabel: 'docs-verified' })]),
    )
    expect(e4FailDocs.ok).toBe(true)

    const c3DocsAllowed = validateToolEvidence(
      toolEvidence([pass('C3', 'C3.agent-automation-docs', { evidenceLabel: 'docs-verified' })]),
    )
    expect(c3DocsAllowed.ok).toBe(true)

    const c3RuntimeDocs = validateToolEvidence(
      toolEvidence([
        pass('C3', 'C3.headless-import-real-format', { evidenceLabel: 'docs-verified' }),
      ]),
    )
    expect(c3RuntimeDocs.ok).toBe(false)

    const e5GettingStarted = validateToolEvidence(
      toolEvidence([pass('E5', 'E5.getting-started-docs', { evidenceLabel: 'docs-verified' })]),
    )
    expect(e5GettingStarted.ok).toBe(true)

    const e5Offline = validateToolEvidence(
      toolEvidence([pass('E5', 'E5.offline-core-execution', { evidenceLabel: 'docs-verified' })]),
    )
    expect(e5Offline.ok).toBe(false)
  })

  it('requires manual-observed evidence for manual-only GUI criteria', () => {
    const docsOnManual = validateToolEvidence(
      toolEvidence([pass('U3', 'U3.launch-open-workspace', { evidenceLabel: 'docs-verified' })]),
    )
    expect(docsOnManual.ok).toBe(false)

    const runtimeOnManual = validateToolEvidence(
      toolEvidence([pass('U3', 'U3.launch-open-workspace', { evidenceLabel: 'verified-runtime' })]),
    )
    expect(runtimeOnManual.ok).toBe(false)
    expect(runtimeOnManual.errors.join('\n')).toMatch(
      /manual-observed for manual-only criterion U3/,
    )

    const manual = validateToolEvidence(
      toolEvidence([
        pass('U3', 'U3.launch-open-workspace', { evidenceLabel: 'manual-observed' }),
        pass('U4', 'U4.themes', { evidenceLabel: 'manual-observed' }),
      ]),
    )
    expect(manual.ok).toBe(true)

    const manualOnRuntime = validateToolEvidence(
      toolEvidence([pass('P1', 'P1.http-get-json', { evidenceLabel: 'manual-observed' })]),
    )
    expect(manualOnRuntime.ok).toBe(false)
    expect(manualOnRuntime.errors.join('\n')).toMatch(
      /evidenceLabel must be verified-runtime for runtime check/,
    )
  })

  it('validates metric observations and threshold-consistent scores', () => {
    /**
     * @param {number} value
     * @param {number} score
     * @param {'pass' | 'fail'} [status]
     * @param {string} [name]
     */
    const metricPass = (value, score, status = 'pass', name = 'Cold CLI single-request median') =>
      pass('U1', 'U1.cold-cli-single-request', {
        status,
        metric: { name, value, unit: 's', score },
      })

    expect(validateToolEvidence(toolEvidence([metricPass(0.6, 3)])).ok).toBe(true)
    expect(validateToolEvidence(toolEvidence([metricPass(0.5, 4)])).ok).toBe(true)
    expect(validateToolEvidence(toolEvidence([metricPass(6, 0, 'fail')])).ok).toBe(true)

    const wrongScore = validateToolEvidence(toolEvidence([metricPass(0.6, 4)]))
    expect(wrongScore.ok).toBe(false)
    expect(wrongScore.errors.join('\n')).toMatch(/score must be 3 for value 0\.6s/)

    const missing = validateToolEvidence(toolEvidence([pass('U1', 'U1.cold-cli-single-request')]))
    expect(missing.ok).toBe(false)
    expect(missing.errors.join('\n')).toMatch(/metric is required/)

    const missingMetric = validateToolEvidence(
      toolEvidence([
        {
          criterionId: 'U1',
          checkId: 'U1.cold-cli-single-request',
          status: 'unverified',
          evidenceLabel: 'unverified',
          detail: 'not run',
        },
      ]),
    )
    expect(missingMetric.ok).toBe(true)

    const metricOnBinary = validateToolEvidence(
      toolEvidence([
        pass('P1', 'P1.http-get-json', {
          metric: { name: 'x', value: 1, unit: 's', score: 1 },
        }),
      ]),
    )
    expect(metricOnBinary.ok).toBe(false)
    expect(metricOnBinary.errors.join('\n')).toMatch(/metric is only allowed on metric checks/)

    const outOfRange = validateToolEvidence(toolEvidence([metricPass(0.1, 5)]))
    expect(outOfRange.ok).toBe(false)
    expect(outOfRange.errors.join('\n')).toMatch(/score must be an integer from 0 to 4/)

    const failWithNonZero = validateToolEvidence(toolEvidence([metricPass(0.6, 4, 'fail')]))
    expect(failWithNonZero.ok).toBe(false)

    const passWithZero = validateToolEvidence(toolEvidence([metricPass(6, 0, 'pass')]))
    expect(passWithZero.ok).toBe(false)
    expect(passWithZero.errors.join('\n')).toMatch(/score must be 1-4/)

    const wrongName = validateToolEvidence(toolEvidence([metricPass(0.6, 3, 'pass', 'Wrong')]))
    expect(wrongName.ok).toBe(false)
    expect(wrongName.errors.join('\n')).toMatch(/name must be/)

    const metricWithExtraKey = validateToolEvidence(
      toolEvidence([
        pass('U1', 'U1.cold-cli-single-request', {
          metric: { name: 'Cold CLI single-request median', value: 0.6, unit: 's', score: 3, x: 1 },
        }),
      ]),
    )
    expect(metricWithExtraKey.ok).toBe(false)
    expect(metricWithExtraKey.errors.join('\n')).toMatch(/\.x is not allowed/)
  })

  it('validates fidelity subchecks and proportional failure counts', () => {
    /**
     * @param {'pass' | 'fail'} status
     * @param {number} passed
     * @param {number} total
     */
    const fidelity = (status, passed, total) =>
      pass('I2', 'I2.method', {
        status,
        evidenceLabel: status === 'pass' || status === 'fail' ? 'verified-runtime' : status,
        subchecks: { passed, total },
      })

    expect(validateToolEvidence(toolEvidence([fidelity('pass', 15, 15)])).ok).toBe(true)
    expect(validateToolEvidence(toolEvidence([fidelity('fail', 10, 15)])).ok).toBe(true)
    expect(validateToolEvidence(toolEvidence([fidelity('fail', 0, 15)])).ok).toBe(true)

    const partialPass = validateToolEvidence(toolEvidence([fidelity('pass', 14, 15)]))
    expect(partialPass.ok).toBe(false)
    expect(partialPass.errors.join('\n')).toMatch(/passed must equal total/)

    const fullFail = validateToolEvidence(toolEvidence([fidelity('fail', 15, 15)]))
    expect(fullFail.ok).toBe(false)
    expect(fullFail.errors.join('\n')).toMatch(/passed must be less than total/)

    const wrongTotal = validateToolEvidence(toolEvidence([fidelity('pass', 14, 14)]))
    expect(wrongTotal.ok).toBe(false)
    expect(wrongTotal.errors.join('\n')).toMatch(/total must equal 15/)

    const tooMany = validateToolEvidence(toolEvidence([fidelity('fail', 16, 15)]))
    expect(tooMany.ok).toBe(false)
    expect(tooMany.errors.join('\n')).toMatch(/passed must not exceed total/)

    const missing = validateToolEvidence(toolEvidence([pass('I2', 'I2.method')]))
    expect(missing.ok).toBe(false)
    expect(missing.errors.join('\n')).toMatch(/subchecks is required/)

    const onBinary = validateToolEvidence(
      toolEvidence([pass('P1', 'P1.http-get-json', { subchecks: { passed: 1, total: 1 } })]),
    )
    expect(onBinary.ok).toBe(false)
    expect(onBinary.errors.join('\n')).toMatch(/subchecks is only allowed on fidelity checks/)
  })

  it('rejects duplicate observations of the same check', () => {
    const result = validateToolEvidence(
      toolEvidence([pass('P1', 'P1.http-get-json'), pass('P1', 'P1.http-get-json')]),
    )
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/duplicates observation P1\/P1\.http-get-json/)
  })

  it('rejects unknown top-level keys, bad schema versions and non-JSON values', () => {
    const extraKey = toolEvidence([])
    extraKey.extra = true
    const extraResult = validateToolEvidence(extraKey)
    expect(extraResult.ok).toBe(false)
    expect(extraResult.errors.join('\n')).toMatch(/\$\.extra is not allowed/)

    const badVersion = toolEvidence([])
    badVersion.schemaVersion = 2
    const versionResult = validateToolEvidence(badVersion)
    expect(versionResult.ok).toBe(false)
    expect(versionResult.errors.join('\n')).toMatch(/schemaVersion must be 1/)

    const missingObservations = {
      schemaVersion: 1,
      tool: toolEvidence([]).tool,
      run: toolEvidence([]).run,
      criticalFailures: [],
    }
    expect(validateToolEvidence(missingObservations).ok).toBe(false)

    const undefinedValue = toolEvidence([])
    undefinedValue.run.host = { note: undefined }
    const undefinedResult = validateToolEvidence(undefinedValue)
    expect(undefinedResult.ok).toBe(false)
    expect(undefinedResult.errors.join('\n')).toMatch(/JSON-serializable/)

    const nanValue = toolEvidence([])
    nanValue.run.host = { value: Number.NaN }
    const nanResult = validateToolEvidence(nanValue)
    expect(nanResult.ok).toBe(false)
    expect(nanResult.errors.join('\n')).toMatch(/finite JSON number/)

    const cycle = {}
    cycle.self = cycle
    const cycleDoc = toolEvidence([])
    cycleDoc.run.host = cycle
    const cycleResult = validateToolEvidence(cycleDoc)
    expect(cycleResult.ok).toBe(false)
    expect(cycleResult.errors.join('\n')).toMatch(/contains a cycle/)

    expect(validateToolEvidence(null).ok).toBe(false)
    expect(validateToolEvidence([]).ok).toBe(false)
  })

  it('validates tool metadata and installer evidence', () => {
    const doc = toolEvidence([pass('P1', 'P1.http-get-json')])
    doc.tool.commit = '5cb909f'
    doc.tool.binarySha256 = 'a'.repeat(64)
    doc.tool.notes = 'pinned build'
    doc.tool.installer = {
      sourceUrl: 'https://example.com/FerroAPI-setup.exe',
      sha256: 'b'.repeat(64),
      sizeBytes: 123456,
    }
    expect(validateToolEvidence(doc)).toEqual({ ok: true, errors: [] })

    const badId = toolEvidence([])
    badId.tool.id = 'postman'
    expect(validateToolEvidence(badId).errors.join('\n')).toMatch(
      /\.id must be one of ferroapi, yaak/,
    )

    const badCommit = toolEvidence([])
    badCommit.tool.commit = 'ABCDEF1'
    expect(validateToolEvidence(badCommit).errors.join('\n')).toMatch(
      /lowercase hexadecimal commit/,
    )

    const badDigest = toolEvidence([])
    badDigest.tool.binarySha256 = 'abc'
    expect(validateToolEvidence(badDigest).errors.join('\n')).toMatch(
      /binarySha256 must be 64 lowercase hexadecimal characters/,
    )

    const emptyInstaller = toolEvidence([])
    emptyInstaller.tool.installer = {}
    expect(validateToolEvidence(emptyInstaller).errors.join('\n')).toMatch(
      /at least one of sourceUrl, sha256 or sizeBytes/,
    )

    const badUrl = toolEvidence([])
    badUrl.tool.installer = { sourceUrl: 'ftp://example.com/setup.exe' }
    expect(validateToolEvidence(badUrl).errors.join('\n')).toMatch(/must use http or https/)

    const badSize = toolEvidence([])
    badSize.tool.installer = { sizeBytes: -1 }
    expect(validateToolEvidence(badSize).errors.join('\n')).toMatch(
      /sizeBytes must be a non-negative integer/,
    )
  })

  it('validates run metadata and timestamps', () => {
    const doc = toolEvidence([])
    doc.run.finishedAt = '2026-12-19T10:05:00.000Z'
    doc.run.repoCommit = '5cb909f'
    doc.run.corpusManifestSha256 = 'c'.repeat(64)
    doc.run.host = { platform: 'win32', cpus: 8 }
    doc.run.environment = { network: 'loopback' }
    expect(validateToolEvidence(doc)).toEqual({ ok: true, errors: [] })

    const badStart = toolEvidence([])
    badStart.run.startedAt = '2026-12-19 10:00:00'
    expect(validateToolEvidence(badStart).errors.join('\n')).toMatch(
      /startedAt must be an ISO-8601 timestamp/,
    )

    const reversed = toolEvidence([])
    reversed.run.finishedAt = '2026-12-19T09:59:59.000Z'
    expect(validateToolEvidence(reversed).errors.join('\n')).toMatch(
      /finishedAt must not be before startedAt/,
    )

    const badHost = toolEvidence([])
    badHost.run.host = []
    expect(validateToolEvidence(badHost).errors.join('\n')).toMatch(/host must be a plain object/)

    const badEnvironment = toolEvidence([])
    badEnvironment.run.environment = []
    expect(validateToolEvidence(badEnvironment).errors.join('\n')).toMatch(
      /environment must be a plain object/,
    )

    const badCommit = toolEvidence([])
    badCommit.run.repoCommit = 'xyz'
    expect(validateToolEvidence(badCommit).ok).toBe(false)

    const badDigest = toolEvidence([])
    badDigest.run.corpusManifestSha256 = 'short'
    expect(validateToolEvidence(badDigest).ok).toBe(false)
  })

  it('validates critical failures', () => {
    const valid = toolEvidence([pass('E3', 'E3.no-fake-secret-in-logs')])
    valid.criticalFailures = [
      {
        criterionId: 'E3',
        checkId: 'E3.no-fake-secret-in-logs',
        description: 'fake secret observed in stderr',
        evidenceLabel: 'verified-runtime',
      },
    ]
    expect(validateToolEvidence(valid)).toEqual({ ok: true, errors: [] })

    const criterionOnly = toolEvidence([])
    criterionOnly.criticalFailures = [
      {
        criterionId: 'E3',
        description: 'secret leaked',
        evidenceLabel: 'verified-runtime',
      },
    ]
    expect(validateToolEvidence(criterionOnly).ok).toBe(true)

    const unknownCriterion = toolEvidence([])
    unknownCriterion.criticalFailures = [
      { criterionId: 'ZZ', description: 'x', evidenceLabel: 'verified-runtime' },
    ]
    const unknownResult = validateToolEvidence(unknownCriterion)
    expect(unknownResult.ok).toBe(false)
    expect(unknownResult.errors.join('\n')).toMatch(/criterionId is not a known criterion/)

    const unknownCheck = toolEvidence([])
    unknownCheck.criticalFailures = [
      {
        criterionId: 'E3',
        checkId: 'E3.nope',
        description: 'x',
        evidenceLabel: 'verified-runtime',
      },
    ]
    expect(validateToolEvidence(unknownCheck).errors.join('\n')).toMatch(
      /references unknown check E3\/E3\.nope/,
    )

    const docsLabel = toolEvidence([])
    docsLabel.criticalFailures = [
      { criterionId: 'E3', description: 'x', evidenceLabel: 'docs-verified' },
    ]
    expect(validateToolEvidence(docsLabel).errors.join('\n')).toMatch(
      /must be verified-runtime or manual-observed/,
    )

    const manualCriterion = toolEvidence([])
    manualCriterion.criticalFailures = [
      {
        criterionId: 'U3',
        description: 'GUI crashed',
        evidenceLabel: 'manual-observed',
      },
    ]
    expect(validateToolEvidence(manualCriterion).ok).toBe(true)

    const manualCriterionWrongLabel = toolEvidence([])
    manualCriterionWrongLabel.criticalFailures = [
      {
        criterionId: 'U3',
        description: 'GUI crashed',
        evidenceLabel: 'verified-runtime',
      },
    ]
    expect(validateToolEvidence(manualCriterionWrongLabel).errors.join('\n')).toMatch(
      /manual-observed for manual-only criteria/,
    )

    const unverifiedLabel = toolEvidence([])
    unverifiedLabel.criticalFailures = [
      { criterionId: 'E3', description: 'x', evidenceLabel: 'unverified' },
    ]
    expect(validateToolEvidence(unverifiedLabel).ok).toBe(false)
  })
})

describe('validateManualEvidence', () => {
  it('accepts manual evidence for both tools', () => {
    const doc = manualEvidence([
      { ...pass('P1', 'P1.http-get-json'), toolId: 'ferroapi' },
      {
        ...pass('U3', 'U3.launch-open-workspace', { evidenceLabel: 'manual-observed' }),
        toolId: 'yaak',
      },
    ])
    const result = validateManualEvidence(doc)
    expect(result).toEqual({ ok: true, errors: [] })
    expect(formatValidationResult(result)).toBe('valid')
    expect(formatManualEvidenceSummary(doc)).toBe(
      'manual evidence run manual-run-1: ferroapi: pass=1 fail=0 unverified=0 na=0; criticalFailures=0; yaak: pass=1 fail=0 unverified=0 na=0; criticalFailures=0',
    )
  })

  it('allows the same check to be observed for different tools', () => {
    const doc = manualEvidence([
      { ...pass('P1', 'P1.http-get-json'), toolId: 'ferroapi' },
      { ...pass('P1', 'P1.http-get-json'), toolId: 'yaak' },
    ])
    expect(validateManualEvidence(doc).ok).toBe(true)
  })

  it('rejects duplicate observations and missing or unknown tool IDs', () => {
    const duplicate = manualEvidence([
      { ...pass('P1', 'P1.http-get-json'), toolId: 'ferroapi' },
      { ...pass('P1', 'P1.http-get-json'), toolId: 'ferroapi' },
    ])
    const duplicateResult = validateManualEvidence(duplicate)
    expect(duplicateResult.ok).toBe(false)
    expect(duplicateResult.errors.join('\n')).toMatch(
      /duplicates observation ferroapi\/P1\/P1\.http-get-json/,
    )

    const missingTool = manualEvidence([pass('P1', 'P1.http-get-json')])
    const missingResult = validateManualEvidence(missingTool)
    expect(missingResult.ok).toBe(false)
    expect(missingResult.errors.join('\n')).toMatch(/toolId must be one of ferroapi, yaak/)

    const unknownTool = manualEvidence([{ ...pass('P1', 'P1.http-get-json'), toolId: 'postman' }])
    expect(validateManualEvidence(unknownTool).ok).toBe(false)
  })

  it('rejects a top-level tool object and bad run or schema versions', () => {
    const withTool = manualEvidence([])
    withTool.tool = { id: 'ferroapi', name: 'FerroAPI', version: '0.1.0' }
    const toolResult = validateManualEvidence(withTool)
    expect(toolResult.ok).toBe(false)
    expect(toolResult.errors.join('\n')).toMatch(/\$\.tool is not allowed/)

    const badRun = manualEvidence([])
    badRun.run.startedAt = 'not-a-date'
    expect(validateManualEvidence(badRun).errors.join('\n')).toMatch(
      /startedAt must be an ISO-8601 timestamp/,
    )

    const badVersion = manualEvidence([])
    badVersion.schemaVersion = 2
    expect(validateManualEvidence(badVersion).ok).toBe(false)

    expect(validateManualEvidence(null).ok).toBe(false)
    expect(validateManualEvidence('nope').ok).toBe(false)
  })

  it('validates manual critical failures with tool IDs', () => {
    const valid = manualEvidence(
      [],
      [
        {
          toolId: 'yaak',
          criterionId: 'U3',
          checkId: 'U3.launch-open-workspace',
          description: 'window failed to render',
          evidenceLabel: 'manual-observed',
        },
      ],
    )
    expect(validateManualEvidence(valid)).toEqual({ ok: true, errors: [] })

    const missingTool = manualEvidence(
      [],
      [
        {
          criterionId: 'U3',
          description: 'window failed to render',
          evidenceLabel: 'manual-observed',
        },
      ],
    )
    expect(validateManualEvidence(missingTool).errors.join('\n')).toMatch(
      /toolId must be one of ferroapi, yaak/,
    )

    const unknownTool = manualEvidence(
      [],
      [
        {
          toolId: 'postman',
          criterionId: 'U3',
          description: 'window failed to render',
          evidenceLabel: 'manual-observed',
        },
      ],
    )
    expect(validateManualEvidence(unknownTool).ok).toBe(false)

    const wrongLabel = manualEvidence(
      [],
      [
        {
          toolId: 'yaak',
          criterionId: 'U3',
          description: 'window failed to render',
          evidenceLabel: 'verified-runtime',
        },
      ],
    )
    expect(validateManualEvidence(wrongLabel).ok).toBe(false)
  })
})

describe('format helpers', () => {
  it('formats validation results and malformed summaries safely', () => {
    expect(formatValidationResult({ ok: true, errors: [] })).toBe('valid')
    expect(formatValidationResult({ ok: false, errors: ['a', 'b'] })).toBe('invalid:\n- a\n- b')
    expect(formatValidationResult(null)).toBe('invalid validation result')
    expect(formatToolEvidenceSummary('nope')).toBe('invalid tool evidence')
    expect(formatManualEvidenceSummary(null)).toBe('invalid manual evidence')
  })
})
