// @ts-check
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getWindowsArtifactPaths } from './lib/artifacts.mjs'
import { loadVersions } from './lib/versions.mjs'
import { EXIT_CODES, HELP_TEXT, parseCliArgs } from './smoke/args.mjs'
import { isElevated } from './smoke/host.mjs'
import { formatMsiSkipMessage, runInstallerSmoke } from './smoke/lifecycle.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2))
  if (parsed.kind === 'help') {
    console.log(HELP_TEXT)
    return EXIT_CODES.success
  }
  if (parsed.kind === 'error') {
    console.error(`Error: ${parsed.message}`)
    console.error('Run with --help for usage.')
    return EXIT_CODES.usage
  }

  if (process.platform !== 'win32') {
    console.error('The installer smoke harness only supports Windows.')
    return EXIT_CODES.failure
  }

  if (parsed.installer === 'msi') {
    const elevated = await isElevated()
    if (!elevated) {
      console.log(formatMsiSkipMessage(REPO_ROOT))
      return EXIT_CODES.skipped
    }
  }

  const versionReport = await loadVersions(REPO_ROOT)
  if (!versionReport.check.ok) {
    console.error('Version check failed:')
    for (const error of versionReport.check.errors) {
      console.error(`- ${error}`)
    }
    return EXIT_CODES.failure
  }
  const version = versionReport.check.version
  const paths = getWindowsArtifactPaths(REPO_ROOT, version)

  const result = await runInstallerSmoke({
    installer: parsed.installer,
    deleteAppData: parsed.deleteAppData,
    repoRoot: REPO_ROOT,
    version,
    paths,
  })

  if (result.status === 'skipped') {
    console.log(result.message)
    return EXIT_CODES.skipped
  }

  const label = parsed.installer === 'nsis' ? 'NSIS' : 'MSI'
  console.log(`FerroAPI ${label} installer smoke test passed.`)
  return EXIT_CODES.success
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(`Smoke test failed: ${formatError(error)}`)
    process.exitCode = EXIT_CODES.failure
  })

/**
 * @param {unknown} error
 * @returns {string}
 */
function formatError(error) {
  if (!(error instanceof Error)) {
    return String(error)
  }
  if (error.cause === undefined) {
    return error.message
  }
  const cause = formatError(error.cause)
  return error.message.includes(cause) ? error.message : `${error.message} (cause: ${cause})`
}
