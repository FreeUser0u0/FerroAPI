#!/usr/bin/env node
// @ts-check
// Exercise the headless CLI against loopback fixtures, imported workspaces and
// a response-size cap server. Every captured stream and log is secret-audited,
// and all assertions are emitted as structured checks/findings.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { runCommand } from '../lib/exec.mjs'
import { pathExists, sha256Text } from '../lib/fs-util.mjs'
import {
  createLoopbackServer,
  DEFAULT_PREVIEW_BYTES,
  LARGE_BODY_BYTES,
} from '../lib/http-server.mjs'
import { createTempRunRoot, removeOwnedRunRoot } from '../lib/workspace.mjs'
import {
  createCliRunner,
  formatCliCommand,
  parseJsonStdout,
  validateErrorReportSchema,
  validateRunReportSchema,
} from './lib/cli.mjs'
import {
  allocateClosedPort,
  baseSecretEntries,
  compareTreeHashes,
  createCliFixtureWorkspace,
  createStressFixtureServer,
  FAKE_SECRETS,
  FIXTURE_VALUES,
  hashDirectoryTree,
  IMPORTED_EMPTY_URL_FILES,
  IMPORTED_EXPECTED_REQUESTS,
  prepareImportedCopy,
  resolveImportedWorkspace,
} from './lib/fixtures.mjs'
import { createReporter, maskSecrets, summarizeAudits, summarizeLatency } from './lib/report.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const KIND = 'ferroapi-realworld-stress-cli'
const HELP_TEXT = `Usage: node scripts/realworld/stress/run-cli.mjs [options]

Options:
  --imported <dir>  Agent 1 imported workspace to copy (default: newest valid temp run)
  --runs <count>    Latency samples per category, 1-10 (default: 3)
  --cleanup         Remove this harness-owned temp run root after the run
  --help            Show this help

Environment:
  FERRO_BIN                Override the ferro binary path
  FERROAPI_IMPORTED_WORKSPACE  Default imported workspace directory
`

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ imported: string | null, runs: number, cleanup: boolean, help: boolean }} */
  const options = { imported: null, runs: 3, cleanup: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--cleanup') {
      options.cleanup = true
      continue
    }
    if (arg === '--imported') {
      const value = argv[++index]
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error('--imported requires a directory')
      }
      options.imported = value
      continue
    }
    if (arg === '--runs') {
      const value = argv[++index]
      if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        throw new Error('--runs requires an integer between 1 and 10')
      }
      const runs = Number(value)
      if (!Number.isInteger(runs) || runs < 1 || runs > 10) {
        throw new Error('--runs must be between 1 and 10')
      }
      options.runs = runs
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

/**
 * @returns {Promise<string>}
 */
