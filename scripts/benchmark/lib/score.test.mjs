// @vitest-environment node
// @ts-check

import { describe, expect, it } from 'vitest'

import { MAX_REPORT_DETAIL_LENGTH, buildScoreReport, mergeToolEvidence, round2 } from './score.mjs'
import { compareToolScores, computeToolScore, listChecks, scoreMetricValue } from './rubric.mjs'

/** @typedef {import('./evidence-schema.mjs').ToolEvidence} ToolEvidence */
/** @typedef {import('./evidence-schema.mjs').ManualEvidence} ManualEvidence */
/** @typedef {import('./evidence-schema.mjs').Observation} Observation */
/** @typedef {import('./evidence-schema.mjs').CriticalFailure} CriticalFailure */
/** @typedef {import('./evidence-schema.mjs').ToolId} ToolId */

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
      binarySha256: 'b'.repeat(64),
      ...(toolId === 'yaak'
        ? {
            installer: {
              sourceUrl:
                'https://github.com/mountain-loop/yaak/releases/download/v2026.9.1/Yaak_2026.9.1_x64-setup.exe',
              sha256: 'c'.repeat(64),
              sizeBytes: 123,
            },
          }
        : {}),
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
 * @param {import('./evidence-schema.mjs').EvidenceLabel} [evidenceLabel]
 * @returns {Observation}
 */
function binaryObservation(
  criterionId,
  checkId,
  status = 'pass',
  detail = `${criterionId}/${checkId} verified`,
  evidenceLabel = status === 'pass' || status === 'fail' ? 'verified-runtime' : status,
) {
  return { criterionId, checkId, status, evidenceLabel, detail }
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
    /** @type {import('./evidence-schema.mjs').EvidenceLabel} */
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
        binaryObservation(
          check.criterionId,
          check.checkId,
          status,
          `${check.checkId} ${status}`,
          label,
        ),
      )
    }
  }
  return observations
}

/**
 * @param {Observation[]} observations
 * @param {string} criterionId
 * @param {string} checkId
 * @param {'pass' | 'fail'} status
 * @returns {Observation[]}
 */
function withCheckStatus(observations, criterionId, checkId, status) {
  return observations.map((observation) =>
    observation.criterionId === criterionId && observation.checkId === checkId
      ? { ...observation, status }
      : observation,
  )
}

describe('round2', () => {
  it('rounds display values to two decimals and preserves null', () => {
    expect(round2(1.666666)).toBe(1.67)
    expect(round2(2.5)).toBe(2.5)
    expect(round2(0)).toBe(0)
    expect(round2(null)).toBeNull()
  })
})

