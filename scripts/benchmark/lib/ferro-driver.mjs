// @ts-check
// Core FerroAPI benchmark evidence collector. Runs every runtime check group
// against the release binary and the pinned Step 2 real-world harness.

import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { runCommand } from '../../realworld/lib/exec.mjs'
import { sha256File, sha256Text } from '../../realworld/lib/fs-util.mjs'
import {
  buildRuntimeManifest,
  loadManifest,
  manifestPath,
  resolveCorpusRoot,
  resolveGeneratedRoot,
  verifyCorpus,
} from '../../realworld/lib/manifest.mjs'
import { createTempRunRoot, removeOwnedRunRoot } from '../../realworld/lib/workspace.mjs'
import { baseSecretEntries } from '../../realworld/stress/lib/fixtures.mjs'
import { collectCliGroup } from './ferro-cli.mjs'
import { collectE2eGroup } from './ferro-e2e.mjs'
import { collectHttpGroup } from './ferro-http.mjs'
import { collectImportGroup } from './ferro-import.mjs'
import { collectMcpGroup } from './ferro-mcp.mjs'
import { createFakeSecret, findSecrets, redactValue, sanitizeDetail } from './measure.mjs'
import { listChecks, RUBRIC } from './rubric.mjs'

/**
 * @typedef {import('./ferro-shared.mjs').FerroContext} FerroContext
 */

/**
 * Locate the FerroAPI binary: explicit flag, FERRO_BIN, release, then debug.
 * @param {string} repoRoot
 * @param {string | null} explicitPath
 * @returns {Promise<string>}
 */
