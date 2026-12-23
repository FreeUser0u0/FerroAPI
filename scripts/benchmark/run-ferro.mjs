#!/usr/bin/env node
// @ts-check
// CLI entry point for the FerroAPI Step 3 benchmark evidence runner.

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { baseSecretEntries } from '../realworld/stress/lib/fixtures.mjs'
import { runCollect } from './lib/ferro-driver.mjs'
import { formatValidationResult, validateToolEvidence } from './lib/evidence-schema.mjs'
import {
  UsageError,
  assertExternalOutPath,
  atomicWriteFile,
  defaultEvidencePath,
  findSecrets,
  isPathInside,
  parseRunnerArgs,
  redactValue,
  sanitizeDetail,
} from './lib/measure.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCAN_SECRETS = baseSecretEntries()

export const HELP_TEXT = `Usage: node scripts/benchmark/run-ferro.mjs [options]

Collects schema-valid FerroAPI ToolEvidence (tool id "ferroapi") using the
release binary and the pinned Step 2 real-world harness. Loopback only.

Options:
  --out <file>              Evidence JSON output outside the repository
                            (default: %TEMP%\\ferroapi-benchmark-evidence-<run-id>\\ferroapi.json)
  --root <dir>              Optional artifact root outside the repository;
                            when --out is omitted, writes <root>/ferroapi.json
  --ferro <file>            FerroAPI binary (default: FERRO_BIN, then release, then debug)
  --corpus <dir>            Corpus root (default: manifest defaultCorpusRoot)
  --runs <n>                Repeated generated HTTP/GraphQL passes, 1-10 (default: 1)
  --keep-temp               Keep the harness-owned %TEMP% run root
  --skip-install-smoke      Skip installer lifecycle smoke checks (already default-safe)
  -h, --help                Show this help text and exit

Exit codes:
  0  Evidence written and schema-valid (failed or unverified checks are allowed)
  1  Catastrophic failure (missing binary/corpus, invalid evidence, write error)
  2  Usage error or unsafe path
`

/**
 * @typedef {import('./lib/measure.mjs').RunnerOptions & { root: string | null }} FerroCliOptions
 */

/**
 * Parse CLI arguments, supporting --root in addition to measure.runner flags.
 * @param {string[]} argv
 * @returns {FerroCliOptions}
 */
export function parseFerroArgs(argv) {
  /** @type {string[]} */
  const rest = []
  /** @type {string | null} */
  let root = null
  let rootSeen = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--root') {
      if (rootSeen) throw new UsageError('--root was provided more than once')
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) throw new UsageError('--root requires a value')
      root = value
      rootSeen = true
      index += 1
    } else if (arg.startsWith('--root=')) {
      if (rootSeen) throw new UsageError('--root was provided more than once')
      root = arg.slice('--root='.length)
      if (root.length === 0) throw new UsageError('--root requires a non-empty value')
      rootSeen = true
    } else {
      rest.push(arg)
    }
  }
  return { ...parseRunnerArgs(rest), root }
}

/**
 * @param {string} root
 * @param {string} repoRoot
 * @returns {string}
 */
function assertExternalRoot(root, repoRoot) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new UsageError('--root requires a non-empty directory path')
  }
  const resolved = path.resolve(root)
  if (isPathInside(repoRoot, resolved)) {
    throw new UsageError(`--root must be outside the repository (${repoRoot}); got ${resolved}`)
  }
  return resolved
}

/**
 * @param {string} outPath
 * @returns {string}
 */
function summaryPathFor(outPath) {
  const extension = path.extname(outPath)
  const base = extension ? outPath.slice(0, -extension.length) : outPath
  return `${base}.summary.json`
}

/**
 * @param {import('./lib/evidence-schema.mjs').ToolEvidence} evidence
 * @param {string} outPath
 */
function buildSummary(evidence, outPath) {
  /** @type {Record<string, number>} */
  const counts = { pass: 0, fail: 0, unverified: 0, na: 0 }
  for (const observation of evidence.observations) {
    counts[observation.status] += 1
  }
  return {
    schemaVersion: 1,
    kind: 'ferroapi-benchmark-run-summary',
    out: outPath,
    runId: evidence.run.id,
    startedAt: evidence.run.startedAt,
    finishedAt: evidence.run.finishedAt,
    tool: evidence.tool,
    counts,
    criticalFailures: evidence.criticalFailures,
    failedChecks: evidence.observations
      .filter((entry) => entry.status === 'fail')
      .map((entry) => entry.checkId),
    unverifiedChecks: evidence.observations
      .filter((entry) => entry.status === 'unverified')
      .map((entry) => entry.checkId),
  }
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
export async function main(argv) {
  /** @type {FerroCliOptions} */
  let options
  try {
    options = parseFerroArgs(argv)
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.stderr.write('Run with --help for usage.\n')
    return 2
  }
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }

  /** @type {string} */
  let outPath
  /** @type {string | null} */
  let root = null
  try {
    root = options.root === null ? null : assertExternalRoot(options.root, REPO_ROOT)
    if (options.out !== null) {
      outPath = assertExternalOutPath(options.out, REPO_ROOT)
      if (root !== null && !isPathInside(root, outPath)) {
        throw new UsageError(`--out must be inside --root (${root}) when both are supplied`)
      }
    } else if (root !== null) {
      outPath = assertExternalOutPath(path.join(root, 'ferroapi.json'), REPO_ROOT)
    } else {
      const runId = `ferroapi-${Date.now().toString(36)}`
      outPath = assertExternalOutPath(defaultEvidencePath(runId), REPO_ROOT)
    }
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.stderr.write('Run with --help for usage.\n')
    return 2
  }

  try {
    const evidence = await runCollect({
      repoRoot: REPO_ROOT,
      ferroBin: options.ferro,
      corpusRoot: options.corpus,
      runs: options.runs,
      keepTemp: options.keepTemp,
      skipInstallSmoke: options.skipInstallSmoke,
    })
    const validation = validateToolEvidence(evidence)
    if (!validation.ok) {
      process.stderr.write(`Evidence validation failed:\n${formatValidationResult(validation)}\n`)
      return 1
    }
    const clean = redactValue(evidence, SCAN_SECRETS)
    const content = `${JSON.stringify(clean, null, 2)}\n`
    const secretCheck = findSecrets(content, SCAN_SECRETS)
    const markerLeak = /ferro_fake_secret_[0-9a-f]{16,}/.test(content)
    if (secretCheck.leaked || markerLeak) {
      process.stderr.write('Refusing to write evidence containing fake secrets.\n')
      return 1
    }
    await atomicWriteFile(outPath, content)
    const summary = buildSummary(clean, outPath)
    await atomicWriteFile(summaryPathFor(outPath), `${JSON.stringify(summary, null, 2)}\n`)
    process.stdout.write(
      `FerroAPI evidence written to ${outPath}\n` +
        `pass=${summary.counts.pass} fail=${summary.counts.fail} unverified=${summary.counts.unverified} criticalFailures=${summary.criticalFailures.length}\n`,
    )
    return 0
  } catch (error) {
    process.stderr.write(
      `Catastrophic failure: ${sanitizeDetail(error instanceof Error ? error.message : String(error), SCAN_SECRETS)}\n`,
    )
    return 1
  }
}

const isEntryPoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntryPoint) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      process.stderr.write(
        `Catastrophic failure: ${error instanceof Error ? error.message : String(error)}\n`,
      )
      process.exitCode = 1
    })
}