describe('mergeToolEvidence', () => {
  it('merges manual observations and failures for the selected tool and strips toolId', () => {
    const base = makeEvidence(
      'ferroapi',
      [binaryObservation('P1', 'P1.http-get-json')],
      [{ criterionId: 'E3', description: 'runtime failure', evidenceLabel: 'verified-runtime' }],
    )
    /** @type {ManualEvidence} */
    const manual = {
      schemaVersion: 1,
      run: makeRun('manual-run-1'),
      observations: [
        {
          toolId: 'ferroapi',
          criterionId: 'U3',
          checkId: 'U3.launch-open-workspace',
          status: 'pass',
          evidenceLabel: 'manual-observed',
          detail: 'opened existing workspace',
        },
        {
          toolId: 'yaak',
          criterionId: 'U3',
          checkId: 'U3.launch-open-workspace',
          status: 'pass',
          evidenceLabel: 'manual-observed',
          detail: 'yaak opened workspace',
        },
      ],
      criticalFailures: [
        {
          toolId: 'ferroapi',
          criterionId: 'U4',
          checkId: 'U4.themes',
          description: 'theme missing',
          evidenceLabel: 'manual-observed',
        },
        {
          toolId: 'yaak',
          criterionId: 'U4',
          checkId: 'U4.themes',
          description: 'yaak theme missing',
          evidenceLabel: 'manual-observed',
        },
      ],
    }

    const merged = mergeToolEvidence(base, manual, 'ferroapi')
    expect(merged.observations).toHaveLength(2)
    const manualObservation = merged.observations[1]
    expect(manualObservation.criterionId).toBe('U3')
    expect(manualObservation.checkId).toBe('U3.launch-open-workspace')
    expect('toolId' in manualObservation).toBe(false)
    expect(merged.criticalFailures).toHaveLength(2)
    expect(merged.criticalFailures[1].criterionId).toBe('U4')
    expect('toolId' in merged.criticalFailures[1]).toBe(false)
    // Input evidence must not be mutated.
    expect(base.observations).toHaveLength(1)
    expect(base.criticalFailures).toHaveLength(1)

    const mergedYaak = mergeToolEvidence(makeEvidence('yaak', []), manual, 'yaak')
    expect(mergedYaak.observations).toHaveLength(1)
    expect(mergedYaak.observations[0].detail).toBe('yaak opened workspace')
    expect(mergedYaak.criticalFailures[0].description).toBe('yaak theme missing')
  })

  it('validates inputs and rejects duplicate observations and failures', () => {
    const base = makeEvidence(
      'ferroapi',
      [binaryObservation('P1', 'P1.http-get-json')],
      [{ criterionId: 'E3', description: 'runtime failure', evidenceLabel: 'verified-runtime' }],
    )
    const duplicateObs = /** @type {ManualEvidence} */ ({
      schemaVersion: 1,
      run: makeRun('manual-1'),
      observations: [
        {
          toolId: 'ferroapi',
          criterionId: 'P1',
          checkId: 'P1.http-get-json',
          status: 'pass',
          evidenceLabel: 'verified-runtime',
          detail: 'duplicate',
        },
      ],
      criticalFailures: [],
    })
    expect(() => mergeToolEvidence(base, duplicateObs, 'ferroapi')).toThrow(/Duplicate observation/)

    const duplicateFailure = /** @type {ManualEvidence} */ ({
      schemaVersion: 1,
      run: makeRun('manual-2'),
      observations: [],
      criticalFailures: [
        {
          toolId: 'ferroapi',
          criterionId: 'E3',
          description: 'runtime failure',
          evidenceLabel: 'verified-runtime',
        },
      ],
    })
    expect(() => mergeToolEvidence(base, duplicateFailure, 'ferroapi')).toThrow(
      /Duplicate critical failure/,
    )

    const invalidManual = /** @type {any} */ ({
      schemaVersion: 1,
      run: makeRun('manual-3'),
      observations: [
        {
          toolId: 'ferroapi',
          criterionId: 'P1',
          checkId: 'P1.http-get-json',
          status: 'pass',
          evidenceLabel: 'verified-runtime',
          detail: 'ok',
        },
      ],
      criticalFailures: [],
    })
    invalidManual.observations[0].extra = true
    expect(() => mergeToolEvidence(base, invalidManual, 'ferroapi')).toThrow(
      /Invalid manual evidence/,
    )

    const invalidTool = { ...base, schemaVersion: 2 }
    expect(() =>
      mergeToolEvidence(/** @type {any} */ (invalidTool), undefined, 'ferroapi'),
    ).toThrow(/Invalid ferroapi evidence/)
    expect(() => mergeToolEvidence(base, undefined, /** @type {any} */ ('/unknown'))).toThrow(
      /Unknown tool id/,
    )
    const wrongToolBase = makeEvidence('yaak', [])
    expect(() => mergeToolEvidence(wrongToolBase, undefined, 'ferroapi')).toThrow(
      /Tool evidence id mismatch/,
    )
  })
})

