// @ts-check

/**
 * Supported installer packages.
 * @typedef {'nsis' | 'msi'} InstallerKind
 */

/**
 * Result of parsing the command-line arguments.
 * @typedef {{ kind: 'help' } | { kind: 'run', installer: InstallerKind, deleteAppData: boolean } | { kind: 'error', message: string }} ParsedArgs
 */

export const EXIT_CODES = Object.freeze({
  success: 0,
  failure: 1,
  usage: 2,
  skipped: 3,
})

export const HELP_TEXT = String.raw`FerroAPI Windows installer smoke harness

Usage:
  node scripts/windows/smoke-installer.mjs --installer nsis
  node scripts/windows/smoke-installer.mjs --installer msi
  node scripts/windows/smoke-installer.mjs --installer nsis --delete-app-data
  node scripts/windows/smoke-installer.mjs --help

Options:
  --installer <nsis|msi>  Installer package to test (required).
  --delete-app-data       NSIS only. Opt-in uninstall check using /DELETEAPPDATA.
                          Skips with exit code 3 when either app data directory
                          already exists. Never runs by default.
  -h, --help              Show this help and exit.

Exit codes:
  0  Smoke test passed.
  1  Smoke test failed, or a safety precondition was not met.
  2  Invalid or missing command-line arguments.
  3  Test skipped: MSI requires elevation, or --delete-app-data precondition
     was not met.

Safety:
  - Refuses to run when an existing FerroAPI installation, install directory,
    shortcut, or running FerroAPI process is detected.
  - Creates fixtures only in a unique directory under %TEMP% and removes it.
  - Does not delete or modify %APPDATA% or %LOCALAPPDATA% app data unless
    --delete-app-data is passed and both app data directories are absent first.
  - NSIS: silent /S per-user install into %LOCALAPPDATA%\FerroAPI. Verifies
    installed files, Start Menu shortcut, ARP metadata, GUI launch, CLI
    version, sentinel workspace integrity, and silent uninstall cleanup.
    Tauri's silent NSIS installer also creates a desktop shortcut; the harness
    checks that uninstall removes it but does not require it at install time.
  - MSI: per-machine install requires an elevated PowerShell. Runs
    msiexec /i <msi> /qn /norestart /l*v <temp log>, verifies files, ARP
    metadata, Start Menu shortcut, GUI/CLI, then
    msiexec /x <msi> /qn /norestart.`

/**
 * Parse CLI arguments without touching the host system.
 * @param {string[]} argv Arguments after the script path.
 * @returns {ParsedArgs}
 */
export function parseCliArgs(argv) {
  /** @type {InstallerKind | null} */
  let installer = null
  let deleteAppData = false
  let showHelp = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]

    if (arg === '--help' || arg === '-h') {
      showHelp = true
      continue
    }

    if (arg === '--delete-app-data') {
      deleteAppData = true
      continue
    }

    if (arg === '--installer' || arg.startsWith('--installer=')) {
      if (installer !== null) {
        return errorResult('Option --installer was provided more than once.')
      }

      /** @type {string | undefined} */
      let value
      if (arg === '--installer') {
        value = argv[index + 1]
        if (value === undefined || value.startsWith('-')) {
          return errorResult('Option --installer requires a value: nsis or msi.')
        }
        index += 1
      } else {
        value = arg.slice('--installer='.length)
      }

      if (value !== 'nsis' && value !== 'msi') {
        return errorResult(`Unsupported installer "${value}". Use nsis or msi.`)
      }
      installer = value
      continue
    }

    return errorResult(`Unknown argument: ${arg}`)
  }

  if (showHelp) {
    return { kind: 'help' }
  }
  if (installer === null) {
    return errorResult('Missing required option --installer <nsis|msi>.')
  }
  if (deleteAppData && installer !== 'nsis') {
    return errorResult('--delete-app-data is only supported with --installer nsis.')
  }

  return { kind: 'run', installer, deleteAppData }
}

/**
 * @param {string} message
 * @returns {ParsedArgs}
 */
function errorResult(message) {
  return { kind: 'error', message }
}
