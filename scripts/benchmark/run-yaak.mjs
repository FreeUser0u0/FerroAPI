#!/usr/bin/env node
// @ts-check
// CLI for the pinned Yaak benchmark: fetch verified release assets, prepare
// the isolated local CLI, collect schema-valid evidence, and optionally run
// the installer lifecycle smoke test under the external artifact root.

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { installSmokeReportPath, runCollect, runInstallSmoke } from './lib/yaak-driver.mjs'
import {
  YAAK_PIN,
  assertOutputOutsideRepo,
  assertSafeYaakRoot,
  defaultYaakRoot,
  fetchYaakAssets,
  setupYaakCli,
} from './lib/yaak-pin.mjs'

export const HELP_TEXT = `Usage: node scripts/benchmark/run-yaak.mjs <mode> [options]

Runs the pinned Yaak ${YAAK_PIN.version} benchmark against loopback servers
using an isolated --data-dir. Nothing is written inside the repository.

Modes:
  fetch           Download and verify the pinned installer, signature and
                  latest.json, then install @yaakapp/cli@${YAAK_PIN.version}
                  locally under <root>/cli (never globally).
  collect         Collect schema-valid Yaak ToolEvidence (P1-P4, I1-I4, C1-C3,
                  U1-U2, E1-E5) using only the isolated data directory.
  install-smoke   Verify the installer digest, silently install per-user into
                  <root>/app, launch-check, uninstall, and document leftovers.
                  Refuses to run if any existing Yaak profile/install exists.
  all             fetch, then install-smoke, then collect. Requires
                  --allow-install because it executes the pinned installer.

Common options:
  --root <dir>              Artifact root outside the repository
                            (default: ${defaultYaakRoot()})
  -h, --help                Show this help text and exit

fetch options:
  --force                   Re-download assets and reinstall the local CLI

install-smoke options:
  --uninstall-only          Run only the uninstaller under <root>/app to
                            recover from an interrupted smoke test

collect options:
  --corpus <dir>            Corpus root (default: manifest defaultCorpusRoot)
  --out <file>              Evidence JSON output (default: <root>/evidence/yaak-evidence.json;
                            must be outside the repository)
  --runs <n>                Cold single-request repetitions for U1 (default: 10)
  --app-install-dir <dir>   Installed Yaak app directory for U1 footprint
  --skip-heavy              Skip slow multi-artifact fidelity/import timings
  --mcp-ready               Note that an MCP server was started manually for C2
  --mcp-url <url>           MCP endpoint to probe (default: http://127.0.0.1:64343/mcp)

all options:
  --allow-install           Required to execute the pinned installer
  --force                   Re-download assets and reinstall the local CLI
  --skip-heavy              Passed to collect
  --runs <n>                Passed to collect
  --corpus <dir>            Passed to collect
  --out <file>              Passed to collect
  --app-install-dir <dir>   Passed to collect
  --mcp-ready               Passed to collect
  --mcp-url <url>           Passed to collect

Exit codes:
  0  Mode completed (collect writes evidence even when checks fail/unverified)
  1  Catastrophic failure, missing prerequisites, or install-smoke did not complete
  2  Usage error or unsafe path

Examples:
  node scripts/benchmark/run-yaak.mjs fetch
  node scripts/benchmark/run-yaak.mjs collect --runs 10
  node scripts/benchmark/run-yaak.mjs install-smoke
  node scripts/benchmark/run-yaak.mjs all --allow-install
`

class YaakUsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'YaakUsageError'
  }
}

/**
 * @typedef {'fetch' | 'install-smoke' | 'collect' | 'all'} YaakMode
 */

/**
 * @typedef {object} YaakArgs
 * @property {'run'} kind
 * @property {YaakMode} mode
 * @property {string} root
 * @property {boolean} force
 * @property {boolean} uninstallOnly
 * @property {string | null} corpus
 * @property {string | null} out
 * @property {number | null} runs
 * @property {string | null} appInstallDir
 * @property {boolean} skipHeavy
 * @property {boolean} mcpReady
 * @property {string | null} mcpUrl
 * @property {boolean} allowInstall
 */

/** @typedef {{ kind: 'help' }} HelpArgs */

const MODES = /** @type {readonly YaakMode[]} */ (
  Object.freeze(['fetch', 'install-smoke', 'collect', 'all'])
)

/** @type {Record<YaakMode, readonly string[]>} */
const MODE_FLAGS = {
  fetch: ['root', 'force'],
  'install-smoke': ['root', 'uninstall-only'],
  collect: [
    'root',
    'corpus',
    'out',
    'runs',
    'app-install-dir',
    'skip-heavy',
    'mcp-ready',
    'mcp-url',
  ],
  all: [
    'root',
    'force',
    'allow-install',
    'corpus',
    'out',
    'runs',
    'app-install-dir',
    'skip-heavy',
    'mcp-ready',
    'mcp-url',
  ],
}

