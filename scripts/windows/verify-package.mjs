// @ts-check
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getWindowsArtifactPaths } from './lib/artifacts.mjs'
import { verifyArtifactChecksum } from './lib/checksums.mjs'
import { runProcess } from './lib/exec.mjs'
import { loadVersions } from './lib/versions.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TAURI_DIR = path.join(REPO_ROOT, 'src-tauri')

const EXPECTED_PRODUCT_NAME = 'FerroAPI'
const EXPECTED_IDENTIFIER = 'dev.ferroapi.desktop'
const EXPECTED_MAIN_BINARY_NAME = 'FerroAPI'
const EXPECTED_PUBLISHER = 'FerroAPI'
const EXPECTED_COPYRIGHT = 'Copyright (c) 2026 FerroAPI contributors'
const EXPECTED_LICENSE = 'MIT'
const EXPECTED_NSIS_INSTALL_MODE = 'currentUser'
const EXPECTED_START_MENU_FOLDER = 'FerroAPI'
const EXPECTED_INSTALLER_ICON = 'icons/icon.ico'
const EXPECTED_INSTALLER_HOOKS = './windows/nsis/cleanup.nsh'
const EXPECTED_UPGRADE_CODE = '6464303a-d24f-5774-9c80-0f907e43ab3d'
const EXPECTED_WIX_LANGUAGE = 'en-US'
const UPDATER_CRATE_PATTERN = /^\s*tauri-plugin-updater\s*=/m

/**
 * @typedef {object} ArtifactSummary
 * @property {string} label
 * @property {string} filePath
 * @property {number} size
 */

async function main() {
  /** @type {string[]} */
  const errors = []

  const [packageJson, config] = await Promise.all([
    readJsonObject(path.join(REPO_ROOT, 'package.json')),
    readJsonObject(path.join(TAURI_DIR, 'tauri.conf.json')),
  ])

  await checkTauriConfig(config, errors)
  checkPackageJson(packageJson, errors)
  await checkCargoManifest(errors)

  /** @type {string | null} */
  let version = null
  try {
    const report = await loadVersions(REPO_ROOT)
    if (report.check.ok) {
      version = report.check.version
    } else {
      errors.push(...report.check.errors)
    }
  } catch (error) {
    errors.push(formatError(error))
  }

  /** @type {ArtifactSummary[]} */
  const artifacts = []
  /** @type {string | null} */
  let cliOutput = null

  if (version !== null) {
    const paths = getWindowsArtifactPaths(REPO_ROOT, version)
    /** @type {{ label: string, filePath: string }[]} */
    const expectedArtifacts = [
      { label: 'GUI executable', filePath: paths.guiExe },
      { label: 'CLI executable', filePath: paths.cliExe },
      { label: 'NSIS installer', filePath: paths.nsisInstaller },
      { label: 'MSI installer', filePath: paths.msiInstaller },
    ]
    for (const artifact of expectedArtifacts) {
      const size = await nonEmptyFileSize(artifact.filePath, artifact.label, errors)
      if (size !== null) {
        artifacts.push({ ...artifact, size })
      }
    }

    for (const artifact of artifacts) {
      const result = await verifyArtifactChecksum(artifact.filePath, artifact.label)
      if (!result.ok) {
        errors.push(...result.errors)
      }
    }

    cliOutput = await checkCliVersion(paths.cliExe, version, errors)
    await checkNoSignatureArtifacts(
      [path.dirname(paths.nsisInstaller), path.dirname(paths.msiInstaller)],
      errors,
    )
  }

  if (errors.length > 0 || version === null) {
    if (errors.length === 0) {
      errors.push('The package version could not be determined.')
    }
    console.error('Package verification failed:')
    for (const message of errors) {
      console.error(`- ${message}`)
    }
    process.exitCode = 1
    return
  }

  console.log(`FerroAPI Windows package verified (version ${version}).`)
  for (const artifact of artifacts) {
    const displayPath = path.relative(REPO_ROOT, artifact.filePath)
    console.log(`  ${artifact.label}: ${displayPath} (${artifact.size} bytes)`)
  }
  if (cliOutput !== null) {
    console.log(`  CLI version output: ${cliOutput}`)
  }
}

/**
 * @param {Record<string, unknown>} config
 * @param {string[]} errors
 * @returns {Promise<void>}
 */