describe('buildScoreReport', () => {
  it('computes scores, comparison, breakdowns and evidence gaps from partial evidence', () => {
    const ferroObservations = [
      binaryObservation('P1', 'P1.http-get-json'),
      binaryObservation('P2', 'P2.countries-list'),
      binaryObservation('P1', 'P1.http-post-json', 'unverified', 'not run yet', 'unverified'),
      binaryObservation('P1', 'P1.http-put-text', 'na', 'not applicable', 'na'),
      binaryObservation('E2', 'E2.no-account-cloud-required', 'pass', 'x'.repeat(700)),
    ]
    const yaakObservations = [binaryObservation('P1', 'P1.http-get-json')]
    const ferro = makeEvidence('ferroapi', ferroObservations)
    const yaak = makeEvidence('yaak', yaakObservations)

    const report = buildScoreReport({
      ferroEvidence: ferro,
      yaakEvidence: yaak,
      comparisonLabel: 'FerroAPI vs Yaak',
    })

    const expectedFerroScore = computeToolScore(ferroObservations, [])
    const expectedYaakScore = computeToolScore(yaakObservations, [])
    expect(report.comparisonLabel).toBe('FerroAPI vs Yaak')
    expect(report.reportVersion).toBe(1)
    expect(report.tools.ferroapi.id).toBe('ferroapi')
    expect(report.tools.ferroapi.name).toBe('FerroAPI')
    expect(report.tools.ferroapi.version).toBe('0.1.0')
    expect(report.tools.ferroapi.commit).toBe('abcdef1')
    expect(report.tools.ferroapi.binarySha256).toBe('b'.repeat(64))
    expect(report.tools.ferroapi.installer).toBeNull()
    expect(report.tools.ferroapi.run.id).toBe('ferroapi-run-1')
    expect(report.tools.yaak.installer).toEqual({
      sourceUrl:
        'https://github.com/mountain-loop/yaak/releases/download/v2026.9.1/Yaak_2026.9.1_x64-setup.exe',
      sha256: 'c'.repeat(64),
      sizeBytes: 123,
    })
    expect(report.tools.yaak.run.id).toBe('yaak-run-1')

    expect(report.scores.ferroapi.earned).toBeCloseTo(expectedFerroScore.earned, 12)
    expect(report.scores.yaak.earned).toBeCloseTo(expectedYaakScore.earned, 12)
    expect(report.scores.ferroapi.display.earned).toBe(round2(expectedFerroScore.earned))
    expect(report.scores.ferroapi.display.earned).toBe(1.85)
    expect(report.scores.yaak.display.earned).toBe(0.44)
    expect(report.points.ferro).toBeCloseTo(expectedFerroScore.earned, 12)
    expect(report.points.yaak).toBeCloseTo(expectedYaakScore.earned, 12)
    expect(report.points.display.ferro).toBe(1.85)
    expect(report.points.display.yaak).toBe(0.44)
    expect(report.points.display.gap).toBe(1.42)
    expect(report.points.gap).toBeCloseTo(expectedFerroScore.earned - expectedYaakScore.earned, 12)

    const expectedComparison = compareToolScores(expectedFerroScore, expectedYaakScore)
    expect(report.comparison.verdict).toBe(expectedComparison.verdict)
    expect(report.comparison.leader).toBe(expectedComparison.leader)
    expect(report.comparison.leaderTool).toBe(
      expectedComparison.leader === 'a'
        ? 'ferroapi'
        : expectedComparison.leader === 'b'
          ? 'yaak'
          : null,
    )
    expect(report.comparison.difference).toBeCloseTo(expectedComparison.difference, 12)
    expect(report.comparison.overlap).toBe(expectedComparison.overlap)
    expect(report.comparison.reason).toBe(expectedComparison.reason)
    expect(report.comparison.display.difference).toBe(round2(expectedComparison.difference))

    expect(report.areas).toHaveLength(5)
    expect(report.areas.map((area) => area.areaId)).toEqual(['A', 'B', 'C', 'D', 'E'])
    expect(report.criteria).toHaveLength(20)
    expect(report.criteria.flatMap((criterion) => criterion.checks)).toHaveLength(146)

    const p1 = report.criteria.find((criterion) => criterion.criterionId === 'P1')
    expect(p1).toBeDefined()
    if (!p1) throw new Error('P1 not found')
    expect(p1.ferro.pointsEarned).toBeCloseTo(0.4375, 12)
    expect(p1.ferro.pointsPossible).toBe(7)
    expect(p1.ferro.verifiedPoints).toBeCloseTo(0.4375, 12)
    // One explicit unverified observation plus the 13 never-observed checks.
    expect(p1.ferro.unverifiedPoints).toBeCloseTo(6.125, 12)
    expect(p1.ferro.naPoints).toBeCloseTo(0.4375, 12)
    expect(p1.yaak.pointsEarned).toBeCloseTo(0.4375, 12)
    expect(p1.gapPoints).toBe(0)
    expect(p1.relation).toBe('tie')
    const getJson = p1.checks.find(
      (/** @type {any} */ check) => check.checkId === 'P1.http-get-json',
    )
    expect(getJson.ferro.status).toBe('pass')
    expect(getJson.ferro.pointsEarned).toBeCloseTo(0.4375, 12)
    expect(getJson.ferro.evidenceLabel).toBe('verified-runtime')
    expect(getJson.yaak.status).toBe('pass')
    const postJson = p1.checks.find(
      (/** @type {any} */ check) => check.checkId === 'P1.http-post-json',
    )
    expect(postJson.ferro.status).toBe('unverified')
    expect(postJson.yaak.status).toBe('missing')
    expect(postJson.yaak.detail).toBeNull()
    expect(postJson.yaak.pointsEarned).toBe(0)

    const e2Criterion = report.criteria.find((criterion) => criterion.criterionId === 'E2')
    expect(e2Criterion).toBeDefined()
    if (!e2Criterion) throw new Error('E2 not found')
    const longCheck = e2Criterion.checks.find(
      (/** @type {any} */ check) => check.checkId === 'E2.no-account-cloud-required',
    )
    expect(longCheck.ferro.detailTruncated).toBe(true)
    expect(longCheck.ferro.detail.length).toBeLessThanOrEqual(MAX_REPORT_DETAIL_LENGTH)
    expect(longCheck.ferro.detail.endsWith('…')).toBe(true)

    expect(report.checkStatusCounts.ferroapi.total).toBe(146)
    expect(report.checkStatusCounts.ferroapi.pass).toBe(3)
    expect(report.checkStatusCounts.ferroapi.unverified).toBe(1)
    expect(report.checkStatusCounts.ferroapi.na).toBe(1)
    expect(report.checkStatusCounts.ferroapi.missing).toBe(141)
    expect(report.checkStatusCounts.yaak.pass).toBe(1)
    expect(report.checkStatusCounts.yaak.missing).toBe(145)

    const ferroGaps = report.evidenceGaps.filter((gap) => gap.toolId === 'ferroapi')
    expect(ferroGaps).toHaveLength(143)
    expect(
      ferroGaps.some((gap) => gap.gapType === 'unverified' && gap.checkId === 'P1.http-post-json'),
    ).toBe(true)
    expect(
      ferroGaps.some((gap) => gap.gapType === 'na' && gap.checkId === 'P1.http-put-text'),
    ).toBe(true)
    expect(
      ferroGaps.some((gap) => gap.gapType === 'missing' && gap.checkId === 'P1.http-delete-none'),
    ).toBe(true)
    const yaakGaps = report.evidenceGaps.filter((gap) => gap.toolId === 'yaak')
    expect(yaakGaps).toHaveLength(145)
    expect(yaakGaps.some((gap) => gap.checkId === 'P1.http-get-json')).toBe(false)
    expect(report.criticalFailures).toEqual([])
  })

  it('merges manual observations and critical failures from both tools', () => {
    const ferro = makeEvidence('ferroapi', [binaryObservation('P1', 'P1.http-get-json')])
    const yaak = makeEvidence('yaak', [binaryObservation('P1', 'P1.http-get-json')])
    /** @type {ManualEvidence} */
    const manual = {
      schemaVersion: 1,
      run: makeRun('manual-run'),
      observations: [
        {
          toolId: 'ferroapi',
          criterionId: 'U3',
          checkId: 'U3.launch-open-workspace',
          status: 'pass',
          evidenceLabel: 'manual-observed',
          detail: 'manual pass',
        },
        {
          toolId: 'yaak',
          criterionId: 'U3',
          checkId: 'U3.launch-open-workspace',
          status: 'fail',
          evidenceLabel: 'manual-observed',
          detail: 'manual fail',
        },
      ],
      criticalFailures: [
        {
          toolId: 'yaak',
          criterionId: 'U4',
          checkId: 'U4.themes',
          description: 'no themes',
          evidenceLabel: 'manual-observed',
        },
      ],
    }

    const report = buildScoreReport({
      ferroEvidence: ferro,
      yaakEvidence: yaak,
      manualEvidence: manual,
    })
    expect(report.manualEvidence).toEqual({
      present: true,
      runId: 'manual-run',
      observations: { ferroapi: 1, yaak: 1 },
      criticalFailures: { ferroapi: 0, yaak: 1 },
    })
    const u3 = report.criteria.find((criterion) => criterion.criterionId === 'U3')
    expect(u3).toBeDefined()
    if (!u3) throw new Error('U3 not found')
    expect(u3.ferro.pointsEarned).toBeGreaterThan(0)
    expect(u3.yaak.pointsEarned).toBe(0)
    const u4 = report.criteria.find((criterion) => criterion.criterionId === 'U4')
    expect(u4).toBeDefined()
    if (!u4) throw new Error('U4 not found')
    expect(u4.yaak.criticalZeroed).toBe(true)
    expect(u4.yaak.pointsEarned).toBe(0)
    expect(report.scores.yaak.criticalZeroedCriteria).toContain('U4')
    expect(report.criticalFailures).toEqual([
      {
        toolId: 'yaak',
        criterionId: 'U4',
        checkId: 'U4.themes',
        description: 'no themes',
        evidenceLabel: 'manual-observed',
      },
    ])
    expect(
      report.evidenceGaps.some(
        (gap) =>
          gap.toolId === 'ferroapi' &&
          gap.criterionId === 'U3' &&
          gap.checkId === 'U3.launch-open-workspace',
      ),
    ).toBe(false)
  })

  it('rejects invalid evidence before scoring', () => {
    const goodFerro = makeEvidence('ferroapi', [])
    const goodYaak = makeEvidence('yaak', [])
    expect(() =>
      buildScoreReport({
        ferroEvidence: /** @type {any} */ ({ ...goodFerro, schemaVersion: 9 }),
        yaakEvidence: goodYaak,
      }),
    ).toThrow(/Invalid ferroapi evidence/)
    expect(() =>
      buildScoreReport({
        ferroEvidence: goodYaak,
        yaakEvidence: goodFerro,
      }),
    ).toThrow(/Expected ferroapi evidence/)
    expect(() =>
      buildScoreReport({
        ferroEvidence: /** @type {any} */ ({}),
        yaakEvidence: goodYaak,
      }),
    ).toThrow(/Invalid ferroapi evidence/)
    expect(() =>
      buildScoreReport({
        ferroEvidence: goodFerro,
        yaakEvidence: goodYaak,
        manualEvidence: /** @type {any} */ ({ schemaVersion: 1 }),
      }),
    ).toThrow(/Invalid manual evidence/)
  })
})

