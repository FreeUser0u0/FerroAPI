// @ts-check
// FerroAPI QA harness entry point.
//
// Usage:
//   node scripts/qa/run.mjs                     # gates + CLI/MCP + browser UI
//   node scripts/qa/run.mjs --only gates,cli    # run selected suites
//   node scripts/qa/run.mjs --skip-browser      # gates + CLI/MCP only
//   node scripts/qa/run.mjs --out-dir <folder>  # write reports/screenshots elsewhere
//
// Reports (qa-report.json, qa-report.md, screenshots/) are written outside the
// repository by default (%TEMP%\ferroapi-qa). Nothing is committed or installed.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runCliChecks } from './lib/cli-checks.mjs'
import { gitSnapshot, repoRootFrom } from './lib/exec.mjs'
import { runGateSteps } from './lib/gates.mjs'
import { QaReport, truncate } from './lib/report.mjs'
import { runUiChecks } from './lib/ui-checks.mjs'

const SUITES = ['gates', 'cli', 'ui']
const USAGE = `FerroAPI QA harness

Usage: node scripts/qa/run.mjs [options]

Options:
  --only <list>       Comma-separated suites to run: gates, cli, ui (default: all)
  --skip <list>       Comma-separated suites to skip
  --skip-browser      Alias for --skip ui
  --out-dir <folder>  Report and screenshot folder (default: %TEMP%\\ferroapi-qa)
  --help, -h          Show this help

Exit codes: 0 all steps passed, 1 one or more steps failed, 2 usage/setup error.
Installer lifecycle checks are never run by this harness.`

/**
 * @param {string} message
 */
function usageError(message) {
  console.error(`[qa] ${message}`)
  console.error('')
  console.error(USAGE)
  process.exit(2)
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ only: string[], skip: Set<string>, outDir: string, help: boolean }} */
  const options = {
    only: [],
    skip: new Set(),
    outDir: path.join(os.tmpdir(), 'ferroapi-qa'),
    help: false,
  }

  /**
   * @param {string} value
   * @param {string} flag
   */
  const parseSuiteList = (value, flag) => {
    const parts = value
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0)
    if (parts.length === 0) {
      usageError(`${flag} needs at least one suite name (${SUITES.join(', ')})`)
    }
    for (const part of parts) {
      if (!SUITES.includes(part)) {
        usageError(`Unknown suite "${part}" in ${flag}. Valid suites: ${SUITES.join(', ')}`)
      }
    }
    return parts
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--skip-browser') {
      options.skip.add('ui')
      continue
    }
    if (arg === '--only' || arg === '--skip' || arg === '--out-dir') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        usageError(`${arg} needs a value`)
      }
      index += 1
      if (arg === '--only') {
        options.only.push(...parseSuiteList(value, arg))
      } else if (arg === '--skip') {
        for (const suite of parseSuiteList(value, arg)) {
          options.skip.add(suite)
        }
      } else {
        options.outDir = path.resolve(value)
      }
      continue
    }
    if (arg.startsWith('--only=') || arg.startsWith('--skip=') || arg.startsWith('--out-dir=')) {
      const equals = arg.indexOf('=')
      const flag = arg.slice(0, equals)
      const value = arg.slice(equals + 1)
      if (flag === '--only') {
        options.only.push(...parseSuiteList(value, flag))
      } else if (flag === '--skip') {
        for (const suite of parseSuiteList(value, flag)) {
          options.skip.add(suite)
        }
      } else {
        options.outDir = path.resolve(value)
      }
      continue
    }
    usageError(`Unknown option: ${arg}`)
  }

  return options
}

/**
 * @param {string} repo
 * @returns {Promise<string>}
 */
