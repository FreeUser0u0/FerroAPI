// @ts-check
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getWindowsArtifactPaths } from './lib/artifacts.mjs'
import { verifyArtifactChecksum, writeArtifactChecksum } from './lib/checksums.mjs'
import { loadVersions } from './lib/versions.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const USAGE = `Usage: node scripts/windows/release-checksums.mjs [--verify] [--help]

Generate SHA-256 sidecars (<artifact>.sha256) next to all four Windows release
artifacts (GUI executable, CLI executable, NSIS installer, MSI installer), or
verify the existing sidecars with --verify. Sidecars are build output and are
not committed.

Options:
  --verify   Verify existing sidecars without writing files.
  --help     Show this help.
`

/**
 * @returns {Promise<Array<{ label: string, filePath: string }>>}
 */
async function resolveArtifacts() {
  const report = await loadVersions(REPO_ROOT)
  if (!report.check.ok) {
    throw new Error(report.check.errors.join('\n'))
  }
  const paths = getWindowsArtifactPaths(REPO_ROOT, report.check.version)
  return [
    { label: 'GUI executable', filePath: paths.guiExe },
    { label: 'CLI executable', filePath: paths.cliExe },
    { label: 'NSIS installer', filePath: paths.nsisInstaller },
    { label: 'MSI installer', filePath: paths.msiInstaller },
  ]
}

/**
 * @param {string[]} errors
 * @returns {Promise<number>}
 */
async function generate(errors) {
  let artifacts
  try {
    artifacts = await resolveArtifacts()
  } catch (error) {
    errors.push(formatError(error))
    return 1
  }

  for (const artifact of artifacts) {
    try {
      const written = await writeArtifactChecksum(artifact.filePath, artifact.label)
      console.log(`Wrote ${path.relative(REPO_ROOT, written.sidecarPath)} (${written.digest})`)
    } catch (error) {
      errors.push(formatError(error))
    }
  }
  return errors.length > 0 ? 1 : 0
}

/**
 * @param {string[]} errors
 * @returns {Promise<number>}
 */
async function verify(errors) {
  let artifacts
  try {
    artifacts = await resolveArtifacts()
  } catch (error) {
    errors.push(formatError(error))
    return 1
  }

  for (const artifact of artifacts) {
    const result = await verifyArtifactChecksum(artifact.filePath, artifact.label)
    if (result.ok) {
      console.log(`Verified ${path.relative(REPO_ROOT, result.sidecarPath)} (${result.digest})`)
    } else {
      errors.push(...result.errors)
    }
  }
  return errors.length > 0 ? 1 : 0
}

/**
 * @param {string[]} argv
 * @returns {{ mode: 'generate' | 'verify' | 'help', errors: string[] }}
 */
function parseArgs(argv) {
  /** @type {'generate' | 'verify' | 'help'} */
  let mode = 'generate'
  /** @type {string[]} */
  const errors = []
  for (const arg of argv) {
    if (arg === '--verify' && mode === 'generate') {
      mode = 'verify'
    } else if (arg === '--help' || arg === '-h') {
      mode = 'help'
    } else {
      errors.push(`Unknown or duplicate argument: ${arg}`)
    }
  }
  return { mode, errors }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.mode === 'help' && parsed.errors.length === 0) {
    console.log(USAGE.trimEnd())
    return
  }
  if (parsed.errors.length > 0) {
    for (const message of parsed.errors) {
      console.error(`release-checksums: ${message}`)
    }
    console.error(USAGE.trimEnd())
    process.exitCode = 2
    return
  }

  /** @type {string[]} */
  const errors = []
  const code = parsed.mode === 'verify' ? await verify(errors) : await generate(errors)
  if (code !== 0) {
    console.error(
      parsed.mode === 'verify'
        ? 'Release checksum verification failed:'
        : 'Release checksum generation failed:',
    )
    for (const message of errors) {
      console.error(`- ${message}`)
    }
    process.exitCode = code
    return
  }
  console.log(
    parsed.mode === 'verify' ? 'Release checksums verified.' : 'Release checksums generated.',
  )
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function formatError(error) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  return error.message
}

main().catch((error) => {
  console.error(`release-checksums failed: ${formatError(error)}`)
  process.exitCode = 1
})