describe('comparison verdict scenarios through buildScoreReport', () => {
  it('reports a fully verified tie', () => {
    const ferro = makeEvidence('ferroapi', allCheckObservations('pass'))
    const yaak = makeEvidence('yaak', allCheckObservations('pass'))
    const report = buildScoreReport({ ferroEvidence: ferro, yaakEvidence: yaak })
    expect(report.scores.ferroapi.fullyVerified).toBe(true)
    expect(report.scores.yaak.fullyVerified).toBe(true)
    expect(report.points.ferro).toBeCloseTo(100, 9)
    expect(report.points.yaak).toBeCloseTo(100, 9)
    expect(report.comparison.verdict).toBe('tie')
    expect(report.comparison.leader).toBeNull()
    expect(report.comparison.leaderTool).toBeNull()
    expect(report.evidenceGaps).toEqual([])
  })

  it('reports a clear FerroAPI lead when Yaak fails every check', () => {
    const ferro = makeEvidence('ferroapi', allCheckObservations('pass'))
    const yaak = makeEvidence('yaak', allCheckObservations('fail'))
    const report = buildScoreReport({ ferroEvidence: ferro, yaakEvidence: yaak })
    expect(report.points.ferro).toBeCloseTo(100, 9)
    expect(report.points.yaak).toBeCloseTo(0, 9)
    expect(report.comparison.verdict).toBe('clear')
    expect(report.comparison.leader).toBe('a')
    expect(report.comparison.leaderTool).toBe('ferroapi')
  })

  it('reports a modest lead when the verified difference is between 2 and 5 points', () => {
    const ferro = makeEvidence('ferroapi', allCheckObservations('pass'))
    let yaakObservations = allCheckObservations('pass')
    for (const checkId of [
      'C1.non-interactive-single-request',
      'C1.folder-batch-run',
      'C1.machine-readable-output',
    ]) {
      yaakObservations = withCheckStatus(yaakObservations, 'C1', checkId, 'fail')
    }
    const yaak = makeEvidence('yaak', yaakObservations)
    const report = buildScoreReport({ ferroEvidence: ferro, yaakEvidence: yaak })
    expect(report.scores.yaak.fullyVerified).toBe(true)
    expect(report.points.gap).toBeCloseTo(3, 9)
    expect(report.comparison.verdict).toBe('modest')
    expect(report.comparison.leaderTool).toBe('ferroapi')
  })

  it('reports a narrow lead from disjoint partial ranges', () => {
    const ferroObservations = listChecks('P1')
      .slice(0, 8)
      .map((check) => binaryObservation(check.criterionId, check.checkId))
    const yaakObservations = allCheckObservations('fail').map((observation) => {
      const p1Index = listChecks('P1').findIndex((check) => check.checkId === observation.checkId)
      return p1Index >= 0 && p1Index < 7
        ? { ...observation, status: /** @type {'pass'} */ ('pass') }
        : observation
    })
    const report = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', ferroObservations),
      yaakEvidence: makeEvidence('yaak', yaakObservations),
    })
    expect(report.scores.ferroapi.fullyVerified).toBe(false)
    expect(report.scores.yaak.fullyVerified).toBe(true)
    expect(report.points.ferro).toBeCloseTo(3.5, 9)
    expect(report.points.yaak).toBeCloseTo(3.0625, 9)
    expect(report.comparison.overlap).toBe(false)
    expect(report.comparison.separation).toBeCloseTo(0.4375, 9)
    expect(report.comparison.verdict).toBe('narrow')
    expect(report.comparison.leaderTool).toBe('ferroapi')
  })

  it('reports inconclusive when ranges overlap or verified weight is zero', () => {
    const ferroObservations = [binaryObservation('P1', 'P1.http-get-json')]
    const yaakObservations = allCheckObservations('fail').map((observation) => {
      const p1Index = listChecks('P1').findIndex((check) => check.checkId === observation.checkId)
      return p1Index >= 0 && p1Index < 2
        ? { ...observation, status: /** @type {'pass'} */ ('pass') }
        : observation
    })
    const overlapping = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', ferroObservations),
      yaakEvidence: makeEvidence('yaak', yaakObservations),
    })
    expect(overlapping.comparison.overlap).toBe(true)
    expect(overlapping.comparison.verdict).toBe('inconclusive')
    expect(overlapping.comparison.leader).toBeNull()
    expect(overlapping.comparison.leaderTool).toBeNull()

    const empty = buildScoreReport({
      ferroEvidence: makeEvidence('ferroapi', []),
      yaakEvidence: makeEvidence('yaak', allCheckObservations('fail')),
    })
    expect(empty.scores.ferroapi.provisionalNormalized).toBeNull()
    expect(empty.comparison.verdict).toBe('inconclusive')
    expect(empty.comparison.leaderTool).toBeNull()
  })
})