const VALUE_FLAGS = new Set(['root', 'corpus', 'out', 'runs', 'app-install-dir', 'mcp-url'])
const BOOLEAN_FLAGS = new Set([
  'force',
  'uninstall-only',
  'skip-heavy',
  'mcp-ready',
  'allow-install',
])

/**
 * @param {string[]} argv
 * @returns {YaakArgs | HelpArgs}
 */
export function parseYaakArgs(argv) {
  if (argv.some((arg) => arg === '--help' || arg === '-h')) {
    return { kind: 'help' }
  }
  /** @type {YaakMode | null} */
  let mode = null
  /** @type {Record<string, string | boolean>} */
  const raw = {}
  /** @type {Set<string>} */
  const seen = new Set()

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) {
      continue
    }
    if (!arg.startsWith('--')) {
      if (mode !== null) {
        throw new YaakUsageError(`Unexpected argument: ${arg}`)
      }
      if (arg !== 'fetch' && arg !== 'install-smoke' && arg !== 'collect' && arg !== 'all') {
        throw new YaakUsageError(`Unknown mode "${arg}". Expected one of: ${MODES.join(', ')}`)
      }
      mode = arg
      continue
    }
    const equalsIndex = arg.indexOf('=')
    const flagName = equalsIndex >= 0 ? arg.slice(2, equalsIndex) : arg.slice(2)
    if (seen.has(flagName)) {
      throw new YaakUsageError(`Option --${flagName} was provided more than once`)
    }
    seen.add(flagName)
    if (BOOLEAN_FLAGS.has(flagName)) {
      if (equalsIndex >= 0) {
        throw new YaakUsageError(`Option --${flagName} does not take a value`)
      }
      raw[flagName] = true
      continue
    }
    if (!VALUE_FLAGS.has(flagName)) {
      throw new YaakUsageError(`Unknown option: --${flagName}`)
    }
    let value
    if (equalsIndex >= 0) {
      value = arg.slice(equalsIndex + 1)
    } else {
      value = argv[index + 1]
      index += 1
    }
    if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) {
      throw new YaakUsageError(`Option --${flagName} requires a value`)
    }
    raw[flagName] = value
  }

  if (mode === null) {
    throw new YaakUsageError('Missing mode. Expected one of: fetch, install-smoke, collect, all')
  }
  const allowed = MODE_FLAGS[mode]
  for (const flagName of Object.keys(raw)) {
    if (!allowed.includes(flagName)) {
      throw new YaakUsageError(`Option --${flagName} is not valid for mode "${mode}"`)
    }
  }

  const rootInput = typeof raw.root === 'string' ? raw.root : defaultYaakRoot()
  let root
  try {
    root = assertSafeYaakRoot(rootInput)
  } catch (error) {
    throw new YaakUsageError(
      `Invalid --root path: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let out = null
  if (typeof raw.out === 'string') {
    try {
      out = assertOutputOutsideRepo(raw.out)
    } catch (error) {
      throw new YaakUsageError(
        `Invalid --out path: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  let runs = null
  if (typeof raw.runs === 'string') {
    if (!/^[0-9]+$/.test(raw.runs)) {
      throw new YaakUsageError('Option --runs must be a positive integer')
    }
    const parsed = Number(raw.runs)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new YaakUsageError('Option --runs must be between 1 and 100')
    }
    runs = parsed
  }

  /** @type {string | null} */
  let appInstallDir = null
  if (typeof raw['app-install-dir'] === 'string') {
    appInstallDir = path.resolve(raw['app-install-dir'])
  }

  /** @type {string | null} */
  let mcpUrl = null
  if (typeof raw['mcp-url'] === 'string') {
    try {
      const url = new URL(raw['mcp-url'])
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('only http(s) URLs are supported')
      }
      mcpUrl = url.toString()
    } catch (error) {
      throw new YaakUsageError(
        `Invalid --mcp-url: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  if (mode === 'all' && raw['allow-install'] !== true) {
    throw new YaakUsageError(
      'Mode "all" executes the pinned installer; pass --allow-install to confirm',
    )
  }

  return {
    kind: 'run',
    mode,
    root,
    force: raw.force === true,
    uninstallOnly: raw['uninstall-only'] === true,
    corpus: typeof raw.corpus === 'string' ? path.resolve(raw.corpus) : null,
    out,
    runs,
    appInstallDir,
    skipHeavy: raw['skip-heavy'] === true,
    mcpReady: raw['mcp-ready'] === true,
    mcpUrl,
    allowInstall: raw['allow-install'] === true,
  }
}

/**
 * @typedef {object} YaakRunDeps
 * @property {(message: string) => void} [log]
 * @property {(message: string) => void} [errorLog]
 * @property {typeof fetchYaakAssets} [fetchAssets]
 * @property {typeof setupYaakCli} [setupCli]
 * @property {typeof runInstallSmoke} [installSmoke]
 * @property {typeof runCollect} [collect]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {typeof fetch} [fetchFn]
 * @property {() => Date} [clock]
 * @property {(command: string, args: string[], options?: any) => Promise<any>} [runCommand]
 * @property {string} [nodePath]
 */

/**
 * @param {YaakArgs} args
 * @param {YaakRunDeps} [deps]
 * @returns {Promise<number>}
 */
export async function runYaakCommand(args, deps = {}) {
  const log = deps.log ?? ((message) => console.log(message))
  const fetchAssets = deps.fetchAssets ?? fetchYaakAssets
  const setupCli = deps.setupCli ?? setupYaakCli
  const installSmoke = deps.installSmoke ?? runInstallSmoke
  const collect = deps.collect ?? runCollect
  const root = args.root

  /**
   * @returns {Promise<void>}
   */
  const runFetch = async () => {
    const assets = await fetchAssets({
      root,
      log: (message) => log(`[fetch] ${message}`),
      fetchFn: deps.fetchFn,
      force: args.force,
    })
    const installer = assets.assets.find((asset) => asset.role === 'installer')
    log(
      `[fetch] assets verified under ${assets.assetsDir} (installer ${
        installer ? `${installer.sha256} ${installer.sizeBytes} bytes` : 'unknown'
      })`,
    )
    const cli = await setupCli({
      root,
      log: (message) => log(`[cli] ${message}`),
      env: deps.env ?? process.env,
      runCommand: deps.runCommand,
      force: args.force,
    })
    log(
      `[fetch] local CLI ready: ${YAAK_PIN.cli.specifier} at ${cli.cliPath} (version ${cli.version})`,
    )
  }

  /**
   * @returns {Promise<{ completed: boolean, report: Record<string, any> }>}
   */
  const runSmoke = async () => {
    const report = await installSmoke({
      root,
      uninstallOnly: args.uninstallOnly,
      runCommand: deps.runCommand,
      clock: deps.clock,
      env: deps.env ?? process.env,
      log: (message) => log(`[install-smoke] ${message}`),
    })
    const status = String(report.status ?? 'unknown')
    const reportPath = installSmokeReportPath(root)
    log(`[install-smoke] status=${status} report=${reportPath}`)
    if (status === 'skipped') {
      log(`[install-smoke] skipped: ${String(report.error ?? 'existing Yaak state detected')}`)
    } else if (status !== 'completed') {
      log(`[install-smoke] failed: ${String(report.error ?? 'see report for details')}`)
    }
    return { completed: status === 'completed', report }
  }

  /**
   * @returns {Promise<void>}
   */
  const runCollectMode = async () => {
    const result = await collect({
      root,
      corpusRoot: args.corpus ?? undefined,
      out: args.out ?? undefined,
      runs: args.runs ?? undefined,
      appInstallDir: args.appInstallDir ?? undefined,
      skipHeavy: args.skipHeavy,
      mcpReady: args.mcpReady,
      mcpUrl: args.mcpUrl ?? undefined,
      env: deps.env ?? process.env,
      fetchFn: deps.fetchFn,
      clock: deps.clock,
      runCommand: deps.runCommand,
      nodePath: deps.nodePath,
      log: (message) => log(`[collect] ${message}`),
    })
    const counts = { pass: 0, fail: 0, unverified: 0, na: 0 }
    for (const observation of result.evidence.observations) {
      counts[observation.status] += 1
    }
    log(
      `[collect] run ${result.runId}: pass=${counts.pass} fail=${counts.fail} unverified=${counts.unverified} na=${counts.na} criticalFailures=${result.evidence.criticalFailures.length}`,
    )
    log(`[collect] evidence: ${result.outPath}`)
    log(`[collect] summary: ${result.summaryPath}`)
    log(`[collect] log: ${result.logPath}`)
  }

  if (args.mode === 'fetch') {
    await runFetch()
    return 0
  }
  if (args.mode === 'install-smoke') {
    const smoke = await runSmoke()
    return smoke.completed ? 0 : 1
  }
  if (args.mode === 'collect') {
    await runCollectMode()
    return 0
  }

  // mode === 'all'
  if (!args.allowInstall) {
    throw new YaakUsageError(
      'Mode "all" executes the pinned installer; pass --allow-install to confirm',
    )
  }
  await runFetch()
  const smoke = await runSmoke()
  await runCollectMode()
  if (!smoke.completed) {
    log('[all] collect completed, but install-smoke did not complete; see the report above')
  }
  return 0
}

/**
 * @param {string[]} argv
 * @param {YaakRunDeps} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const log = deps.log ?? ((message) => console.log(message))
  const errorLog = deps.errorLog ?? ((message) => console.error(message))
  try {
    const parsed = parseYaakArgs(argv)
    if (parsed.kind === 'help') {
      log(HELP_TEXT)
      return 0
    }
    return await runYaakCommand(parsed, deps)
  } catch (error) {
    if (error instanceof YaakUsageError) {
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