async function checkTauriConfig(config, errors) {
  check(
    config.productName === EXPECTED_PRODUCT_NAME,
    `tauri.conf.json: productName must be "${EXPECTED_PRODUCT_NAME}"`,
    errors,
  )
  check(
    config.identifier === EXPECTED_IDENTIFIER,
    `tauri.conf.json: identifier must be "${EXPECTED_IDENTIFIER}"`,
    errors,
  )
  check(
    config.mainBinaryName === EXPECTED_MAIN_BINARY_NAME,
    `tauri.conf.json: mainBinaryName must be "${EXPECTED_MAIN_BINARY_NAME}"`,
    errors,
  )

  const build = section(config, 'build')
  const buildWindows = section(build, 'windows')
  check(
    buildWindows.staticVCRuntime === true,
    'tauri.conf.json: build.windows.staticVCRuntime must be true',
    errors,
  )

  const bundle = section(config, 'bundle')
  check(
    hasExpectedBundleTargets(bundle.targets),
    'tauri.conf.json: bundle.targets must be exactly ["nsis", "msi"]',
    errors,
  )
  check(
    bundle.createUpdaterArtifacts === false,
    'tauri.conf.json: bundle.createUpdaterArtifacts must be false',
    errors,
  )
  check(
    bundle.publisher === EXPECTED_PUBLISHER,
    `tauri.conf.json: bundle.publisher must be "${EXPECTED_PUBLISHER}"`,
    errors,
  )
  check(
    bundle.copyright === EXPECTED_COPYRIGHT,
    `tauri.conf.json: bundle.copyright must be "${EXPECTED_COPYRIGHT}"`,
    errors,
  )
  check(
    bundle.license === EXPECTED_LICENSE,
    `tauri.conf.json: bundle.license must be "${EXPECTED_LICENSE}"`,
    errors,
  )
  check(
    bundle.homepage === undefined || bundle.homepage === null,
    'tauri.conf.json: bundle.homepage must be unset',
    errors,
  )
  check(
    bundle.externalBin === undefined || bundle.externalBin === null,
    'tauri.conf.json: bundle.externalBin must not be configured',
    errors,
  )

  const windows = section(bundle, 'windows')
  const webviewInstallMode = section(windows, 'webviewInstallMode')
  check(
    webviewInstallMode.type === 'embedBootstrapper',
    'tauri.conf.json: bundle.windows.webviewInstallMode.type must be "embedBootstrapper"',
    errors,
  )
  check(
    webviewInstallMode.silent === true,
    'tauri.conf.json: bundle.windows.webviewInstallMode.silent must be true',
    errors,
  )

  const nsis = section(windows, 'nsis')
  check(
    nsis.installMode === EXPECTED_NSIS_INSTALL_MODE,
    `tauri.conf.json: bundle.windows.nsis.installMode must be "${EXPECTED_NSIS_INSTALL_MODE}"`,
    errors,
  )
  check(
    nsis.startMenuFolder === EXPECTED_START_MENU_FOLDER,
    `tauri.conf.json: bundle.windows.nsis.startMenuFolder must be "${EXPECTED_START_MENU_FOLDER}"`,
    errors,
  )
  check(
    hasEnglishLanguage(nsis.languages),
    'tauri.conf.json: bundle.windows.nsis.languages must be ["English"]',
    errors,
  )

  for (const key of ['installerIcon', 'uninstallerIcon']) {
    const value = nsis[key]
    check(
      value === EXPECTED_INSTALLER_ICON,
      `tauri.conf.json: bundle.windows.nsis.${key} must be "${EXPECTED_INSTALLER_ICON}"`,
      errors,
    )
    if (typeof value === 'string') {
      await nonEmptyFileSize(path.resolve(TAURI_DIR, value), `NSIS ${key}`, errors)
    }
  }

  const installerHooks = nsis.installerHooks
  check(
    installerHooks === EXPECTED_INSTALLER_HOOKS,
    `tauri.conf.json: bundle.windows.nsis.installerHooks must be "${EXPECTED_INSTALLER_HOOKS}"`,
    errors,
  )
  if (typeof installerHooks === 'string') {
    await nonEmptyFileSize(
      path.resolve(TAURI_DIR, installerHooks),
      'NSIS installer hooks file',
      errors,
    )
  }

  const wix = section(windows, 'wix')
  check(
    typeof wix.upgradeCode === 'string' && wix.upgradeCode.toLowerCase() === EXPECTED_UPGRADE_CODE,
    `tauri.conf.json: bundle.windows.wix.upgradeCode must be "${EXPECTED_UPGRADE_CODE}"`,
    errors,
  )
  check(
    wix.language === EXPECTED_WIX_LANGUAGE,
    `tauri.conf.json: bundle.windows.wix.language must be "${EXPECTED_WIX_LANGUAGE}"`,
    errors,
  )

  const plugins = asRecord(config.plugins)
  check(
    plugins?.updater === undefined,
    'tauri.conf.json: plugins.updater must not be configured',
    errors,
  )
}