async function resolveFerroBinary() {
  const override = process.env.FERRO_BIN
  if (typeof override === 'string' && override.trim().length > 0) {
    const resolved = path.resolve(override.trim())
    if (!(await pathExists(resolved))) {
      throw new Error(`FERRO_BIN does not exist: ${resolved}`)
    }
    return resolved
  }
  const binaryName = process.platform === 'win32' ? 'ferro.exe' : 'ferro'
  const debugBinary = path.join(repoRoot, 'src-tauri', 'target', 'debug', binaryName)
  if (await pathExists(debugBinary)) {
    return debugBinary
  }
  const releaseBinary = path.join(repoRoot, 'src-tauri', 'target', 'release', binaryName)
  if (await pathExists(releaseBinary)) {
    return releaseBinary
  }
  const build = await runCommand(
    'cargo',
    ['build', '--manifest-path', path.join(repoRoot, 'src-tauri', 'Cargo.toml')],
    { cwd: repoRoot, timeoutMs: 600_000, maxBufferBytes: 16 * 1024 * 1024 },
  )
  if (build.code !== 0) {
    throw new Error(
      `cargo build failed with exit code ${build.code}; ${build.stderr.slice(0, 400)}`,
    )
  }
  if (!(await pathExists(debugBinary))) {
    throw new Error(`Cargo build did not create the debug binary: ${debugBinary}`)
  }
  return debugBinary
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {any} report
 * @returns {any[]}
 */
function getResults(report) {
  return isObject(report) && Array.isArray(report.results) ? report.results : []
}

/**
 * @param {any} report
 * @returns {any}
 */
function getSummary(report) {
  return isObject(report) && isObject(report.summary) ? report.summary : {}
}

/**
 * @param {any[]} results
 * @returns {Map<string, any>}
 */
function resultMap(results) {
  /** @type {Map<string, any>} */
  const map = new Map()
  for (const result of results) {
    if (isObject(result) && typeof result.path === 'string') {
      map.set(result.path, result)
    }
  }
  return map
}

/**
 * @param {any} response
 * @param {string} name
 * @returns {string | null}
 */
function getHeader(response, name) {
  if (!isObject(response) || !Array.isArray(response.headers)) {
    return null
  }
  const wanted = name.toLowerCase()
  for (const header of response.headers) {
    if (
      isObject(header) &&
      typeof header.name === 'string' &&
      header.name.toLowerCase() === wanted &&
      typeof header.value === 'string'
    ) {
      return header.value
    }
  }
  return null
}

/**
 * @param {any} report
 * @returns {any[]}
 */
function failedResults(report) {
  return getResults(report).filter((result) => isObject(result) && result.ok === false)
}

/**
 * @param {any} report
 * @returns {Array<{ path: any, code: any, message: any, detail: any }>}
 */
function failedResultDetails(report) {
  return failedResults(report).map((result) => ({
    path: result.path,
    code: isObject(result.error) ? result.error.code : null,
    message: isObject(result.error) ? result.error.message : null,
    detail: isObject(result.error) ? (result.error.detail ?? null) : null,
  }))
}

/**
 * @param {string} label
 * @param {string[]} args
 * @param {{ cwd: string, timeoutMs?: number }} options
 * @param {ReturnType<typeof createCliRunner>} runner
 */
async function runJsonInvocation(label, args, options, runner) {
  const run = await runner.invoke(label, args, options)
  const parsed = parseJsonStdout(run)
  /** @type {any} */
  let value = null
  /** @type {'none' | 'run' | 'error' | 'unknown'} */
  let mode = 'none'
  /** @type {{ ok: boolean, errors: string[] }} */
  let schema = { ok: false, errors: ['stdout is not valid JSON'] }
  if (parsed.ok) {
    value = parsed.value
    if (isObject(value) && Array.isArray(value.results)) {
      mode = 'run'
      schema = validateRunReportSchema(value)
    } else if (isObject(value) && 'error' in value) {
      mode = 'error'
      schema = validateErrorReportSchema(value)
    } else {
      mode = 'unknown'
      schema = { ok: false, errors: ['stdout JSON is neither a RunReport nor an ErrorReport'] }
    }
  }
  return { run, parsedOk: parsed.ok, value, mode, schema }
}

/**
 * @param {any} report
 * @param {string} pathValue
 * @param {string} expected
 */
function hasPath(report, pathValue, expected) {
  const results = getResults(report)
  return results.some(
    (result) => isObject(result) && result.path === pathValue && result.ok === expected,
  )
}

/**
 * @param {any} run
 * @param {number} expectedExit
 * @param {any} inv
 * @param {'run' | 'error'} expectedMode
 * @param {string[]} failures
 * @param {string} label
 */
function expectJsonEnvelope(run, expectedExit, inv, expectedMode, failures, label) {
  if (run.code !== expectedExit) {
    failures.push(`${label}: exit code expected ${expectedExit}, got ${run.code}`)
  }
  if (run.stderr.trim().length > 0) {
    failures.push(`${label}: stderr expected empty, got ${run.stderrBytes} bytes`)
  }
  if (!inv.parsedOk) {
    failures.push(`${label}: stdout is not valid JSON`)
  }
  if (inv.mode !== expectedMode) {
    failures.push(`${label}: expected ${expectedMode} report, got ${inv.mode}`)
  }
  if (!inv.schema.ok) {
    failures.push(`${label}: schema errors: ${inv.schema.errors.slice(0, 6).join('; ')}`)
  }
}

/**
 * @param {Array<{ method: string, path: string }>} entries
 * @returns {string[]}
 */
function entryPaths(entries) {
  return entries.map((entry) => entry.path)
}

/**
 * @param {string[]} left
 * @param {string[]} right
 */
function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * @param {string[]} left
 * @param {string[]} right
 */
function sameSortedStrings(left, right) {
  return sameStrings([...left].sort(), [...right].sort())
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function hasAnsiEscape(text) {
  return text.includes(`${String.fromCharCode(27)}[`)
}

/**
 * @param {unknown} value
 */
function safeErrorText(value) {
  const text = value instanceof Error ? value.message : String(value)
  return maskSecrets(text, baseSecretEntries())
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  const ferroBin = await resolveFerroBinary()
  const runRoot = await createTempRunRoot('stress')
  const logsDir = path.join(runRoot, 'logs')
  const fixturesDir = path.join(runRoot, 'fixtures')
  const summaryPath = path.join(runRoot, 'summary.json')
  await mkdir(logsDir, { recursive: true })
  await mkdir(fixturesDir, { recursive: true })

  const sourceInfo = await resolveImportedWorkspace({ explicit: options.imported })
  const sourceBefore = await hashDirectoryTree(sourceInfo.root)
  /** @type {ReturnType<typeof baseSecretEntries>} */
  const secretEntries = [...baseSecretEntries()]
  for (const entry of sourceInfo.secrets) {
    if (typeof entry.value === 'string' && entry.value.length > 0) {
      secretEntries.push({
        label: `imported-source-secret-${entry.key}`,
        value: entry.value,
      })
    }
  }
  const reporter = createReporter({ kind: KIND, runRoot, logsDir, secrets: secretEntries })

  /** @type {Awaited<ReturnType<typeof createLoopbackServer>> | null} */
  let server = null
  /** @type {Awaited<ReturnType<typeof createStressFixtureServer>> | null} */
  let stressServer = null
  /** @type {Record<string, any>} */
  let summary = {}
  /** @type {Array<Record<string, any>>} */
  let knownIssues = []

  try {
    server = await createLoopbackServer({
      expectedSecretDigest: sha256Text(FAKE_SECRETS.fixtureOverride),
    })
    stressServer = await createStressFixtureServer()
    const closedPort = await allocateClosedPort()
    const fixture = await createCliFixtureWorkspace(path.join(fixturesDir, 'cli-workspace'), {
      serverUrl: server.url,
      closedPort,
      oversizeUrl: stressServer.oversizeUrl,
    })
    const importedCopy = await prepareImportedCopy(
      sourceInfo,
      path.join(fixturesDir, 'imported-workspace'),
      { serverUrl: server.url, freshSecret: FAKE_SECRETS.importedFresh },
    )
    const fixtureBefore = await hashDirectoryTree(fixture.root)
    const importedCopyBefore = await hashDirectoryTree(importedCopy.workspaceRoot)
    const runner = createCliRunner({ ferroBin, cwd: fixture.root, reporter })
    const commandLog = () => formatCliCommand(['run', '.', '--workspace', fixture.root, '--json'])

    // Human output checks.
    {
      const run = await runner.invoke('human-single-ok', ['run', 'single/ok.ferro.json'], {
        cwd: fixture.root,
      })
      /** @type {string[]} */
      const failures = []
      if (run.code !== 0) failures.push(`exit code expected 0, got ${run.code}`)
      if (run.stderr.trim().length > 0)
        failures.push(`stderr expected empty, got ${run.stderrBytes} bytes`)
      if (hasAnsiEscape(run.stdout)) failures.push('human stdout contains ANSI escape codes')
      const lines = run.stdout.trimEnd().split(/\r?\n/)
      const tokens = [
        'Workspace: FerroAPI Stress Fixture',
        'Environment: default',
        'PASS ok (single/ok.ferro.json)',
        `Request: GET ${server.url}/json`,
        'Response: 200 OK (HTTP/1.1)',
        'Timing:',
        'Size:',
        'Body: (text, 63 bytes total)',
        '"message":"hello from loopback"',
        'Summary: 1 succeeded, 0 failed, 1 total',
      ]
      for (const token of tokens) {
        if (!run.stdout.includes(token)) failures.push(`stdout missing marker: ${token}`)
      }
      if (lines[lines.length - 1] !== 'OK') failures.push('stdout footer did not end with OK')
      reporter.check({
        id: 'cli-human-single-ok',
        name: 'Human CLI output for a single successful request is readable and deterministic',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-human-output',
        repro: run.command,
        expected:
          'Exit 0, empty stderr, no ANSI, workspace/environment/result/response/timing/size/body/footer lines present, ending with OK',
        actual: {
          failures,
          exitCode: run.code,
          stdoutBytes: run.stdoutBytes,
          stderrBytes: run.stderrBytes,
        },
        evidence: { logPath: run.logPath, durationMs: run.durationMs },
        suspectedRootCause:
          'Human report renderer or NO_COLOR handling diverged from the CLI output contract.',
        reproducible: true,
      })
    }
    {
      const run = await runner.invoke(
        'human-missing-failure',
        ['run', 'single/missing.ferro.json'],
        {
          cwd: fixture.root,
        },
      )
      /** @type {string[]} */
      const failures = []
      if (run.code !== 1) failures.push(`exit code expected 1, got ${run.code}`)
      if (run.stderr.trim().length > 0) failures.push('stderr expected empty')
      if (hasAnsiEscape(run.stdout)) failures.push('human stdout contains ANSI escape codes')
      const lines = run.stdout.trimEnd().split(/\r?\n/)
      for (const token of [
        'FAIL missing (single/missing.ferro.json)',
        'Request: GET',
        'Error [INVALID_INPUT]: Missing environment variables',
        'Detail: missing_a, missing_b',
        'Summary: 0 succeeded, 1 failed, 1 total',
      ]) {
        if (!run.stdout.includes(token)) failures.push(`stdout missing marker: ${token}`)
      }
      if (lines[lines.length - 1] !== 'Failed')
        failures.push('stdout footer did not end with Failed')
      reporter.check({
        id: 'cli-human-missing-failure',
        name: 'Human CLI output renders request failures and missing-variable errors',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-human-output',
        repro: run.command,
        expected:
          'Exit 1, FAIL item, Error [INVALID_INPUT] with sorted missing detail, failed summary and Failed footer',
        actual: { failures, exitCode: run.code, stdoutBytes: run.stdoutBytes },
        evidence: { logPath: run.logPath, durationMs: run.durationMs },
        suspectedRootCause: 'Human failure/error rendering diverged from the CLI output contract.',
        reproducible: true,
      })
    }
    {
      const run = await runner.invoke(
        'human-setup-error',
        ['run', 'single/ok.ferro.json', '--env', 'no-such-env'],
        { cwd: fixture.root },
      )
      /** @type {string[]} */
      const failures = []
      if (run.code !== 2) failures.push(`exit code expected 2, got ${run.code}`)
      if (run.stdout.length !== 0) failures.push('stdout expected empty for human setup error')
      if (hasAnsiEscape(run.stderr)) failures.push('human stderr contains ANSI escape codes')
      if (!run.stderr.includes('error [NOT_FOUND]: Environment was not found')) {
        failures.push('stderr missing NOT_FOUND error line')
      }
      if (
        !run.stderr.includes(
          `path: ${path.join(fixture.root, '.ferroapi', 'environments', 'no-such-env.json')}`,
        )
      ) {
        failures.push('stderr missing environment file path line')
      }
      reporter.check({
        id: 'cli-human-setup-error',
        name: 'Human CLI setup errors exit 2 on stderr',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-errors',
        repro: run.command,
        expected: 'Exit 2, empty stdout, stderr carries error [NOT_FOUND] and path without ANSI',
        actual: {
          failures,
          exitCode: run.code,
          stdoutBytes: run.stdoutBytes,
          stderrBytes: run.stderrBytes,
        },
        evidence: { logPath: run.logPath, durationMs: run.durationMs },
        suspectedRootCause: 'Human setup error rendering or exit code is incorrect.',
        reproducible: true,
      })
    }

    // JSON setup errors.
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-setup-missing-env',
        ['run', 'single/ok.ferro.json', '--env', 'no-such-env', '--json'],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 2, inv, 'error', failures, 'setup-env')
      if (isObject(inv.value)) {
        if (inv.value.ok !== false) failures.push('ErrorReport.ok must be false')
        if (!isObject(inv.value.error) || inv.value.error.code !== 'NOT_FOUND') {
          failures.push('ErrorReport.error.code must be NOT_FOUND')
        }
        if (!isObject(inv.value.error) || inv.value.error.message !== 'Environment was not found') {
          failures.push('ErrorReport.error.message must be Environment was not found')
        }
        if (
          !isObject(inv.value.error) ||
          inv.value.error.path !==
            path.join(fixture.root, '.ferroapi', 'environments', 'no-such-env.json')
        ) {
          failures.push('ErrorReport.error.path must be the missing environment file path')
        }
      }
      const networkDelta = server.log.length - logBefore
      if (networkDelta !== 0)
        failures.push(`setup error unexpectedly sent ${networkDelta} network requests`)
      reporter.check({
        id: 'cli-json-setup-missing-env',
        name: 'JSON setup error for a missing environment exits 2 with ErrorReport and no network',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-errors',
        repro: inv.run.command,
        expected:
          'Exit 2, empty stderr, valid ErrorReport with NOT_FOUND, message, path no-such-env, zero loopback requests',
        actual: {
          failures,
          exitCode: inv.run.code,
          reportKind: inv.mode,
          networkDelta,
          errorCode: inv.value?.error?.code ?? null,
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause: 'Environment selection setup failure reporting or validation is wrong.',
        reproducible: true,
      })
    }
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-setup-var-format',
        ['run', 'single/ok.ferro.json', '--var', 'not_key_value', '--json'],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 2, inv, 'error', failures, 'setup-var')
      if (isObject(inv.value)) {
        if (inv.value.ok !== false) failures.push('ErrorReport.ok must be false')
        if (!isObject(inv.value.error) || inv.value.error.code !== 'INVALID_INPUT') {
          failures.push('ErrorReport.error.code must be INVALID_INPUT')
        }
        if (
          !isObject(inv.value.error) ||
          inv.value.error.message !== 'Variable overrides must use KEY=VALUE format'
        ) {
          failures.push('ErrorReport.error.message must describe KEY=VALUE format')
        }
      }
      const networkDelta = server.log.length - logBefore
      if (networkDelta !== 0)
        failures.push(`variable parse error sent ${networkDelta} network requests`)
      reporter.check({
        id: 'cli-json-setup-var-format',
        name: 'Malformed --var is a JSON setup error with exit 2 and no network',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-errors',
        repro: inv.run.command,
        expected:
          'Exit 2, valid ErrorReport with INVALID_INPUT and KEY=VALUE message, zero loopback requests',
        actual: {
          failures,
          exitCode: inv.run.code,
          reportKind: inv.mode,
          networkDelta,
          errorCode: inv.value?.error?.code ?? null,
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause:
          'Variable override parsing happens after or outside setup error reporting.',
        reproducible: true,
      })
    }

    // Single request through --workspace from a different cwd.
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-single-ok',
        ['run', 'single/ok.ferro.json', '--workspace', fixture.root, '--json'],
        { cwd: runRoot },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'single-ok')
      const report = inv.value
      const results = getResults(report)
      const result = results[0]
      const response = isObject(result) ? result.response : null
      const summaryValue = getSummary(report)
      if (isObject(report)) {
        if (report.workspace !== 'FerroAPI Stress Fixture')
          failures.push('report.workspace mismatch')
        if (report.environment !== 'default') failures.push('report.environment must be default')
        if (report.ok !== true) failures.push('report.ok must be true')
      }
      if (summaryValue.total !== 1 || summaryValue.succeeded !== 1 || summaryValue.failed !== 0) {
        failures.push('report.summary must be 1 total, 1 succeeded, 0 failed')
      }
      if (results.length !== 1) failures.push(`results length expected 1, got ${results.length}`)
      if (!isObject(result)) {
        failures.push('single result missing')
      } else {
        if (result.path !== 'single/ok.ferro.json') failures.push('result.path mismatch')
        if (result.name !== 'ok') failures.push('result.name mismatch')
        if (result.ok !== true) failures.push('result.ok must be true')
        if ('error' in result) failures.push('successful result must not carry error')
        if (
          !isObject(result.request) ||
          result.request.method !== 'GET' ||
          result.request.url !== `${server.url}/json`
        ) {
          failures.push('result.request must be GET with resolved loopback URL')
        }
        if (!isObject(response)) {
          failures.push('result.response missing')
        } else {
          if (response.status !== 200) failures.push('response.status must be 200')
          if (response.statusText !== 'OK') failures.push('response.statusText must be OK')
          if (response.httpVersion !== 'HTTP/1.1')
            failures.push('response.httpVersion must be HTTP/1.1')
          if (
            typeof response.contentType !== 'string' ||
            !response.contentType.includes('application/json')
          ) {
            failures.push('response.contentType must include application/json')
          }
          if (response.redacted !== false)
            failures.push('ordinary response must not be marked redacted')
          if (!isObject(response.body) || typeof response.body.preview !== 'string') {
            failures.push('response.body.preview missing')
          } else if (!response.body.preview.includes('hello from loopback')) {
            failures.push('response preview missing loopback JSON payload')
          }
        }
      }
      const slice = server.log.slice(logBefore)
      if (slice.length !== 1) {
        failures.push(`loopback log delta expected 1, got ${slice.length}`)
      } else if (
        slice[0].method !== 'GET' ||
        slice[0].path !== '/json' ||
        slice[0].route !== '/json'
      ) {
        failures.push('loopback request must be GET /json')
      }
      reporter.check({
        id: 'cli-json-single-ok',
        name: 'Single request JSON RunReport matches schema and loopback response',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-run-report',
        repro: inv.run.command,
        expected:
          'Exit 0, valid RunReport, default env, one successful result with loopback GET /json and 200 JSON response',
        actual: {
          failures,
          exitCode: inv.run.code,
          summary: summaryValue,
          resultCount: results.length,
          logDelta: slice.length,
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause:
          'RunReport serialization, request resolution or response reporting is wrong.',
        reproducible: true,
      })
    }

    // Environment selection, overrides and secret redaction.
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-default-env-override',
        ['run', 'single/override.ferro.json', '--json'],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'default-env')
      const summaryValue = getSummary(inv.value)
      if (isObject(inv.value)) {
        if (inv.value.environment !== 'default')
          failures.push('environment must default to default')
        if (inv.value.ok !== true) failures.push('report.ok must be true')
      }
      if (summaryValue.total !== 1 || summaryValue.succeeded !== 1 || summaryValue.failed !== 0) {
        failures.push('summary must be 1/1/0')
      }
      const slice = server.log.slice(logBefore)
      if (
        slice.length !== 1 ||
        slice[0].path !== '/echo?value=env-value' ||
        slice[0].route !== '/echo'
      ) {
        failures.push('loopback log must show GET /echo?value=env-value')
      }
      reporter.check({
        id: 'cli-json-default-env-override',
        name: 'Default environment is selected without --env and expands values',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-environment',
        repro: inv.run.command,
        expected: 'Exit 0, environment default, one loopback request to /echo?value=env-value',
        actual: {
          failures,
          exitCode: inv.run.code,
          environment: inv.value?.environment ?? null,
          logDelta: slice.length,
          logPaths: entryPaths(slice),
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause: 'Default environment resolution or variable expansion is wrong.',
        reproducible: true,
      })
    }
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-explicit-env-override',
        ['run', 'single/override.ferro.json', '--env', 'explicit', '--json'],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'explicit-env')
      if (isObject(inv.value) && inv.value.environment !== 'explicit') {
        failures.push('report.environment must be explicit')
      }
      const slice = server.log.slice(logBefore)
      if (slice.length !== 1 || slice[0].path !== '/echo?value=explicit-env-value') {
        failures.push('loopback log must show /echo?value=explicit-env-value')
      }
      reporter.check({
        id: 'cli-json-explicit-env-override',
        name: 'Explicit --env overrides the tracked default environment',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-environment',
        repro: inv.run.command,
        expected:
          'Exit 0, environment explicit, one loopback request to /echo?value=explicit-env-value',
        actual: {
          failures,
          exitCode: inv.run.code,
          environment: inv.value?.environment ?? null,
          logPaths: entryPaths(slice),
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause: 'Explicit environment selection or precedence is wrong.',
        reproducible: true,
      })
    }
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-var-last-wins',
        [
          'run',
          'single/override.ferro.json',
          '--var',
          `override_value=${FIXTURE_VALUES.firstOverride}`,
          '--var',
          `override_value=${FIXTURE_VALUES.lastOverride}`,
          '--json',
        ],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'var-last-wins')
      if (isObject(inv.value) && inv.value.environment !== 'default') {
        failures.push('environment must remain default')
      }
      const slice = server.log.slice(logBefore)
      if (
        slice.length !== 1 ||
        slice[0].path !== '/echo?value=second-value' ||
        slice[0].path.includes('first-value')
      ) {
        failures.push('loopback log must show only the last override value second-value')
      }
      reporter.check({
        id: 'cli-json-var-last-wins',
        name: 'Repeated --var overrides apply in order with the last value winning',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-environment',
        repro: inv.run.command,
        expected: 'Exit 0, variables resolve to second-value and never send first-value',
        actual: {
          failures,
          exitCode: inv.run.code,
          logPaths: entryPaths(slice),
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause: 'Variable override ordering or duplicate-key merging is wrong.',
        reproducible: true,
      })
    }
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-secret-override-redacted',
        [
          'run',
          'single/secret-redaction.ferro.json',
          '--var',
          `fixture_secret=${FAKE_SECRETS.fixtureOverride}`,
          '--json',
        ],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'secret-override')
      const results = getResults(inv.value)
      const result = results[0]
      const response = isObject(result) ? result.response : null
      if (results.length !== 1 || !isObject(result) || result.ok !== true) {
        failures.push('expected one successful result')
      }
      if (!isObject(response)) {
        failures.push('response missing')
      } else {
        if (response.redacted !== true) failures.push('response.redacted must be true')
        const secretHeader = getHeader(response, 'x-echo-secret')
        const authHeader = getHeader(response, 'x-echo-authorization')
        if (secretHeader !== '[REDACTED]') {
          failures.push('x-echo-secret header must be fully redacted')
        }
        if (typeof authHeader !== 'string' || !authHeader.includes('[REDACTED]')) {
          failures.push('x-echo-authorization header must be redacted')
        }
        if (
          !isObject(response.body) ||
          typeof response.body.preview !== 'string' ||
          !response.body.preview.includes('[REDACTED]')
        ) {
          failures.push('response body preview must contain [REDACTED]')
        }
      }
      if (inv.run.stdoutLeaked || inv.run.stderrLeaked) {
        failures.push('captured CLI output leaked a configured fake secret')
      }
      const slice = server.log.slice(logBefore)
      if (slice.length !== 1) {
        failures.push(`loopback log delta expected 1, got ${slice.length}`)
      } else {
        if (slice[0].path !== '/echo/secret' || slice[0].route !== '/echo/secret') {
          failures.push('loopback path must be /echo/secret')
        }
        if (slice[0].authPresent !== true)
          failures.push('loopback did not receive authorization header')
        if (slice[0].authMatchesExpected !== true) {
          failures.push('loopback authorization did not match the overridden secret digest')
        }
      }
      reporter.check({
        id: 'cli-json-secret-override-redacted',
        name: 'Overriding an existing secret variable keeps it secret and redacted',
        pass: failures.length === 0,
        severity: 'P0',
        area: 'redaction',
        repro: inv.run.command,
        expected:
          'Exit 0, override secret delivered to loopback, response.redacted true, headers/body redacted, no secret in stdout/stderr/log',
        actual: {
          failures,
          exitCode: inv.run.code,
          logPaths: entryPaths(slice),
          authPresent: slice[0]?.authPresent ?? null,
          authMatchesExpected: slice[0]?.authMatchesExpected ?? null,
          responseRedacted: isObject(response) ? response.redacted : null,
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause:
          'A --var override replaced a secret key without preserving its secret classification or redaction.',
        reproducible: true,
      })
    }

    // Folder execution and fail-fast.
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-folder-full',
        ['run', 'folder', '--json'],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 1, inv, 'run', failures, 'folder-full')
      const summaryValue = getSummary(inv.value)
      const results = getResults(inv.value)
      const paths = results.map((result) => (isObject(result) ? result.path : null))
      const byPath = resultMap(results)
      if (summaryValue.total !== 3 || summaryValue.succeeded !== 2 || summaryValue.failed !== 1) {
        failures.push('summary must be 3 total, 2 succeeded, 1 failed')
      }
      if (
        !sameStrings(paths, [
          'folder/a-ok.ferro.json',
          'folder/b-missing.ferro.json',
          'folder/c-ok.ferro.json',
        ])
      ) {
        failures.push('folder result paths must be deterministic a-ok, b-missing, c-ok')
      }
      const a = byPath.get('folder/a-ok.ferro.json')
      const b = byPath.get('folder/b-missing.ferro.json')
      const c = byPath.get('folder/c-ok.ferro.json')
      if (!isObject(a) || a.ok !== true || a.response?.status !== 200) {
        failures.push('folder/a-ok must succeed with status 200')
      }
      if (
        !isObject(b) ||
        b.ok !== false ||
        'response' in b ||
        b.error?.code !== 'INVALID_INPUT' ||
        b.error?.message !== 'Missing environment variables' ||
        b.error?.detail !== 'missing_folder'
      ) {
        failures.push(
          'folder/b-missing must fail with INVALID_INPUT, detail missing_folder and no response',
        )
      }
      if (!isObject(c) || c.ok !== true || c.response?.status !== 200) {
        failures.push('folder/c-ok must succeed with status 200')
      }
      const slice = server.log.slice(logBefore)
      if (slice.length !== 2 || !sameStrings(entryPaths(slice), ['/json', '/json'])) {
        failures.push('folder run must send exactly two /json requests')
      }
      reporter.check({
        id: 'cli-json-folder-full',
        name: 'Folder JSON run executes all requests in order and reports partial failure',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-folder',
        repro: inv.run.command,
        expected:
          'Exit 1, 3 results in a-ok/b-missing/c-ok order, 2 succeeded, 1 INVALID_INPUT missing-variable failure, 2 loopback GET /json',
        actual: {
          failures,
          exitCode: inv.run.code,
          summary: summaryValue,
          paths,
          logPaths: entryPaths(slice),
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause: 'Folder traversal, ordering or failure aggregation is wrong.',
        reproducible: true,
      })
    }
    {
      const logBefore = server.log.length
      const inv = await runJsonInvocation(
        'json-folder-fail-fast',
        ['run', 'folder', '--fail-fast', '--json'],
        { cwd: fixture.root },
        runner,
      )
      /** @type {string[]} */
      const failures = []
      expectJsonEnvelope(inv.run, 1, inv, 'run', failures, 'folder-fail-fast')
      const summaryValue = getSummary(inv.value)
      const results = getResults(inv.value)
      const paths = results.map((result) => (isObject(result) ? result.path : null))
      if (summaryValue.total !== 2 || summaryValue.succeeded !== 1 || summaryValue.failed !== 1) {
        failures.push('fail-fast summary must be 2 total, 1 succeeded, 1 failed')
      }
      if (!sameStrings(paths, ['folder/a-ok.ferro.json', 'folder/b-missing.ferro.json'])) {
        failures.push('fail-fast must stop after b-missing and omit c-ok')
      }
      const slice = server.log.slice(logBefore)
      if (slice.length !== 1 || slice[0].path !== '/json') {
        failures.push('fail-fast must send exactly one loopback /json request')
      }
      reporter.check({
        id: 'cli-json-folder-fail-fast',
        name: '--fail-fast stops folder execution immediately after the first failure',
        pass: failures.length === 0,
        severity: 'P1',
        area: 'cli-folder',
        repro: inv.run.command,
        expected:
          'Exit 1, results a-ok then b-missing only, 1 succeeded/1 failed, one loopback GET /json',
        actual: {
          failures,
          exitCode: inv.run.code,
          summary: summaryValue,
          paths,
          logPaths: entryPaths(slice),
        },
        evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
        suspectedRootCause: 'fail-fast did not abort remaining folder requests.',
        reproducible: true,
      })
    }

    // Whole-workspace `.` JSON run covering all request outcome classes.
    {
      const logBefore = server.log.length
      const graphqlBefore = server.graphqlCalls.length
      const stressBefore = stressServer.log.length
      const inv = await runJsonInvocation(
        'json-workspace-dot',
        ['run', '.', '--json'],
        { cwd: fixture.root },
        runner,
      )
      const report = inv.value
      const summaryValue = getSummary(report)
      const results = getResults(report)
      const byPath = resultMap(results)
      const paths = results.map((result) => (isObject(result) ? result.path : null))
      const sharedSlice = server.log.slice(logBefore)
      const graphqlSlice = server.graphqlCalls.slice(graphqlBefore)
      const stressSlice = stressServer.log.slice(stressBefore)

      {
        /** @type {string[]} */
        const failures = []
        expectJsonEnvelope(inv.run, 1, inv, 'run', failures, 'workspace-dot')
        if (isObject(report)) {
          if (report.workspace !== 'FerroAPI Stress Fixture')
            failures.push('workspace name mismatch')
          if (report.environment !== 'default') failures.push('environment must be default')
          if (report.ok !== false)
            failures.push('report.ok must be false because failures are present')
        }
        if (
          summaryValue.total !== 19 ||
          summaryValue.succeeded !== 7 ||
          summaryValue.failed !== 12
        ) {
          failures.push('summary must be 19 total, 7 succeeded, 12 failed')
        }
        if (results.length !== 19)
          failures.push(`results length expected 19, got ${results.length}`)
        if (!sameSortedStrings(paths, fixture.requestPaths)) {
          failures.push('workspace result paths must equal the 19 fixture request files')
        }
        if (paths.some((value) => typeof value === 'string' && value.includes('notes/ignored'))) {
          failures.push('non-request notes/ignored.ferro.txt must not appear in results')
        }
        reporter.check({
          id: 'cli-json-workspace-dot-report',
          name: '`run . --json` reports every fixture request and excludes non-request notes',
          pass: failures.length === 0,
          severity: 'P1',
          area: 'cli-workspace',
          repro: inv.run.command,
          expected:
            'Exit 1, valid RunReport, workspace/default env, 19 results with 7 succeeded and 12 failed, no notes/ignored.ferro.txt',
          actual: {
            failures,
            exitCode: inv.run.code,
            summary: summaryValue,
            resultCount: results.length,
            unexpectedPaths: paths.filter((value) => !fixture.requestPaths.includes(String(value))),
          },
          evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
          suspectedRootCause:
            'Whole-workspace traversal, filtering or summary aggregation is wrong.',
          reproducible: true,
        })
      }

      {
        /** @type {string[]} */
        const failures = []
        const large = byPath.get('single/large.ferro.json')
        const secretResult = byPath.get('single/secret-redaction.ferro.json')
        const largeBody = isObject(large) && isObject(large.response) ? large.response.body : null
        if (!isObject(large) || large.ok !== true) failures.push('large request must succeed')
        if (!isObject(largeBody)) {
          failures.push('large response body missing')
        } else {
          if (largeBody.kind !== 'text') failures.push('large body.kind must be text')
          if (largeBody.encoding !== 'utf8') failures.push('large body.encoding must be utf8')
          if (largeBody.totalBytes !== LARGE_BODY_BYTES) {
            failures.push(
              `large body.totalBytes expected ${LARGE_BODY_BYTES}, got ${largeBody.totalBytes}`,
            )
          }
          if (largeBody.previewTruncated !== true)
            failures.push('large body.previewTruncated must be true')
          if (typeof largeBody.preview !== 'string') {
            failures.push('large body.preview must be a string')
          } else {
            const previewBytes = Buffer.byteLength(largeBody.preview, 'utf8')
            if (previewBytes <= 0 || previewBytes > DEFAULT_PREVIEW_BYTES) {
              failures.push(`large preview byte length out of bounds: ${previewBytes}`)
            }
          }
        }
        const secretResponse =
          isObject(secretResult) && isObject(secretResult.response) ? secretResult.response : null
        if (!isObject(secretResult) || secretResult.ok !== true) {
          failures.push('default secret-redaction request must succeed')
        }
        if (!isObject(secretResponse)) {
          failures.push('secret response missing')
        } else {
          if (secretResponse.redacted !== true)
            failures.push('secret response.redacted must be true')
          if (getHeader(secretResponse, 'x-echo-secret') !== '[REDACTED]') {
            failures.push('default secret header is not fully redacted')
          }
          const authHeader = getHeader(secretResponse, 'x-echo-authorization')
          if (typeof authHeader !== 'string' || !authHeader.includes('[REDACTED]')) {
            failures.push('default authorization header is not redacted')
          }
          if (
            !isObject(secretResponse.body) ||
            typeof secretResponse.body.preview !== 'string' ||
            !secretResponse.body.preview.includes('[REDACTED]')
          ) {
            failures.push('default secret response body preview is not redacted')
          }
        }
        if (inv.run.stdoutLeaked || inv.run.stderrLeaked) {
          failures.push('captured JSON run output leaked a fake secret')
        }
        reporter.check({
          id: 'cli-json-workspace-large-preview-redaction',
          name: 'Large previews truncate at the preview cap and echoed secrets stay redacted during run .',
          pass: failures.length === 0,
          severity: 'P0',
          area: 'redaction',
          repro: inv.run.command,
          expected:
            'Large body totalBytes 1 MiB+17 with previewTruncated true and preview <= 256 KiB; default secret response redacted in headers and body; no secret leak',
          actual: {
            failures,
            largeBody: isObject(largeBody)
              ? {
                  kind: largeBody.kind,
                  totalBytes: largeBody.totalBytes,
                  previewTruncated: largeBody.previewTruncated,
                  previewBytes:
                    typeof largeBody.preview === 'string'
                      ? Buffer.byteLength(largeBody.preview, 'utf8')
                      : null,
                }
              : null,
          },
          evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
          suspectedRootCause:
            'Preview truncation or response redaction failed for a workspace run.',
          reproducible: true,
        })
      }

      {
        /** @type {string[]} */
        const failures = []
        const valid = byPath.get('single/graphql-valid.ferro.json')
        const invalidJson = byPath.get('single/graphql-invalid-json.ferro.json')
        const notObject = byPath.get('single/graphql-not-object.ferro.json')
        const blank = byPath.get('single/graphql-blank-query.ferro.json')
        if (
          !isObject(valid) ||
          valid.ok !== true ||
          valid.response?.status !== 200 ||
          !isObject(valid.response.body) ||
          !valid.response.body.preview.includes('__loopbackGraphql')
        ) {
          failures.push('valid GraphQL request must succeed and include loopback GraphQL payload')
        }
        if (graphqlSlice.length !== 1) {
          failures.push(`GraphQL valid call count expected 1, got ${graphqlSlice.length}`)
        } else {
          const call = graphqlSlice[0]
          if (call.method !== 'POST') failures.push('GraphQL server call method must be POST')
          if (call.operationName !== 'Ping') failures.push('GraphQL operationName must be Ping')
          if (call.variables?.id !== '7') failures.push('GraphQL variables must be {"id":"7"}')
          if (!(typeof call.queryLength === 'number' && call.queryLength > 0)) {
            failures.push('GraphQL query must be non-empty')
          }
          if (call.authPresent !== false) failures.push('GraphQL fixture must not send auth')
        }
        /**
         * @param {any} result
         * @param {string} message
         * @param {string} label
         */
        const expectInvalid = (result, message, label) => {
          if (
            !isObject(result) ||
            result.ok !== false ||
            'response' in result ||
            result.error?.code !== 'INVALID_INPUT' ||
            result.error?.message !== message
          ) {
            failures.push(`${label} must fail with INVALID_INPUT: ${message}`)
          }
        }
        expectInvalid(
          invalidJson,
          'GraphQL variables must be a valid JSON object',
          'graphql-invalid-json',
        )
        expectInvalid(notObject, 'GraphQL variables must be a JSON object', 'graphql-not-object')
        expectInvalid(
          blank,
          'Enter a GraphQL query before sending the request',
          'graphql-blank-query',
        )
        reporter.check({
          id: 'cli-json-workspace-graphql',
          name: 'Valid GraphQL executes once and invalid GraphQL variants fail before network',
          pass: failures.length === 0,
          severity: 'P1',
          area: 'cli-graphql',
          repro: inv.run.command,
          expected:
            'Exactly one POST /graphql for valid query with operationName Ping and variables {"id":"7"}; invalid JSON/not-object/blank query fail with exact INVALID_INPUT messages and no call',
          actual: {
            failures,
            graphqlCalls: graphqlSlice.map((call) => ({
              method: call.method,
              operationName: call.operationName,
              queryLength: call.queryLength,
              variables: call.variables,
            })),
          },
          evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
          suspectedRootCause: 'GraphQL request validation or serialization is wrong.',
          reproducible: true,
        })
      }

      {
        /** @type {string[]} */
        const failures = []
        const missing = byPath.get('single/missing.ferro.json')
        if (
          !isObject(missing) ||
          missing.ok !== false ||
          'response' in missing ||
          !isObject(missing.request) ||
          missing.error?.code !== 'INVALID_INPUT' ||
          missing.error?.message !== 'Missing environment variables' ||
          missing.error?.detail !== 'missing_a, missing_b'
        ) {
          failures.push(
            'missing request must fail INVALID_INPUT with sorted detail missing_a, missing_b, a request summary and no response',
          )
        }
        const folderMissing = byPath.get('folder/b-missing.ferro.json')
        if (
          !isObject(folderMissing) ||
          folderMissing.ok !== false ||
          'response' in folderMissing ||
          folderMissing.error?.code !== 'INVALID_INPUT' ||
          folderMissing.error?.message !== 'Missing environment variables' ||
          folderMissing.error?.detail !== 'missing_folder'
        ) {
          failures.push('folder/b-missing must fail with detail missing_folder and no response')
        }
        const status404 = byPath.get('single/status-404.ferro.json')
        if (
          !isObject(status404) ||
          status404.ok !== false ||
          status404.response?.status !== 404 ||
          status404.response?.statusText !== 'Not Found' ||
          'error' in status404
        ) {
          failures.push(
            'status-404 must be a failed request with a 404 Not Found response and no error',
          )
        }
        const status500 = byPath.get('single/status-500.ferro.json')
        if (
          !isObject(status500) ||
          status500.ok !== false ||
          status500.response?.status !== 500 ||
          status500.response?.statusText !== 'Internal Server Error' ||
          'error' in status500
        ) {
          failures.push(
            'status-500 must be a failed request with a 500 Internal Server Error response and no error',
          )
        }
        const timeout = byPath.get('single/timeout.ferro.json')
        if (
          !isObject(timeout) ||
          timeout.ok !== false ||
          'response' in timeout ||
          timeout.error?.code !== 'TIMEOUT' ||
          timeout.error?.message !== 'Request timed out'
        ) {
          failures.push('timeout must fail with TIMEOUT and Request timed out')
        }
        const connect = byPath.get('single/connect.ferro.json')
        if (
          !isObject(connect) ||
          connect.ok !== false ||
          'response' in connect ||
          connect.error?.code !== 'CONNECT' ||
          connect.error?.message !== 'Could not connect to the server' ||
          typeof connect.error?.detail !== 'string' ||
          connect.error.detail.length === 0
        ) {
          failures.push('connect must fail with CONNECT, message and non-empty detail')
        } else if (
          connect.error.detail.includes('http://') ||
          connect.error.detail.includes('https://') ||
          connect.error.detail.includes(String(closedPort))
        ) {
          failures.push('connect detail must not expose the target URL or closed port')
        }
        const websocket = byPath.get('single/websocket.ferro.json')
        if (
          !isObject(websocket) ||
          websocket.ok !== false ||
          'response' in websocket ||
          websocket.error?.code !== 'INVALID_INPUT' ||
          websocket.error?.message !== 'WebSocket requests are not supported in headless runs' ||
          typeof websocket.error?.path !== 'string' ||
          websocket.error.path.length === 0
        ) {
          failures.push('websocket must fail INVALID_INPUT with unsupported message and error.path')
        }
        const sse = byPath.get('single/sse.ferro.json')
        if (
          !isObject(sse) ||
          sse.ok !== false ||
          'response' in sse ||
          sse.error?.code !== 'INVALID_INPUT' ||
          sse.error?.message !== 'SSE requests are not supported in headless runs' ||
          typeof sse.error?.path !== 'string' ||
          sse.error.path.length === 0
        ) {
          failures.push('sse must fail INVALID_INPUT with unsupported message and error.path')
        }
        const tooLarge = byPath.get('single/too-large.ferro.json')
        if (
          !isObject(tooLarge) ||
          tooLarge.ok !== false ||
          'response' in tooLarge ||
          tooLarge.error?.code !== 'RESPONSE_TOO_LARGE' ||
          tooLarge.error?.message !== 'Response body is too large' ||
          tooLarge.error?.detail !== 'Limit: 10485760 bytes'
        ) {
          failures.push('too-large must fail RESPONSE_TOO_LARGE with exact Limit detail')
        }
        for (const successPath of [
          'single/ok.ferro.json',
          'single/override.ferro.json',
          'folder/a-ok.ferro.json',
          'folder/c-ok.ferro.json',
        ]) {
          const success = byPath.get(successPath)
          if (!isObject(success) || success.ok !== true || success.response?.status !== 200) {
            failures.push(`${successPath} must succeed with status 200`)
          }
        }
        reporter.check({
          id: 'cli-json-workspace-errors',
          name: 'Workspace run maps HTTP 404/500, timeout, connect, unsupported transport and size cap to exact item outcomes',
          pass: failures.length === 0,
          severity: 'P1',
          area: 'cli-error-mapping',
          repro: inv.run.command,
          expected:
            '404/500 carry responses without error; timeout/connect/unsupported/too-large carry exact INVALID_INPUT/TIMEOUT/CONNECT/RESPONSE_TOO_LARGE errors without leaking URLs',
          actual: {
            failures,
            observed: Object.fromEntries(
              [
                'single/missing.ferro.json',
                'single/status-404.ferro.json',
                'single/status-500.ferro.json',
                'single/timeout.ferro.json',
                'single/connect.ferro.json',
                'single/websocket.ferro.json',
                'single/sse.ferro.json',
                'single/too-large.ferro.json',
              ].map((key) => {
                const item = byPath.get(key)
                return [
                  key,
                  {
                    ok: item?.ok ?? null,
                    status: item?.response?.status ?? null,
                    errorCode: item?.error?.code ?? null,
                    errorMessage: item?.error?.message ?? null,
                  },
                ]
              }),
            ),
          },
          evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
          suspectedRootCause:
            'CLI failure classification or error redaction mapping diverged from the headless contract.',
          reproducible: true,
        })
      }

      {
        /** @type {string[]} */
        const failures = []
        const expectedSharedPaths = [
          '/echo/secret',
          '/echo?value=env-value',
          '/graphql',
          '/json',
          '/json',
          '/json',
          '/large',
          '/slow',
          '/status/404',
          '/status/500',
        ]
        const actualSharedPaths = entryPaths(sharedSlice)
        if (!sameSortedStrings(actualSharedPaths, expectedSharedPaths)) {
          failures.push(
            `loopback traffic must be exactly ${expectedSharedPaths.join(', ')}; got ${actualSharedPaths.join(', ')}`,
          )
        }
        const secretEntry = sharedSlice.find((entry) => entry.path === '/echo/secret')
        if (!secretEntry) {
          failures.push('default secret request did not reach loopback')
        } else {
          if (secretEntry.authPresent !== true)
            failures.push('default secret request lacked authorization')
          if (secretEntry.authMatchesExpected !== false) {
            failures.push('default secret should not match the override-secret expected digest')
          }
        }
        if (sharedSlice.some((entry) => entry.path.includes('/missing'))) {
          failures.push('missing-variable requests must not reach network')
        }
        if (sharedSlice.some((entry) => entry.path === '/events' || entry.path === '/socket')) {
          failures.push('unsupported WebSocket/SSE requests must not reach network')
        }
        if (graphqlSlice.length !== 1) {
          failures.push(`GraphQL loopback calls expected 1, got ${graphqlSlice.length}`)
        }
        if (
          stressSlice.length !== 1 ||
          stressSlice[0].method !== 'GET' ||
          stressSlice[0].path !== '/oversize'
        ) {
          failures.push(
            '10 MiB cap request must hit the stress server exactly once at GET /oversize',
          )
        }
        reporter.check({
          id: 'cli-json-workspace-network',
          name: 'Workspace run sends only executable requests to loopback and never sends invalid/missing/unsupported requests',
          pass: failures.length === 0,
          severity: 'P1',
          area: 'cli-network',
          repro: inv.run.command,
          expected:
            'Shared loopback receives exactly 10 expected entries (3 /json, /large, /echo/secret, /echo?value=env-value, /status/404, /status/500, /slow, /graphql), graphqlCalls +1, stress /oversize +1; invalid cases stay offline',
          actual: {
            failures,
            sharedPaths: actualSharedPaths,
            graphqlDelta: graphqlSlice.length,
            stressPaths: entryPaths(stressSlice),
          },
          evidence: { logPath: inv.run.logPath, durationMs: inv.run.durationMs },
          suspectedRootCause:
            'A validation failure still triggered network I/O or an expected executable request was skipped.',
          reproducible: true,
        })
      }
    }

    // Latency medians for single request, folder, large response and imported workspace.
    /** @type {Record<string, any>} */
    const latencyCategories = {}
    const sampleCount = options.runs

    /**
     * @param {string} category
     * @param {string} labelPrefix
     * @param {string[]} args
     * @param {string} expectedDescription
     * @param {(report: any) => string[]} validateReport
     */
    async function collectSamples(
      category,
      labelPrefix,
      args,
      expectedDescription,
      validateReport,
    ) {
      /** @type {number[]} */
      const durations = []
      /** @type {string[]} */
      const aggregateFailures = []
      /** @type {Array<Record<string, any>>} */
      const observations = []
      for (let index = 1; index <= sampleCount; index += 1) {
        const inv = await runJsonInvocation(
          `${labelPrefix}-${index}`,
          args,
          { cwd: fixture.root },
          runner,
        )
        durations.push(inv.run.durationMs)
        /** @type {string[]} */
        const sampleFailures = []
        if (inv.run.code === null && !Number.isFinite(inv.run.durationMs)) {
          sampleFailures.push('duration not finite')
        }
        if (!Number.isFinite(inv.run.durationMs)) sampleFailures.push('non-finite duration')
        sampleFailures.push(...validateReport(inv))
        observations.push({
          label: `${labelPrefix}-${index}`,
          durationMs: inv.run.durationMs,
          exitCode: inv.run.code,
          reportValid: inv.parsedOk && inv.schema.ok,
          failures: sampleFailures,
          logPath: inv.run.logPath,
        })
        for (const failure of sampleFailures) {
          aggregateFailures.push(`${labelPrefix}-${index}: ${failure}`)
        }
      }
      const latency = summarizeLatency(durations)
      latencyCategories[category] = latency
      reporter.check({
        id: `cli-latency-${category}`,
        name: `Latency samples for ${category} are valid (${sampleCount} runs)`,
        pass:
          latency.sampleCount === sampleCount &&
          latency.finiteCount === sampleCount &&
          aggregateFailures.length === 0,
        severity: 'P1',
        area: 'latency',
        repro: formatCliCommand(['run', ...args]),
        expected: `${sampleCount} valid runs producing finite wall-clock durations; ${expectedDescription}`,
        actual: {
          failures: aggregateFailures,
          summary: latency,
          observations,
        },
        evidence: { logs: observations.map((entry) => entry.logPath) },
        suspectedRootCause:
          'A sampled CLI run failed validation or did not produce a finite timing sample.',
        reproducible: true,
      })
      return { latency, observations, aggregateFailures }
    }

    await collectSamples(
      'oneRequest',
      'latency-one-request',
      ['run', 'single/ok.ferro.json', '--json'],
      'exit 0 RunReport with summary 1 total, 1 succeeded, 0 failed',
      (inv) => {
        /** @type {string[]} */
        const failures = []
        expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'one-request')
        const summaryValue = getSummary(inv.value)
        if (summaryValue.total !== 1 || summaryValue.succeeded !== 1 || summaryValue.failed !== 0) {
          failures.push('summary must be 1/1/0')
        }
        return failures
      },
    )

    await collectSamples(
      'folder',
      'latency-folder',
      ['run', 'folder', '--json'],
      'exit 1 RunReport with summary 3 total, 2 succeeded, 1 failed',
      (inv) => {
        /** @type {string[]} */
        const failures = []
        expectJsonEnvelope(inv.run, 1, inv, 'run', failures, 'folder')
        const summaryValue = getSummary(inv.value)
        if (summaryValue.total !== 3 || summaryValue.succeeded !== 2 || summaryValue.failed !== 1) {
          failures.push('summary must be 3 total, 2 succeeded, 1 failed')
        }
        if (
          !hasPath(inv.value, 'folder/a-ok.ferro.json', 'true') &&
          getResults(inv.value).length !== 3
        ) {
          failures.push('folder must return 3 results')
        }
        return failures
      },
    )

    await collectSamples(
      'largeResponse',
      'latency-large-response',
      ['run', 'single/large.ferro.json', '--json'],
      'exit 0 RunReport with truncated 1 MiB+17 response preview',
      (inv) => {
        /** @type {string[]} */
        const failures = []
        expectJsonEnvelope(inv.run, 0, inv, 'run', failures, 'large-response')
        const summaryValue = getSummary(inv.value)
        if (summaryValue.total !== 1 || summaryValue.succeeded !== 1 || summaryValue.failed !== 0) {
          failures.push('summary must be 1/1/0')
        }
        const result = getResults(inv.value)[0]
        const body = isObject(result) && isObject(result.response) ? result.response.body : null
        if (
          !isObject(body) ||
          body.totalBytes !== LARGE_BODY_BYTES ||
          body.previewTruncated !== true
        ) {
          failures.push(
            'large response body must report totalBytes 1 MiB+17 and previewTruncated true',
          )
        }
        return failures
      },
    )

    /** @type {Array<Record<string, any>>} */
    const importedObservations = []
    /** @type {number[]} */
    const importedDurations = []
    /** @type {string[]} */
    const importedFailures = []
    for (let index = 1; index <= sampleCount; index += 1) {
      const label = `latency-imported-${index}`
      const inv = await runJsonInvocation(
        label,
        ['run', '.', '--workspace', importedCopy.workspaceRoot, '--env', 'harness', '--json'],
        { cwd: runRoot, timeoutMs: 180_000 },
        runner,
      )
      importedDurations.push(inv.run.durationMs)
      /** @type {string[]} */
      const sampleFailures = []
      expectJsonEnvelope(inv.run, 1, inv, 'run', sampleFailures, 'imported')
      const report = inv.value
      const summaryValue = getSummary(report)
      const results = getResults(report)
      const failed = failedResultDetails(report)
      const failedPaths = failed.map((entry) => String(entry.path)).sort()
      const expectedFailedPaths = [...IMPORTED_EMPTY_URL_FILES].sort()
      if (summaryValue.total !== IMPORTED_EXPECTED_REQUESTS) {
        sampleFailures.push(
          `summary.total expected ${IMPORTED_EXPECTED_REQUESTS}, got ${summaryValue.total}`,
        )
      }
      if (summaryValue.succeeded !== 107) {
        sampleFailures.push(`summary.succeeded expected 107, got ${summaryValue.succeeded}`)
      }
      if (summaryValue.failed !== 2) {
        sampleFailures.push(`summary.failed expected 2, got ${summaryValue.failed}`)
      }
      if (results.length !== IMPORTED_EXPECTED_REQUESTS) {
        sampleFailures.push(
          `results length expected ${IMPORTED_EXPECTED_REQUESTS}, got ${results.length}`,
        )
      }
      if (!sameStrings(failedPaths, expectedFailedPaths)) {
        sampleFailures.push(
          `known F1 failed paths expected ${expectedFailedPaths.join(', ')}, got ${failedPaths.join(', ')}`,
        )
      }
      for (const item of failed) {
        if (!expectedFailedPaths.includes(String(item.path))) {
          sampleFailures.push(`unexpected failed imported path: ${item.path}`)
        }
        if (item.code !== 'INVALID_URL') {
          sampleFailures.push(
            `imported failed item ${item.path} code expected INVALID_URL, got ${item.code}`,
          )
        }
      }
      importedObservations.push({
        label,
        durationMs: inv.run.durationMs,
        exitCode: inv.run.code,
        reportValid: inv.parsedOk && inv.schema.ok,
        summary: summaryValue,
        failedPaths,
        failedDetails: failed,
        failures: sampleFailures,
        logPath: inv.run.logPath,
      })
      for (const failure of sampleFailures) {
        importedFailures.push(`${label}: ${failure}`)
      }
    }
    const importedLatency = summarizeLatency(importedDurations)
    latencyCategories.importedWorkspace = importedLatency
    reporter.check({
      id: 'cli-imported-baseline',
      name: 'Imported workspace matches the Agent 1 baseline with only the two known F1 empty-URL failures',
      pass: importedFailures.length === 0,
      severity: 'P1',
      area: 'imported-workspace',
      repro: formatCliCommand([
        'run',
        '.',
        '--workspace',
        importedCopy.workspaceRoot,
        '--env',
        'harness',
        '--json',
      ]),
      expected:
        'Exit 1, 109 total results, 107 succeeded, exactly the 2 known F1 files fail with INVALID_URL and no other failures',
      actual: {
        failures: importedFailures,
        observations: importedObservations.map((entry) => ({
          label: entry.label,
          exitCode: entry.exitCode,
          reportValid: entry.reportValid,
          summary: entry.summary,
          failedPaths: entry.failedPaths,
          failedDetails: entry.failedDetails,
        })),
      },
      evidence: { logs: importedObservations.map((entry) => entry.logPath) },
      suspectedRootCause:
        'Imported workspace execution deviated from the established Agent 1 counts or a new request failure appeared.',
      reproducible: true,
    })
    reporter.check({
      id: 'cli-latency-importedWorkspace',
      name: `Latency samples for importedWorkspace are finite (${sampleCount} runs)`,
      pass:
        importedLatency.sampleCount === sampleCount &&
        importedLatency.finiteCount === sampleCount &&
        importedObservations.every((entry) => entry.reportValid),
      severity: 'P2',
      area: 'latency',
      repro: formatCliCommand([
        'run',
        '.',
        '--workspace',
        importedCopy.workspaceRoot,
        '--env',
        'harness',
        '--json',
      ]),
      expected: `${sampleCount} valid imported-workspace runs with finite durations`,
      actual: {
        summary: importedLatency,
        observations: importedObservations.map((entry) => ({
          label: entry.label,
          durationMs: entry.durationMs,
          reportValid: entry.reportValid,
        })),
      },
      evidence: { logs: importedObservations.map((entry) => entry.logPath) },
      suspectedRootCause: 'Imported workspace sampling did not produce complete finite samples.',
      reproducible: true,
    })

    const firstImported = importedObservations[0]
    knownIssues = [
      {
        id: 'F1',
        classification: 'known-pre-existing',
        reportedAsNewFinding: false,
        area: 'imported-workspace',
        title: 'Imported workspace contains two request files with empty URLs',
        description:
          'Agent 1 imported baseline already records 109 request files with 107 successes and 2 failures caused by empty URL fields. These two failures are expected, are excluded from new findings, and are re-verified by this stress run.',
        files: [...IMPORTED_EMPTY_URL_FILES],
        expectedBaseline: {
          requestCount: IMPORTED_EXPECTED_REQUESTS,
          succeeded: 107,
          failed: 2,
        },
        observed: {
          summary: firstImported?.summary ?? null,
          failedDetails: firstImported?.failedDetails ?? [],
        },
        note: 'Any additional failure or changed count becomes a new check failure/finding.',
      },
    ]

    // Workspace immutability (CLI fixture, imported copy and Agent 1 source root).
    const fixtureAfter = await hashDirectoryTree(fixture.root)
    const importedCopyAfter = await hashDirectoryTree(importedCopy.workspaceRoot)
    const sourceAfter = await hashDirectoryTree(sourceInfo.root)
    const fixtureComparison = compareTreeHashes(fixtureBefore, fixtureAfter)
    const importedCopyComparison = compareTreeHashes(importedCopyBefore, importedCopyAfter)
    const sourceComparison = compareTreeHashes(sourceBefore, sourceAfter)
    /**
     * @param {string} id
     * @param {string} name
     * @param {any} comparison
     * @param {string} label
     * @param {string} command
     */
    function recordImmutabilityCheck(id, name, comparison, label, command) {
      /** @type {string[]} */
      const failures = []
      if (!comparison.unchanged) failures.push(`${label} tree hash changed`)
      if (!comparison.ferroapiUnchanged) failures.push(`${label} .ferroapi content changed`)
      reporter.check({
        id,
        name,
        pass: failures.length === 0,
        severity: 'P1',
        area: 'immutability',
        repro: command,
        expected: `${label} entire tree hash and .ferroapi digest are identical before and after CLI runs`,
        actual: { failures, comparison },
        evidence: { label },
        suspectedRootCause: 'Headless CLI execution modified workspace files or metadata.',
        reproducible: true,
      })
    }
    recordImmutabilityCheck(
      'cli-fixture-immutability',
      'CLI fixture workspace tree is unchanged after all headless runs',
      fixtureComparison,
      'cli-fixture',
      commandLog(),
    )
    recordImmutabilityCheck(
      'cli-imported-copy-immutability',
      'Imported workspace copy tree is unchanged after all headless runs',
      importedCopyComparison,
      'imported-copy',
      formatCliCommand([
        'run',
        '.',
        '--workspace',
        importedCopy.workspaceRoot,
        '--env',
        'harness',
        '--json',
      ]),
    )
    recordImmutabilityCheck(
      'cli-imported-source-immutability',
      'Agent 1 imported source workspace is untouched by this harness',
      sourceComparison,
      'imported-source',
      `source=${sourceInfo.root}`,
    )

    // Final combined secret audit across raw captures and persisted logs.
    const auditsBeforeFinal = summarizeAudits(reporter.audits)
    reporter.check({
      id: 'cli-all-secret-audits',
      name: 'All CLI stdout, stderr and persisted log audits are free of fake secrets',
      pass: auditsBeforeFinal.leakedAudits === 0,
      severity: 'P0',
      area: 'redaction',
      repro: formatCliCommand(['run', '.', '--json']),
      expected: 'Every raw stream and log audit reports leaked=false',
      actual: {
        totalAudits: auditsBeforeFinal.totalAudits,
        rawAudits: auditsBeforeFinal.rawAudits,
        logAudits: auditsBeforeFinal.logAudits,
        leakedAudits: auditsBeforeFinal.leakedAudits,
        leakedLabels: auditsBeforeFinal.leakedLabels,
        matchedSecretLabels: auditsBeforeFinal.matchedSecretLabels,
      },
      evidence: { logsDir, logs: reporter.logs },
      suspectedRootCause: 'A CLI output or persisted log exposed a configured fake secret value.',
      reproducible: true,
    })
    const finalAudits = summarizeAudits(reporter.audits)
    const ok = reporter.findings.length === 0 && !finalAudits.leaked
    const redactionSummary = {
      totalAudits: finalAudits.totalAudits,
      rawAudits: finalAudits.rawAudits,
      logAudits: finalAudits.logAudits,
      leakedAudits: finalAudits.leakedAudits,
      leakedLabels: finalAudits.leakedLabels,
      matchedSecretLabels: finalAudits.matchedSecretLabels,
      leaked: finalAudits.leaked,
      auditEntries: finalAudits.audits,
    }
    summary = {
      schemaVersion: 1,
      kind: KIND,
      ok,
      generatedAt: new Date().toISOString(),
      repoRoot,
      ferroBinary: ferroBin,
      runRoot,
      summaryPath,
      logsDir,
      samplesPerCategory: sampleCount,
      counts: {
        checks: reporter.checks.length,
        passedChecks: reporter.checks.filter((entry) => entry.pass).length,
        failedChecks: reporter.checks.filter((entry) => !entry.pass).length,
        findings: reporter.findings.length,
        knownIssues: knownIssues.length,
        logs: reporter.logs.length,
        cliInvocations: runner.runs.length,
      },
      server: {
        url: server.url,
        host: server.host,
        port: server.port,
        loopbackOnly: true,
        requestLogEntries: server.log.length,
        graphqlCalls: server.graphqlCalls.length,
        oversizeLogEntries: stressServer.log.length,
        oversizeUrl: stressServer.oversizeUrl,
        closedPort,
      },
      fixture: {
        workspaceRoot: fixture.root,
        workspaceName: 'FerroAPI Stress Fixture',
        totalRequests: fixture.totalRequests,
        requestPaths: fixture.requestPaths,
        folderPaths: fixture.folderPaths,
      },
      imported: {
        selectedFrom: sourceInfo.selectedFrom ?? sourceInfo.root,
        candidateCount: sourceInfo.candidateCount ?? 1,
        skippedCandidates: sourceInfo.skippedCandidates ?? [],
        root: sourceInfo.root,
        markerName: sourceInfo.markerName,
        defaultEnvironment: sourceInfo.defaultEnvironment,
        requestCount: sourceInfo.requestCount,
        nonEmptyUrlCount: sourceInfo.nonEmptyUrlCount,
        emptyUrlFiles: sourceInfo.emptyUrlFiles,
        placeholderKeys: sourceInfo.placeholderKeys,
        copy: importedCopy,
      },
      latency: {
        methodology: 'wall-clock durationMs of one complete CLI process invocation per sample',
        samplesPerCategory: sampleCount,
        categories: latencyCategories,
      },
      knownIssues,
      immutability: {
        cliFixture: { comparison: fixtureComparison },
        importedCopy: { comparison: importedCopyComparison },
        importedSource: { comparison: sourceComparison },
      },
      redaction: redactionSummary,
      checks: reporter.checks,
      findings: reporter.findings,
      resultFiles: {
        summary: summaryPath,
        logs: reporter.logs.map((entry) => entry.path),
      },
      logs: reporter.logs,
      runs: runner.runs,
      cleanup: {
        requested: options.cleanup,
        removed: false,
        runRoot,
      },
      errors: [],
    }
  } catch (error) {
    summary = {
      schemaVersion: 1,
      kind: KIND,
      ok: false,
      generatedAt: new Date().toISOString(),
      repoRoot,
      ferroBinary: runRoot ? undefined : undefined,
      runRoot,
      summaryPath,
      logsDir,
      errors: [
        {
          message: safeErrorText(error),
          stack:
            error instanceof Error
              ? maskSecrets(error.stack ?? '', baseSecretEntries())
              : undefined,
        },
      ],
      redaction: {
        audits: reporter.audits,
      },
      checks: reporter.checks,
      findings: reporter.findings,
      logs: reporter.logs,
      cleanup: { requested: options.cleanup, removed: false, runRoot },
    }
    process.stderr.write(`${safeErrorText(error)}\n`)
    return 1
  } finally {
    if (stressServer) {
      try {
        await stressServer.close()
      } catch {
        // Closing a fixture server must not hide the primary failure.
      }
    }
    if (server) {
      try {
        await server.close()
      } catch {
        // Closing a fixture server must not hide the primary failure.
      }
    }
  }

  const hadErrors = Array.isArray(summary.errors) && summary.errors.length > 0
  /** @type {Record<string, any>} */
  const finalSummary = {
    ...summary,
    summaryPath,
    resultFiles: {
      summary: summaryPath,
      logs: reporter.logs.map((entry) => entry.path),
    },
    logs: reporter.logs,
    checks: reporter.checks,
    findings: reporter.findings,
    redaction: {
      ...summarizeAudits(reporter.audits),
      auditEntries: reporter.audits,
    },
    cleanup: {
      requested: options.cleanup,
      removed: false,
      runRoot,
    },
  }
  if (options.cleanup) {
    finalSummary.cleanup.removed = true
    await removeOwnedRunRoot(runRoot)
  } else {
    await writeFile(
      summaryPath,
      `${maskSecrets(JSON.stringify(finalSummary, null, 2), secretEntries)}\n`,
      'utf8',
    )
  }
  process.stdout.write(`${maskSecrets(JSON.stringify(finalSummary, null, 2), secretEntries)}\n`)
  if (options.cleanup) {
    process.stderr.write(`Removed harness-owned temp run root: ${runRoot}\n`)
  }
  return hadErrors || !finalSummary.ok ? 1 : 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    const text = safeErrorText(error)
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: KIND,
          ok: false,
          error: {
            message: text,
            stack:
              error instanceof Error
                ? maskSecrets(error.stack ?? '', baseSecretEntries())
                : undefined,
          },
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = 1
  })