async function readPackageVersion(repo) {
  try {
    const raw = await readFile(path.join(repo, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed.version === 'string' ? parsed.version : '0.1.0'
  } catch {
    return '0.1.0'
  }
}

/**
 * @param {string} filePath
 */
function isInsideRepo(repo, filePath) {
  const relative = path.relative(repo, filePath)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * @param {string} a
 * @param {string} b
 */
function gitStatesEqual(a, b) {
  return (
    !!a &&
    !!b &&
    a.branch === b.branch &&
    a.head === b.head &&
    a.status === b.status &&
    a.diffStat === b.diffStat
  )
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return
  }

  const repo = repoRootFrom(import.meta.url)
  const outDir = options.outDir
  /** @type {string[]} */
  const selected = options.only.length > 0 ? [...new Set(options.only)] : [...SUITES]
  const suites = selected.filter((suite) => !options.skip.has(suite))

  if (suites.length === 0) {
    usageError('No suites selected to run')
  }
  if (isInsideRepo(repo, outDir)) {
    console.warn(
      `[qa] Warning: --out-dir is inside the repository (${path.relative(repo, outDir)}). Reports and screenshots will show up in git status.`,
    )
  }

  const packageVersion = await readPackageVersion(repo)
  const ferroExe = path.join(
    repo,
    'src-tauri',
    'target',
    'debug',
    process.platform === 'win32' ? 'ferro.exe' : 'ferro',
  )
  console.log(`[qa] Repository: ${repo}`)
  console.log(`[qa] Suites: ${suites.join(', ')}`)
  console.log(`[qa] Output: ${outDir}`)

  const gitBefore = await gitSnapshot(repo)
  const report = new QaReport({ repo, outDir, gitBefore })

  /** @type {string} */
  let activeSuite = 'gates'
  /** @type {(() => Promise<void>) | null} */
  let abortCleanup = null

  process.once('SIGINT', () => {
    console.error('\n[qa] Interrupted. Cleaning up...')
    Promise.resolve(abortCleanup ? abortCleanup() : undefined)
      .catch(() => undefined)
      .finally(() => process.exit(130))
  })

  /**
   * Shared step runner. Supports both callback styles used by the suites:
   *   runStep(id, fn)          - fn records its own step
   *   runStep(id, title, fn)   - fn records its own step (title used for errors)
   * If fn returns a step object without recording it, it is recorded here.
   * @param {string} id
   * @param {string | (() => Promise<any>)} titleOrFn
   * @param {(() => Promise<any>)} [maybeFn]
   */
  async function runStep(id, titleOrFn, maybeFn) {
    const fn = typeof titleOrFn === 'function' ? titleOrFn : maybeFn
    const title = typeof titleOrFn === 'string' ? titleOrFn : id
    if (typeof fn !== 'function') {
      throw new Error(`runStep("${id}") was called without a function`)
    }
    const before = report.steps.length
    const started = Date.now()
    try {
      const returned = await fn()
      const elapsed = Date.now() - started
      // Suites that record their own steps may omit timing (in-process CLI
      // scenarios) or the exit code; fill only the gaps so measured values win.
      for (const step of report.steps.slice(before)) {
        if (!step.durationMs) {
          step.durationMs = elapsed
        }
        if (step.exitCode === null && step.status !== 'skip') {
          step.exitCode = step.status === 'pass' ? 0 : 1
        }
      }
      if (
        report.steps.length === before &&
        returned !== null &&
        typeof returned === 'object' &&
        'status' in returned
      ) {
        report.addStep({
          suite: activeSuite,
          durationMs: elapsed,
          ...returned,
        })
      }
    } catch (error) {
      if (report.steps.length === before) {
        const message = error instanceof Error ? error.message : String(error)
        report.addStep({
          id,
          suite: activeSuite,
          title,
          status: 'fail',
          command: null,
          exitCode: 1,
          durationMs: Date.now() - started,
          attempts: 1,
          flaky: false,
          detail: null,
          error: message,
          skippedReason: null,
          evidence: error instanceof Error && error.stack ? truncate(error.stack, 2000) : null,
        })
      }
    }
  }

  try {
    if (suites.includes('gates')) {
      activeSuite = 'gates'
      await runGateSteps(report, repo, runStep)
    }

    if (suites.includes('cli')) {
      activeSuite = 'cli'
      if (!existsSync(ferroExe)) {
        report.addStep({
          id: 'cli.setup',
          suite: 'cli',
          title: 'Prepare CLI/MCP checks',
          status: 'fail',
          command: null,
          exitCode: 1,
          durationMs: 0,
          attempts: 1,
          flaky: false,
          detail: null,
          error: `ferro binary not found at ${path.relative(repo, ferroExe)}. Run "cargo build --manifest-path src-tauri/Cargo.toml --bin ferro" or include the gates suite first.`,
          skippedReason: null,
          evidence: null,
        })
      } else {
        const ctx = { repo, ferroExe, packageVersion, cleanup: null }
        abortCleanup = async () => {
          if (typeof ctx.cleanup === 'function') {
            await ctx.cleanup()
          }
        }
        await runCliChecks(ctx, report, runStep)
        abortCleanup = null
      }
    }

    if (suites.includes('ui')) {
      activeSuite = 'ui'
      const ctx = { repo, outDir, packageVersion, cleanup: null }
      abortCleanup = async () => {
        if (typeof ctx.cleanup === 'function') {
          await ctx.cleanup()
        }
      }
      await runUiChecks(ctx, report, runStep)
      abortCleanup = null
    }
  } finally {
    const gitAfter = await gitSnapshot(repo)
    report.finish(gitAfter)
    const paths = await report.write().catch((error) => {
      console.error(
        `[qa] Could not write reports: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    })
    const summary = report.summary()
    console.log('')
    console.log(
      `[qa] Summary: ${summary.pass} passed, ${summary.fail} failed, ${summary.skip} skipped (${summary.total} total, ${summary.flaky} flaky)`,
    )
    if (!gitStatesEqual(gitBefore, gitAfter)) {
      console.warn('[qa] Warning: git status/diff changed during the QA run. Review git status.')
    } else {
      console.log('[qa] Repository state unchanged before/after run.')
    }
    if (paths) {
      console.log(`[qa] JSON report: ${paths.jsonPath}`)
      console.log(`[qa] Markdown report: ${paths.markdownPath}`)
    }
    process.exitCode = summary.fail > 0 ? 1 : 0
  }
}

main().catch((error) => {
  console.error(
    `[qa] Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  )
  process.exitCode = 2
})