/**
 * @param {Record<string, unknown>} packageJson
 * @param {string[]} errors
 */
function checkPackageJson(packageJson, errors) {
  const dependencySections = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]
  for (const sectionName of dependencySections) {
    const dependencies = asRecord(packageJson[sectionName])
    if (!dependencies) {
      continue
    }
    for (const dependency of Object.keys(dependencies)) {
      if (
        dependency === '@tauri-apps/plugin-updater' ||
        dependency.startsWith('@tauri-apps/plugin-updater-')
      ) {
        errors.push(
          `package.json ${sectionName} must not include the updater plugin (${dependency})`,
        )
      }
    }
  }
}

/**
 * @param {string[]} errors
 * @returns {Promise<void>}
 */
async function checkCargoManifest(errors) {
  const manifestPath = path.join(TAURI_DIR, 'Cargo.toml')
  let contents
  try {
    contents = await readFile(manifestPath, 'utf8')
  } catch (error) {
    throw new Error(`Cannot read ${manifestPath}`, { cause: error })
  }
  if (UPDATER_CRATE_PATTERN.test(contents)) {
    errors.push('src-tauri/Cargo.toml must not depend on tauri-plugin-updater')
  }
}

/**
 * @param {string} cliPath
 * @param {string} version
 * @param {string[]} errors
 * @returns {Promise<string | null>}
 */
async function checkCliVersion(cliPath, version, errors) {
  const result = await runProcess(cliPath, ['--version'], {
    cwd: REPO_ROOT,
    timeoutMs: 30_000,
  })
  if (!result.ok) {
    const detail =
      result.stderr.trim() || result.error?.message || `exit code ${result.exitCode ?? 'unknown'}`
    errors.push(`CLI "ferro.exe --version" failed: ${detail}`)
    return null
  }

  const output = `${result.stdout}\n${result.stderr}`.trim()
  if (!output.includes(version)) {
    errors.push(
      `CLI "ferro.exe --version" output does not include ${version}: ${output || '(empty output)'}`,
    )
    return null
  }
  return output
}

/**
 * @param {string[]} directories
 * @param {string[]} errors
 * @returns {Promise<void>}
 */
async function checkNoSignatureArtifacts(directories, errors) {
  for (const directory of directories) {
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (isMissingPath(error)) {
        continue // Missing bundle directories are already reported by artifact checks.
      }
      throw new Error(`Cannot list ${directory}`, { cause: error })
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.sig')) {
        errors.push(`Unexpected signature artifact: ${path.join(directory, entry.name)}`)
      }
    }
  }
}

/**
 * @param {string} filePath
 * @param {string} label
 * @param {string[]} errors
 * @returns {Promise<number | null>}
 */
async function nonEmptyFileSize(filePath, label, errors) {
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    if (isMissingPath(error)) {
      errors.push(`${label} is missing: ${filePath}`)
      return null
    }
    throw new Error(`Cannot inspect ${label} at ${filePath}`, { cause: error })
  }
  if (!info.isFile()) {
    errors.push(`${label} is not a file: ${filePath}`)
    return null
  }
  if (info.size === 0) {
    errors.push(`${label} is empty: ${filePath}`)
    return null
  }
  return info.size
}

/**
 * @param {string} filePath
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJsonObject(filePath) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch (error) {
    throw new Error(`Cannot read ${filePath}`, { cause: error })
  }

  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}`, { cause: error })
  }
  const record = asRecord(parsed)
  if (!record) {
    throw new Error(`Expected a JSON object in ${filePath}`)
  }
  return record
}

/**
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @returns {Record<string, unknown>}
 */
function section(record, key) {
  return asRecord(record[key]) ?? {}
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function asRecord(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  return /** @type {Record<string, unknown>} */ (value)
}

/**
 * @param {unknown} targets
 * @returns {boolean}
 */
function hasExpectedBundleTargets(targets) {
  return (
    Array.isArray(targets) &&
    targets.length === 2 &&
    targets.includes('nsis') &&
    targets.includes('msi')
  )
}

/**
 * @param {unknown} languages
 * @returns {boolean}
 */
function hasEnglishLanguage(languages) {
  return Array.isArray(languages) && languages.length === 1 && languages[0] === 'English'
}

/**
 * @param {boolean} condition
 * @param {string} message
 * @param {string[]} errors
 */
function check(condition, message, errors) {
  if (!condition) {
    errors.push(message)
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingPath(error) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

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
  return `${error.message} (cause: ${formatError(error.cause)})`
}

main().catch((error) => {
  console.error(`Package verification failed: ${formatError(error)}`)
  process.exitCode = 1
})
