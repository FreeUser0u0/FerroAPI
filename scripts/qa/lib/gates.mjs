// @ts-check
// Quality gate and release verification steps. Each command is recorded with
// its real exit code and duration. The default harness never runs installer
// lifecycle checks.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { runCargo, runNode, runPnpm } from './exec.mjs'
import { truncate } from './report.mjs'

const MANIFEST = 'src-tauri/Cargo.toml'

/**
 * @param {string} stdout
 * @param {string} stderr
 * @param {number} max
 */
function tailOutput(stdout, stderr, max = 3000) {
  const combined = [stdout.trimEnd(), stderr.trimEnd()].filter((part) => part.length > 0).join('\n')
  if (combined.length <= max) {
    return combined
  }
  return `...${combined.slice(combined.length - max)}`
}

/**
 * @param {string} lastLine
 */
function firstMeaningfulLine(output) {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return lines.length > 0 ? lines[lines.length - 1] : null
}

/**
 * @param {import('./report.mjs').QaReport} report
 * @param {string} repo
 * @param {(title: string, fn: () => Promise<void>) => Promise<void>} runStep
 */
export async function runGateSteps(report, repo, runStep) {
  /** @type {Array<{ id: string, title: string, command: string[], kind: 'pnpm' | 'cargo' | 'node' }>} */
  const gates = [
    { id: 'gate.frontend.test', title: 'Frontend unit tests', command: ['test:run'], kind: 'pnpm' },
    {
      id: 'gate.frontend.typecheck',
      title: 'Frontend typecheck',
      command: ['typecheck'],
      kind: 'pnpm',
    },
    { id: 'gate.frontend.lint', title: 'Frontend lint', command: ['lint'], kind: 'pnpm' },
    {
      id: 'gate.frontend.format',
      title: 'Prettier format check',
      command: ['format:check'],
      kind: 'pnpm',
    },
    {
      id: 'gate.frontend.build',
      title: 'Frontend production build',
      command: ['build'],
      kind: 'pnpm',
    },
    {
      id: 'gate.rust.fmt',
      title: 'Rust format check',
      command: ['fmt', '--manifest-path', MANIFEST, '--check'],
      kind: 'cargo',
    },
    {
      id: 'gate.rust.clippy',
      title: 'Rust clippy (deny warnings)',
      command: ['clippy', '--manifest-path', MANIFEST, '--all-targets', '--', '-D', 'warnings'],
      kind: 'cargo',
    },
    {
      id: 'gate.rust.test',
      title: 'Rust tests',
      command: ['test', '--manifest-path', MANIFEST],
      kind: 'cargo',
    },
    {
      id: 'gate.rust.build-cli',
      title: 'Build ferro CLI binary',
      command: ['build', '--manifest-path', MANIFEST, '--bin', 'ferro'],
      kind: 'cargo',
    },
  ]

  for (const gate of gates) {
    await runStep(gate.id, async () => {
      const started = Date.now()
      const result =
        gate.kind === 'pnpm'
          ? await runPnpm(gate.command, { cwd: repo, timeoutMs: 10 * 60 * 1000 })
          : gate.kind === 'cargo'
            ? await runCargo(gate.command, { cwd: repo, timeoutMs: 10 * 60 * 1000 })
            : await runNode(gate.command, { cwd: repo, timeoutMs: 10 * 60 * 1000 })
      const commandText =
        gate.kind === 'pnpm'
          ? `pnpm ${gate.command.join(' ')}`
          : gate.kind === 'cargo'
            ? `cargo ${gate.command.join(' ')}`
            : `node ${gate.command.join(' ')}`
      const output = tailOutput(result.stdout, result.stderr)
      const failed =
        result.error !== null ||
        result.timedOut ||
        result.overflow ||
        result.code !== 0 ||
        output.includes('panicked at')
      report.addStep({
        id: gate.id,
        suite: 'gates',
        title: gate.title,
        status: failed ? 'fail' : 'pass',
        command: commandText,
        exitCode: result.code,
        durationMs: Date.now() - started,
        detail: firstMeaningfulLine(result.stdout) ?? firstMeaningfulLine(result.stderr),
        error: failed
          ? result.error
            ? result.error.message
            : result.timedOut
              ? 'Command timed out'
              : result.overflow
                ? 'Command output exceeded buffer'
                : `Exit code ${result.code}\n${output}`
          : null,
        evidence: failed ? truncate(output, 6000) : null,
      })
      return undefined
    })
  }

  // Release verification only when all four Windows artifacts exist.
  const version = await readPackageVersion(repo)
  const releaseDir = path.join(repo, 'src-tauri', 'target', 'release')
  const bundleDir = path.join(releaseDir, 'bundle')
  const expectedArtifacts = [
    path.join(releaseDir, 'FerroAPI.exe'),
    path.join(releaseDir, 'ferro.exe'),
    path.join(bundleDir, 'nsis', `FerroAPI_${version}_x64-setup.exe`),
    path.join(bundleDir, 'msi', `FerroAPI_${version}_x64_en-US.msi`),
  ]
  const missing = expectedArtifacts.filter((artifact) => !existsSync(artifact))

  const releaseSteps = [
    {
      id: 'gate.release.verify-package',
      title: 'Verify Windows package (pnpm verify:package)',
      args: ['verify:package'],
      kind: /** @type {'pnpm'} */ ('pnpm'),
    },
    {
      id: 'gate.release.checksums',
      title: 'Verify release checksum sidecars',
      args: ['scripts/windows/release-checksums.mjs', '--verify'],
      kind: /** @type {'node'} */ ('node'),
    },
  ]

  for (const step of releaseSteps) {
    await runStep(step.id, async () => {
      if (missing.length > 0) {
        report.addStep({
          id: step.id,
          suite: 'gates',
          title: step.title,
          status: 'skip',
          skippedReason: `Release artifacts are incomplete (${missing
            .map((entry) => path.relative(repo, entry))
            .join(', ')})`,
        })
        return undefined
      }

      const started = Date.now()
      const result =
        step.kind === 'pnpm'
          ? await runPnpm(step.args, { cwd: repo, timeoutMs: 5 * 60 * 1000 })
          : await runNode(step.args, { cwd: repo, timeoutMs: 5 * 60 * 1000 })
      const output = tailOutput(result.stdout, result.stderr)
      const failed =
        result.error !== null || result.timedOut || result.code !== 0 || result.overflow
      const commandText =
        step.kind === 'pnpm' ? `pnpm ${step.args.join(' ')}` : `node ${step.args.join(' ')}`
      report.addStep({
        id: step.id,
        suite: 'gates',
        title: step.title,
        status: failed ? 'fail' : 'pass',
        command: commandText,
        exitCode: result.code,
        durationMs: Date.now() - started,
        detail: firstMeaningfulLine(result.stdout) ?? firstMeaningfulLine(result.stderr),
        error: failed
          ? result.error
            ? result.error.message
            : `Exit code ${result.code}\n${output}`
          : null,
        evidence: failed ? truncate(output, 6000) : null,
      })
      return undefined
    })
  }
}

/**
 * @param {string} repo
 * @returns {Promise<string>}
 */
async function readPackageVersion(repo) {
  const raw = await readFile(path.join(repo, 'package.json'), 'utf8')
  const parsed = JSON.parse(raw)
  return typeof parsed.version === 'string' ? parsed.version : '0.1.0'
}
