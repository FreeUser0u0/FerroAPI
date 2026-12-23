#!/usr/bin/env node
// @ts-check
// CLI that validates both tools' evidence, merges optional manual evidence,
// writes the score report, and optionally writes the gap backlog and a
// concise Markdown summary. All outputs must be outside the repository.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { buildGapBacklog, PRIORITY_ORDER } from './lib/gap-backlog.mjs'
import { buildScoreReport } from './lib/score.mjs'
import { assertOutputOutsideRepo, writeFileAtomic, writeJsonAtomic } from './lib/yaak-pin.mjs'

export const HELP_TEXT = `Usage: node scripts/benchmark/run-report.mjs --ferro <path> --yaak <path> --out <path> [options]

Builds the FerroAPI Step 3 score report from schema-validated tool evidence.

Required:
  --ferro <path>      FerroAPI ToolEvidence JSON file
  --yaak <path>       Yaak ToolEvidence JSON file
  --out <path>        Output score report JSON path (must be outside the repository)

Optional:
  --manual <path>     ManualEvidence JSON file (manual-observed checks/failures)
  --backlog <path>    Output ranked gap backlog JSON path (outside the repository)
  --markdown <path>   Output concise Markdown summary path (outside the repository)
  -h, --help          Show this help text

Exit codes:
  0  Report written successfully (even if evidence contains failed/unverified checks)
  1  Unexpected/catastrophic failure while writing outputs
  2  Usage error, unreadable input, invalid JSON/schema, or output path inside the repository

Examples:
  node scripts/benchmark/run-report.mjs --ferro "C:\\bench\\ferro.json" --yaak "C:\\bench\\yaak.json" --manual "C:\\bench\\manual.json" --out "C:\\bench\\report.json" --backlog "C:\\bench\\backlog.json" --markdown "C:\\bench\\summary.md"
`

/**
 * @typedef {object} RunReportArgs
 * @property {'run'} kind
 * @property {string} ferro
 * @property {string} yaak
 * @property {string | null} manual
 * @property {string} out
 * @property {string | null} backlog
 * @property {string | null} markdown
 */

/**
 * @typedef {{ kind: 'help' }} HelpArgs
 */

class ReportUsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'ReportUsageError'
  }
}

/**
 * @param {number | null | undefined} value
 * @returns {string}
 */
function fmt2(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : 'n/a'
}

/**
 * Escape a value for a Markdown table cell and bound its length.
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function mdCell(value, maxLength = 180) {
  const raw = value === null || value === undefined ? '' : String(value)
  const normalized = raw.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
  if (normalized.length <= maxLength) {
    return normalized
  }
  return `${normalized.slice(0, maxLength - 1)}…`
}

/**
 * @param {string[]} argv
 * @returns {RunReportArgs | HelpArgs}
 */
export function parseReportArgs(argv) {
  /** @type {{ ferro: string | null, yaak: string | null, manual: string | null, out: string | null, backlog: string | null, markdown: string | null }} */
  const values = {
    ferro: null,
    yaak: null,
    manual: null,
    out: null,
    backlog: null,
    markdown: null,
  }
  /** @type {Set<string>} */
  const seen = new Set()
  const valueFlags = new Set(['ferro', 'yaak', 'manual', 'out', 'backlog', 'markdown'])

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' }
    }
    if (!arg.startsWith('--')) {
      throw new ReportUsageError(`Unexpected argument: ${arg}`)
    }
    const equalsIndex = arg.indexOf('=')
    const flagName = equalsIndex >= 0 ? arg.slice(2, equalsIndex) : arg.slice(2)
    if (!valueFlags.has(flagName)) {
      throw new ReportUsageError(`Unknown option: --${flagName}`)
    }
    if (seen.has(flagName)) {
      throw new ReportUsageError(`Option --${flagName} was provided more than once`)
    }
    seen.add(flagName)
    let value
    if (equalsIndex >= 0) {
      value = arg.slice(equalsIndex + 1)
    } else {
      value = argv[index + 1]
      index += 1
    }
    if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) {
      throw new ReportUsageError(`Option --${flagName} requires a value`)
    }
    // @ts-ignore - flagName is one of the known value flags.
    values[flagName] = value
  }

  for (const required of ['ferro', 'yaak', 'out']) {
    // @ts-ignore - known required flags.
    if (!values[required]) {
      throw new ReportUsageError(`Missing required option --${required}`)
    }
  }
  return {
    kind: 'run',
    ferro: /** @type {string} */ (values.ferro),
    yaak: /** @type {string} */ (values.yaak),
    manual: values.manual,
    out: /** @type {string} */ (values.out),
    backlog: values.backlog,
    markdown: values.markdown,
  }
}

