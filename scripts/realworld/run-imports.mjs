#!/usr/bin/env node
// @ts-check
// Run the ignored Rust real-world corpus test against the pinned corpus and
// aggregate import/apply timings and structured results.

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { runCommand } from './lib/exec.mjs'
import { median, readJsonFile, writeJsonFile } from './lib/fs-util.mjs'
import {
  buildRuntimeManifest,
  loadManifest,
  manifestPath,
  resolveCorpusRoot,
  resolveGeneratedRoot,
  verifyCorpus,
} from './lib/manifest.mjs'
import { createTempRunRoot, removeOwnedRunRoot } from './lib/workspace.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const cargoManifest = path.join(repoRoot, 'src-tauri', 'Cargo.toml')
const testTarget = 'realworld_corpus'

/**
 * @typedef {Object} Options
 * @property {number} runs
 * @property {string | null} corpusRoot
 * @property {boolean} apply
 * @property {boolean} cleanup
 * @property {boolean} help
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
  /** @type {Options} */
  const options = {
    runs: 3,
    corpusRoot: null,
    apply: true,
    cleanup: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--no-apply') {
      options.apply = false
    } else if (arg === '--cleanup') {
      options.cleanup = true
    } else if (arg === '--corpus') {
      options.corpusRoot = requireValue(argv, ++index, '--corpus')
    } else if (arg.startsWith('--corpus=')) {
      options.corpusRoot = arg.slice('--corpus='.length)
    } else if (arg === '--runs') {
      options.runs = parseRuns(requireValue(argv, ++index, '--runs'))
    } else if (arg.startsWith('--runs=')) {
      options.runs = parseRuns(arg.slice('--runs='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

/**
 * @param {string[]} argv
 * @param {number} index
 * @param {string} flag
 * @returns {string}
 */
function requireValue(argv, index, flag) {
  const value = argv[index]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

/**
 * @param {string} raw
 * @returns {number}
 */
function parseRuns(raw) {
  const runs = Number(raw)
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) {
    throw new Error('--runs must be an integer between 1 and 10')
  }
  return runs
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/realworld/run-imports.mjs [options]',
      '',
      'Options:',
      '  --corpus <dir>  Corpus root (default: manifest.defaultCorpusRoot)',
      '  --runs <n>      Number of measured runs, 1-10 (default: 3)',
      '  --no-apply      Parse only; skip temp-workspace apply checks',
      '  --cleanup       Remove the harness-owned temp run root after printing results',
      '  --help, -h      Show this help',
      '',
    ].join('\n'),
  )
}

/**
 * @param {string} text
 * @param {number} [limit]
 * @returns {string}
 */
function tail(text, limit = 4000) {
  return text.length <= limit ? text : text.slice(text.length - limit)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return 0
  }

  const manifest = await loadManifest(repoRoot)
  const corpusRoot = resolveCorpusRoot(manifest, repoRoot, options.corpusRoot)
  const generatedRoot = resolveGeneratedRoot(repoRoot, manifest)
  const verification = await verifyCorpus({ manifest, repoRoot, corpusRoot })
  const runRoot = await createTempRunRoot('imports')
  const runtimeManifestPath = path.join(runRoot, 'runtime-manifest.json')
  const runtimeManifest = buildRuntimeManifest({
    manifest,
    repoRoot,
    corpusRoot,
    runs: options.runs,
  })
  await writeJsonFile(runtimeManifestPath, runtimeManifest)

  const cargo = process.env.CARGO ?? 'cargo'
  const cargoArgs = [
    'test',
    '--manifest-path',
    cargoManifest,
    '--test',
    testTarget,
    '--',
    '--ignored',
    '--nocapture',
  ]

  /** @type {Array<any>} */
  const runDetails = []
  for (let index = 1; index <= options.runs; index += 1) {
    const resultsPath = path.join(runRoot, `results-${index}.json`)
    const commandResult = await runCommand(cargo, cargoArgs, {
      cwd: repoRoot,
      env: {
        ...process.env,
        FERRO_REALWORLD_RUNTIME_MANIFEST: runtimeManifestPath,
        FERRO_REALWORLD_RESULTS: resultsPath,
        FERRO_REALWORLD_RUN_ROOT: runRoot,
        FERRO_REALWORLD_APPLY: options.apply ? '1' : '0',
      },
      timeoutMs: 15 * 60 * 1000,
    })
    let report = null
    let readError = null
    try {
      report = await readJsonFile(resultsPath)
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error)
    }
    runDetails.push({
      run: index,
      exitCode: commandResult.code,
      signal: commandResult.signal,
      timedOut: commandResult.timedOut,
      overflow: commandResult.overflow,
      durationMs: commandResult.durationMs,
      resultsPath,
      report,
      reportOk: report?.ok === true,
      readError,
      stdoutTail: tail(commandResult.stdout),
      stderrTail: tail(commandResult.stderr),
    })
  }

  const reports = runDetails.map((detail) => detail.report).filter(Boolean)
  const lastReport = reports.length > 0 ? reports[reports.length - 1] : null
  const timingKeys = ['verify', 'parse', 'apply', 'rejection', 'total']
  /** @type {Record<string, number | null>} */
  const medianTimings = {}
  for (const key of timingKeys) {
    medianTimings[key] = median(reports.map((report) => report.timingsMs?.[key]))
  }

  /** @type {Array<any>} */
  const failures = []
  for (const detail of runDetails) {
    const report = detail.report
    if (report && Array.isArray(report.failures)) {
      for (const failure of report.failures) {
        failures.push({ run: detail.run, ...failure })
      }
    }
    if (detail.exitCode !== 0) {
      failures.push({
        kind: 'test-process-failure',
        run: detail.run,
        exitCode: detail.exitCode,
        timedOut: detail.timedOut,
        stderrTail: detail.stderrTail,
      })
    }
    if (detail.readError) {
      failures.push({
        kind: 'results-read-failure',
        run: detail.run,
        message: detail.readError,
      })
    }
  }
  const deduplicatedFailures = []
  const seenFailures = new Set()
  for (const failure of failures) {
    const key = JSON.stringify({ ...failure, run: undefined })
    if (seenFailures.has(key)) {
      continue
    }
    seenFailures.add(key)
    deduplicatedFailures.push(failure)
  }

  const lastArtifacts = /** @type {any[]} */ (lastReport?.artifacts ?? [])
  const artifacts = lastArtifacts.map((artifact) => ({
    ...artifact,
    parseMsMedian: median(
      reports.map((report) => {
        const entries = /** @type {any[]} */ (report.artifacts ?? [])
        return entries.find((entry) => entry.id === artifact.id)?.parseMs
      }),
    ),
  }))

  const ok =
    runDetails.length === options.runs &&
    runDetails.every(
      (detail) =>
        detail.exitCode === 0 &&
        detail.reportOk &&
        detail.readError === null &&
        detail.timedOut === false &&
        detail.overflow === false,
    ) &&
    deduplicatedFailures.length === 0

  const summaryPath = path.join(runRoot, 'summary.json')
  const summary = {
    schemaVersion: 1,
    kind: 'ferroapi-realworld-imports',
    ok,
    generatedAt: new Date().toISOString(),
    repoRoot,
    manifestPath: manifestPath(repoRoot),
    corpusRoot,
    generatedRoot,
    runRoot,
    runtimeManifestPath,
    summaryPath,
    runs: options.runs,
    apply: options.apply,
    commands: [
      {
        command: cargo,
        args: cargoArgs,
        cwd: repoRoot,
        envKeys: [
          'FERRO_REALWORLD_RUNTIME_MANIFEST',
          'FERRO_REALWORLD_RESULTS',
          'FERRO_REALWORLD_RUN_ROOT',
          'FERRO_REALWORLD_APPLY',
        ],
      },
    ],
    verification,
    resultsPaths: runDetails.map((detail) => detail.resultsPath),
    counts: lastReport?.counts ?? null,
    minimums: manifest.minimums,
    artifacts,
    environmentFiles: lastReport?.environmentFiles ?? [],
    graphql: lastReport?.graphql ?? null,
    applyReport: lastReport?.apply ?? null,
    rejection: lastReport?.rejection ?? null,
    failures: deduplicatedFailures,
    timings: {
      perRun: runDetails.map((detail) => ({
        run: detail.run,
        commandDurationMs: detail.durationMs,
        testTimingsMs: detail.report?.timingsMs ?? null,
      })),
      mediansMs: medianTimings,
    },
    runDetails: runDetails.map(({ report: _report, ...detail }) => detail),
    cleanup: {
      requested: options.cleanup,
      removed: false,
      runRoot,
    },
  }

  if (options.cleanup) {
    await removeOwnedRunRoot(runRoot)
    summary.cleanup.removed = true
  } else {
    await writeJsonFile(summaryPath, summary)
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  if (options.cleanup) {
    process.stderr.write(`Removed harness-owned temp run root: ${runRoot}\n`)
  }
  return ok ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'ferroapi-realworld-imports',
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          },
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = 1
  })