export async function resolveFerroBinary(repoRoot, explicitPath) {
  const configured = explicitPath ?? process.env.FERRO_BIN ?? null
  if (configured && configured.trim().length > 0) {
    return path.resolve(configured)
  }
  const candidates = [
    path.join(repoRoot, 'src-tauri', 'target', 'release', 'ferro.exe'),
    path.join(repoRoot, 'src-tauri', 'target', 'debug', 'ferro.exe'),
  ]
  for (const candidate of candidates) {
    try {
      await sha256File(candidate)
      return candidate
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error(
    `FerroAPI binary not found. Set FERRO_BIN or build release ferro.exe. Checked: ${candidates.join(', ')}`,
  )
}

/**
 * @param {string} checkId
 * @returns {boolean}
 */
function isSafetyCriticalCheck(checkId) {
  const criterionId = checkId.split('.')[0]
  for (const area of RUBRIC.areas) {
    for (const criterion of area.criteria) {
      if (criterion.id === criterionId) {
        return criterion.safetyCritical === true
      }
    }
  }
  return false
}

/**
 * Determine tool version from `ferro --version`.
 * @param {string} ferroBin
 * @returns {Promise<string>}
 */
async function detectVersion(ferroBin) {
  const result = await runCommand(ferroBin, ['--version'], { timeoutMs: 10_000 })
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(result.stdout)
  if (result.code === 0 && match) {
    return match[1]
  }
  return '0.1.0'
}

/**
 * @param {string} repoRoot
 * @returns {Promise<string | undefined>}
 */
async function detectRepoCommit(repoRoot) {
  const result = await runCommand('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    timeoutMs: 10_000,
  })
  const value = result.stdout.trim().toLowerCase()
  return result.code === 0 && /^[0-9a-f]{7,40}$/.test(value) ? value : undefined
}

/**
 * Collect complete schema-valid ToolEvidence for FerroAPI.
 * @param {{
 *   repoRoot: string,
 *   ferroBin?: string | null,
 *   corpusRoot?: string | null,
 *   runs?: number,
 *   keepTemp?: boolean,
 *   skipInstallSmoke?: boolean,
 * }} options
 */
export async function runCollect(options) {
  const repoRoot = path.resolve(options.repoRoot)
  const runs = Math.max(1, Math.min(10, Number.isInteger(options.runs) ? Number(options.runs) : 1))
  const ferroBin = await resolveFerroBinary(repoRoot, options.ferroBin ?? null)
  const manifest = await loadManifest(repoRoot)
  const corpusRoot = resolveCorpusRoot(manifest, repoRoot, options.corpusRoot ?? null)
  const verification = await verifyCorpus({ manifest, repoRoot, corpusRoot })
  const generatedRoot = resolveGeneratedRoot(repoRoot, manifest)
  const runId = `ferroapi-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  const startedAt = new Date().toISOString()
  const runRoot = await createTempRunRoot('benchmark')
  const generatedSecret = createFakeSecret('benchmark')
  const secrets = [
    ...baseSecretEntries(),
    { label: 'generated-secret-token', value: generatedSecret.value },
  ]
  /** @type {FerroContext} */
  const ctx = {
    repoRoot,
    ferroBin,
    corpusRoot,
    generatedRoot,
    runRoot,
    manifest,
    runs,
    skipInstallSmoke: options.skipInstallSmoke === true,
    secrets,
    expectedSecretDigest: sha256Text(generatedSecret.value),
    observations: new Map(),
    leaks: [],
    artifacts: [],
  }

  try {
    /** @type {Array<[string, (context: FerroContext) => Promise<void>]>} */
    const groups = [
      ['http', collectHttpGroup],
      ['import', collectImportGroup],
      ['cli', collectCliGroup],
      ['mcp', collectMcpGroup],
      ['e2e', collectE2eGroup],
    ]
    for (const [label, collect] of groups) {
      try {
        await collect(ctx)
      } catch (error) {
        // Missing checks are filled as unverified below; keep other groups running.
        process.stderr.write(
          `[ferro-benchmark] ${label} group error: ${sanitizeDetail(error instanceof Error ? error.message : String(error), secrets)}\n`,
        )
      }
    }

    const nonManual = listChecks().filter((entry) => !entry.manualOnly)
    for (const entry of nonManual) {
      if (!ctx.observations.has(entry.checkId)) {
        ctx.observations.set(entry.checkId, {
          criterionId: entry.criterionId,
          checkId: entry.checkId,
          status: 'unverified',
          evidenceLabel: 'unverified',
          detail: 'No runtime verification result was recorded for this check.',
        })
      }
    }

    const observations = nonManual
      .map((entry) => ctx.observations.get(entry.checkId))
      .filter((entry) => entry !== undefined)
    /** @type {import('./evidence-schema.mjs').CriticalFailure[]} */
    const criticalFailures = []
    for (const observation of observations) {
      if (observation.status === 'fail' && isSafetyCriticalCheck(observation.checkId)) {
        criticalFailures.push({
          criterionId: observation.criterionId,
          checkId: observation.checkId,
          description: String(observation.detail).slice(0, 2000),
          evidenceLabel: 'verified-runtime',
        })
      }
    }

    const version = await detectVersion(ferroBin)
    const commit = await detectRepoCommit(repoRoot)
    const binarySha256 = await sha256File(ferroBin)
    const manifestSha = await sha256File(manifestPath(repoRoot))
    /** @type {import('./evidence-schema.mjs').ToolEvidence} */
    const evidence = {
      schemaVersion: 1,
      tool: {
        id: 'ferroapi',
        name: 'FerroAPI',
        version,
        ...(commit ? { commit } : {}),
        binarySha256,
        notes: `Release/debug binary verified at ${ferroBin}; loopback-only runtime collection.`,
      },
      run: {
        id: runId,
        startedAt,
        finishedAt: new Date().toISOString(),
        host: {
          platform: process.platform,
          arch: process.arch,
          release: os.release(),
          node: process.version,
        },
        ...(commit ? { repoCommit: commit } : {}),
        corpusManifestSha256: manifestSha,
        environment: {
          runs,
          corpusFiles: verification.repositoryFiles,
          generatedFiles: verification.generatedFiles,
          binaryKind: ferroBin.includes(`${path.sep}release${path.sep}`) ? 'release' : 'custom',
          tempRunRootKept: options.keepTemp === true,
        },
      },
      observations,
      criticalFailures,
    }

    const clean = redactValue(evidence, secrets)
    const leaked = findSecrets(clean, secrets)
    if (leaked.leaked) {
      throw new Error(
        `Evidence still contains fake secrets after redaction: ${leaked.matchedSecretLabels.join(', ')}`,
      )
    }
    return clean
  } finally {
    if (options.keepTemp !== true) {
      await removeOwnedRunRoot(runRoot).catch(() => {})
    } else {
      process.stderr.write(`[ferro-benchmark] kept temp run root: ${runRoot}\n`)
    }
  }
}

/**
 * Build the runtime manifest for the Rust corpus test.
 * @param {FerroContext} ctx
 * @returns {any}
 */
export function runtimeManifestFor(ctx) {
  return buildRuntimeManifest({
    manifest: ctx.manifest,
    repoRoot: ctx.repoRoot,
    corpusRoot: ctx.corpusRoot,
    runs: ctx.runs,
  })
}