/**
 * @param {string} filePath
 * @param {string} label
 * @returns {Promise<unknown>}
 */
async function loadJson(filePath, label) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ReportUsageError(`Could not read ${label} file "${filePath}": ${detail}`)
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ReportUsageError(`Invalid JSON in ${label} file "${filePath}": ${detail}`)
  }
}

/**
 * @param {string} option
 * @param {string} value
 * @returns {string}
 */
function guardOutput(option, value) {
  try {
    return assertOutputOutsideRepo(value)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ReportUsageError(`Invalid ${option} path: ${detail}`)
  }
}

/**
 * Render a concise Markdown summary.
 * @param {ReturnType<typeof buildScoreReport>} report
 * @param {ReturnType<typeof buildGapBacklog>} backlog
 * @returns {string}
 */
export function renderMarkdown(report, backlog) {
  const lines = []
  const label = report.comparisonLabel ?? 'FerroAPI vs Yaak'
  const ferro = report.tools.ferroapi
  const yaak = report.tools.yaak
  lines.push('# FerroAPI Step 3 Benchmark Score Report')
  lines.push('')
  lines.push(`Comparison: ${mdCell(label, 200)}`)
  lines.push('')
  lines.push('## Tools')
  lines.push('')
  lines.push('| Tool | Version | Commit | Run |')
  lines.push('| --- | --- | --- | --- |')
  lines.push(
    `| ${mdCell(ferro.name)} (\`${ferro.id}\`) | ${mdCell(ferro.version)} | ${mdCell(ferro.commit ?? 'n/a')} | ${mdCell(ferro.run.id)} |`,
  )
  lines.push(
    `| ${mdCell(yaak.name)} (\`${yaak.id}\`) | ${mdCell(yaak.version)} | ${mdCell(yaak.commit ?? 'n/a')} | ${mdCell(yaak.run.id)} |`,
  )
  lines.push('')
  lines.push('## Scores')
  lines.push('')
  lines.push(
    '| Tool | Earned | Possible | Verified | Unverified | NA | Normalized | Fully verified |',
  )
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |')
  for (const toolId of /** @type {const} */ (['ferroapi', 'yaak'])) {
    const score = report.scores[toolId]
    const summary = report.tools[toolId]
    lines.push(
      `| ${mdCell(summary.name)} | ${fmt2(score.display.earned)} | ${fmt2(score.display.possible)} | ${fmt2(score.display.verifiedWeight)} | ${fmt2(score.display.unverifiedWeight)} | ${fmt2(score.display.naWeight)} | ${fmt2(score.display.provisionalNormalized)} | ${score.fullyVerified ? 'yes' : 'no'} |`,
    )
  }
  lines.push('')
  const leaderName =
    report.comparison.leaderTool === 'ferroapi'
      ? ferro.name
      : report.comparison.leaderTool === 'yaak'
        ? yaak.name
        : 'none'
  lines.push(
    `- Verdict: **${report.comparison.verdict}** (leader: ${mdCell(leaderName)}; difference ${fmt2(report.comparison.display.difference)} points; separation ${fmt2(report.comparison.display.separation)})`,
  )
  lines.push(`- Reason: ${mdCell(report.comparison.reason, 300)}`)
  lines.push(
    `- Point gap (FerroAPI - Yaak): ${fmt2(report.points.display.gap)} raw points (FerroAPI ${fmt2(report.points.display.ferro)}, Yaak ${fmt2(report.points.display.yaak)})`,
  )
  lines.push(
    `- Manual evidence: ${report.manualEvidence.present ? `yes (run ${mdCell(report.manualEvidence.runId ?? 'n/a')})` : 'no'}`,
  )
  lines.push('')
  lines.push('## Areas')
  lines.push('')
  lines.push(
    '| Area | FerroAPI earned / possible | Yaak earned / possible | Gap (FerroAPI - Yaak) | Relation |',
  )
  lines.push('| --- | ---: | ---: | ---: | --- |')
  for (const area of report.areas) {
    lines.push(
      `| ${mdCell(area.areaName)} (${area.areaId}) | ${fmt2(area.ferro.display.pointsEarned)} / ${fmt2(area.ferro.display.pointsPossible)} | ${fmt2(area.yaak.display.pointsEarned)} / ${fmt2(area.yaak.display.pointsPossible)} | ${fmt2(area.display.gapPoints)} | ${area.relation} |`,
    )
  }
  lines.push('')
  lines.push('## Check Status Counts')
  lines.push('')
  lines.push('| Tool | Pass | Fail | Unverified | NA | Missing | Total |')
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
  for (const toolId of /** @type {const} */ (['ferroapi', 'yaak'])) {
    const counts = report.checkStatusCounts[toolId]
    lines.push(
      `| ${mdCell(report.tools[toolId].name)} | ${counts.pass} | ${counts.fail} | ${counts.unverified} | ${counts.na} | ${counts.missing} | ${counts.total} |`,
    )
  }
  lines.push('')
  lines.push(`## Gap Backlog (${backlog.length} entries)`)
  lines.push('')
  if (backlog.length === 0) {
    lines.push('No criteria where FerroAPI trails or ties Yaak.')
  } else {
    lines.push('| Rank | ID | Criterion | Priority | FerroAPI | Yaak | Gap | Effort | Action |')
    lines.push('| ---: | --- | --- | --- | ---: | ---: | ---: | --- | --- |')
    for (const entry of backlog.slice(0, 15)) {
      lines.push(
        `| ${entry.rank} | ${entry.id} | ${mdCell(entry.criterionId)} — ${mdCell(entry.criterionName)} | ${entry.priorityClass} | ${fmt2(entry.ferroPoints)} | ${fmt2(entry.yaakPoints)} | ${fmt2(entry.gapPoints)} | ${entry.effort} | ${mdCell(entry.action)} |`,
      )
    }
    if (backlog.length > 15) {
      lines.push('')
      lines.push(`…and ${backlog.length - 15} more entries in the backlog JSON.`)
    }
  }
  if (report.criticalFailures.length > 0) {
    lines.push('')
    lines.push('## Critical Failures')
    lines.push('')
    for (const failure of report.criticalFailures) {
      lines.push(
        `- ${failure.toolId} ${failure.criterionId}${failure.checkId ? `/${failure.checkId}` : ''}: ${mdCell(failure.description, 300)}`,
      )
    }
  }
  lines.push('')
  return `${lines.join('\n')}\n`
}

/**
 * @param {RunReportArgs} args
 * @param {{ log?: (message: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function runReport(args, options = {}) {
  const log = options.log ?? ((message) => console.log(message))
  const outPath = guardOutput('--out', args.out)
  const backlogPath = args.backlog ? guardOutput('--backlog', args.backlog) : null
  const markdownPath = args.markdown ? guardOutput('--markdown', args.markdown) : null
  const outputPaths = [outPath, backlogPath, markdownPath].filter(
    (/** @type {string | null} */ entry) => entry !== null,
  )
  const normalizedOutputs = outputPaths.map((entry) => entry.toLowerCase())
  if (new Set(normalizedOutputs).size !== normalizedOutputs.length) {
    throw new ReportUsageError('--out, --backlog and --markdown must point to different files')
  }

  const ferroRaw = await loadJson(args.ferro, '--ferro')
  const yaakRaw = await loadJson(args.yaak, '--yaak')
  const manualRaw = args.manual ? await loadJson(args.manual, '--manual') : null

  let report
  try {
    report = buildScoreReport({
      ferroEvidence: /** @type {any} */ (ferroRaw),
      yaakEvidence: /** @type {any} */ (yaakRaw),
      manualEvidence: /** @type {any} */ (manualRaw),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ReportUsageError(`Evidence validation/scoring failed: ${detail}`)
  }
  const backlog = buildGapBacklog(report)
  const markdown = markdownPath ? renderMarkdown(report, backlog) : null

  try {
    await writeJsonAtomic(outPath, report)
    if (backlogPath) {
      await writeJsonAtomic(backlogPath, backlog)
    }
    if (markdownPath && markdown !== null) {
      await writeFileAtomic(markdownPath, markdown)
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to write report outputs: ${detail}`)
  }

  const priorityCounts = Object.fromEntries(
    Object.keys(PRIORITY_ORDER).map((priority) => [
      priority,
      backlog.filter((entry) => entry.priorityClass === priority).length,
    ]),
  )
  const leaderName =
    report.comparison.leaderTool === 'ferroapi'
      ? report.tools.ferroapi.name
      : report.comparison.leaderTool === 'yaak'
        ? report.tools.yaak.name
        : 'none'
  log(
    `FerroAPI: ${fmt2(report.points.display.ferro)} / ${fmt2(report.scores.ferroapi.display.possible)} points (verified ${fmt2(report.scores.ferroapi.display.verifiedWeight)}/${fmt2(report.scores.ferroapi.display.possible)}, fully verified=${report.scores.ferroapi.fullyVerified})`,
  )
  log(
    `Yaak: ${fmt2(report.points.display.yaak)} / ${fmt2(report.scores.yaak.display.possible)} points (verified ${fmt2(report.scores.yaak.display.verifiedWeight)}/${fmt2(report.scores.yaak.display.possible)}, fully verified=${report.scores.yaak.fullyVerified})`,
  )
  log(
    `Verdict: ${report.comparison.verdict} (leader: ${leaderName}; difference ${fmt2(report.comparison.display.difference)}; separation ${fmt2(report.comparison.display.separation)})`,
  )
  log(
    `Point gap (FerroAPI - Yaak): ${fmt2(report.points.display.gap)}; evidence gaps: ${report.evidenceGaps.length}; critical failures: ${report.criticalFailures.length}`,
  )
  log(
    `Gap backlog: ${backlog.length} entries (P0-safety=${priorityCounts['P0-safety'] ?? 0}, P1-gap=${priorityCounts['P1-gap'] ?? 0}, P2-parity=${priorityCounts['P2-parity'] ?? 0}, P3-maintain=${priorityCounts['P3-maintain'] ?? 0})`,
  )
  log(`Wrote score report: ${outPath}`)
  if (backlogPath) log(`Wrote gap backlog: ${backlogPath}`)
  if (markdownPath) log(`Wrote Markdown summary: ${markdownPath}`)
  return 0
}

/**
 * @param {string[]} argv
 * @param {{ log?: (message: string) => void, errorLog?: (message: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function main(argv, options = {}) {
  const log = options.log ?? ((message) => console.log(message))
  const errorLog = options.errorLog ?? ((message) => console.error(message))
  let parsed
  try {
    parsed = parseReportArgs(argv)
    if (parsed.kind === 'help') {
      log(HELP_TEXT)
      return 0
    }
    return await runReport(parsed, { log })
  } catch (error) {
    if (error instanceof ReportUsageError) {
      errorLog(`Error: ${error.message}`)
      errorLog('Run with --help for usage.')
      return 2
    }
    const detail = error instanceof Error ? error.message : String(error)
    errorLog(`Fatal error: ${detail}`)
    return 1
  }
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`Fatal error: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}
