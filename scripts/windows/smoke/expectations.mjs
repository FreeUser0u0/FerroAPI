// @ts-check
import path from 'node:path'

export const PRODUCT_NAME = 'FerroAPI'
export const PUBLISHER = 'FerroAPI'
export const APP_IDENTIFIER = 'dev.ferroapi.desktop'
export const EXPECTED_WINDOW_TITLE = 'FerroAPI'
export const GUI_EXE_NAME = 'FerroAPI.exe'
export const CLI_EXE_NAME = 'ferro.exe'
export const NSIS_UNINSTALLER_NAME = 'uninstall.exe'

export const UNINSTALL_ROOT_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
export const INSTALL_LOCATION_KEY = 'Software\\FerroAPI\\FerroAPI'
export const NSIS_ARP_KEY = `${UNINSTALL_ROOT_KEY}\\${PRODUCT_NAME}`
export const MSI_ARP_ROOTS = Object.freeze([
  UNINSTALL_ROOT_KEY,
  'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
])

const PATH_REGISTRY_VALUES = new Set(['DisplayIcon', 'InstallLocation', 'UninstallString'])

/**
 * Shell folders and environment paths collected from Windows.
 * @typedef {object} HostFolders
 * @property {string} desktop
 * @property {string} commonDesktop
 * @property {string} programs
 * @property {string} commonPrograms
 * @property {string} appData
 * @property {string} localAppData
 * @property {string} programFiles
 * @property {string} programData
 */

/**
 * Registry key address.
 * @typedef {object} RegistryAddress
 * @property {'HKCU' | 'HKLM'} hive
 * @property {string} key
 */

/**
 * Expected per-user NSIS installation layout.
 * @typedef {object} NsisLayout
 * @property {'nsis'} installer
 * @property {string} installDir
 * @property {string} guiExePath
 * @property {string} cliExePath
 * @property {string} uninstallerPath
 * @property {string} startMenuFolder
 * @property {string} startMenuShortcut
 * @property {string} desktopShortcut
 * @property {RegistryAddress} arpKey
 * @property {RegistryAddress} installLocationKey
 * @property {string} roamingAppDataDir
 * @property {string} localAppDataDir
 */

/**
 * Expected per-machine MSI installation layout.
 * @typedef {object} MsiLayout
 * @property {'msi'} installer
 * @property {string} installDir
 * @property {string} guiExePath
 * @property {string} cliExePath
 * @property {string[]} startMenuFolders
 * @property {string[]} startMenuShortcuts
 * @property {string[]} desktopShortcuts
 * @property {RegistryAddress[]} arpSearchRoots
 * @property {RegistryAddress} installLocationKey
 * @property {string} roamingAppDataDir
 * @property {string} localAppDataDir
 */

/**
 * A field that differs from the expected Add/Remove Programs metadata.
 * @typedef {object} RegistryMismatch
 * @property {string} field
 * @property {string} expected
 * @property {string | undefined} actual
 */

/**
 * Build the expected NSIS per-user layout from shell folders.
 * @param {HostFolders} folders
 * @returns {NsisLayout}
 */
export function getNsisLayout(folders) {
  const installDir = path.join(folders.localAppData, PRODUCT_NAME)
  return {
    installer: 'nsis',
    installDir,
    guiExePath: path.join(installDir, GUI_EXE_NAME),
    cliExePath: path.join(installDir, CLI_EXE_NAME),
    uninstallerPath: path.join(installDir, NSIS_UNINSTALLER_NAME),
    startMenuFolder: path.join(folders.programs, PRODUCT_NAME),
    startMenuShortcut: path.join(folders.programs, PRODUCT_NAME, `${PRODUCT_NAME}.lnk`),
    desktopShortcut: path.join(folders.desktop, `${PRODUCT_NAME}.lnk`),
    arpKey: { hive: 'HKCU', key: NSIS_ARP_KEY },
    installLocationKey: { hive: 'HKCU', key: INSTALL_LOCATION_KEY },
    roamingAppDataDir: path.join(folders.appData, APP_IDENTIFIER),
    localAppDataDir: path.join(folders.localAppData, APP_IDENTIFIER),
  }
}

/**
 * Build the expected MSI per-machine layout from shell folders.
 * Start Menu and desktop locations are candidates because Windows Installer
 * can resolve them to per-user or all-users folders.
 * @param {HostFolders} folders
 * @returns {MsiLayout}
 */
export function getMsiLayout(folders) {
  const installDir = path.join(folders.programFiles, PRODUCT_NAME)
  const startMenuFolders = [
    path.join(folders.commonPrograms, PRODUCT_NAME),
    path.join(folders.programs, PRODUCT_NAME),
  ]
  return {
    installer: 'msi',
    installDir,
    guiExePath: path.join(installDir, GUI_EXE_NAME),
    cliExePath: path.join(installDir, CLI_EXE_NAME),
    startMenuFolders,
    startMenuShortcuts: startMenuFolders.map((folder) => path.join(folder, `${PRODUCT_NAME}.lnk`)),
    desktopShortcuts: [
      path.join(folders.desktop, `${PRODUCT_NAME}.lnk`),
      path.join(folders.commonDesktop, `${PRODUCT_NAME}.lnk`),
    ],
    arpSearchRoots: MSI_ARP_ROOTS.map((key) => ({ hive: /** @type {const} */ ('HKLM'), key })),
    installLocationKey: { hive: 'HKCU', key: INSTALL_LOCATION_KEY },
    roamingAppDataDir: path.join(folders.appData, APP_IDENTIFIER),
    localAppDataDir: path.join(folders.localAppData, APP_IDENTIFIER),
  }
}

/**
 * Expected Add/Remove Programs values for an installed package.
 * NSIS writes a quoted DisplayIcon; MSI uses an ARP icon resource instead.
 * @param {'nsis' | 'msi'} installer
 * @param {NsisLayout | MsiLayout} layout
 * @param {string} version
 * @returns {Record<string, string>}
 */
export function getExpectedArpMetadata(installer, layout, version) {
  /** @type {Record<string, string>} */
  const expected = {
    DisplayName: PRODUCT_NAME,
    DisplayVersion: version,
    Publisher: PUBLISHER,
    InstallLocation: layout.installDir,
  }
  if (installer === 'nsis') {
    expected.DisplayIcon = layout.guiExePath
  }
  return expected
}

/**
 * Format a registry address for messages.
 * @param {RegistryAddress} address
 * @returns {string}
 */
export function formatRegistryKey(address) {
  return `${address.hive}\\${address.key}`
}

/**
 * Strip surrounding quotes and trailing separators from a Windows path value.
 * @param {string} value
 * @returns {string}
 */
export function normalizeWindowsPath(value) {
  let result = value.trim()
  if (result.length >= 2 && result.startsWith('"') && result.endsWith('"')) {
    result = result.slice(1, -1).trim()
  }
  return result.replace(/[\\/]+$/, '')
}

/**
 * Compare two Windows paths ignoring quotes, trailing separators, and case.
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function windowsPathsEqual(left, right) {
  const normalizedLeft = normalizeWindowsPath(left)
  const normalizedRight = normalizeWindowsPath(right)
  if (normalizedLeft.length === 0 || normalizedRight.length === 0) {
    return false
  }
  return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
}

/**
 * Normalize a registry value according to its field name.
 * @param {string} name
 * @param {string} value
 * @returns {string}
 */
export function normalizeRegistryValue(name, value) {
  const trimmed = value.trim()
  return PATH_REGISTRY_VALUES.has(name) ? normalizeWindowsPath(trimmed) : trimmed
}

/**
 * Compare actual ARP values with expected fields.
 * @param {Record<string, string>} actualValues
 * @param {Record<string, string>} expectedValues
 * @returns {RegistryMismatch[]}
 */
export function compareArpValues(actualValues, expectedValues) {
  /** @type {RegistryMismatch[]} */
  const mismatches = []
  for (const [field, expected] of Object.entries(expectedValues)) {
    const actual = actualValues[field]
    if (typeof actual !== 'string') {
      mismatches.push({ field, expected, actual: undefined })
      continue
    }
    const normalizedExpected = normalizeRegistryValue(field, expected)
    const normalizedActual = normalizeRegistryValue(field, actual)
    const matches = PATH_REGISTRY_VALUES.has(field)
      ? normalizedActual.toLowerCase() === normalizedExpected.toLowerCase()
      : normalizedActual === normalizedExpected
    if (!matches) {
      mismatches.push({ field, expected, actual })
    }
  }
  return mismatches
}

/**
 * Check whether a shortcut target points at the expected executable.
 * @param {string} actualTargetPath
 * @param {string} expectedTargetPath
 * @returns {boolean}
 */
export function shortcutTargetMatches(actualTargetPath, expectedTargetPath) {
  return windowsPathsEqual(actualTargetPath, expectedTargetPath)
}

/**
 * Check whether a process window title matches the expected app title.
 * @param {string} title
 * @returns {boolean}
 */
export function isExpectedWindowTitle(title) {
  return typeof title === 'string' && title.trim() === EXPECTED_WINDOW_TITLE
}

/**
 * Check whether CLI version output contains the expected version as a whole token.
 * @param {string} output
 * @param {string} version
 * @returns {boolean}
 */
export function versionOutputMatches(output, version) {
  if (typeof output !== 'string' || typeof version !== 'string' || version.length === 0) {
    return false
  }
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(?:^|[^0-9A-Za-z.+-])v?${escapedVersion}(?=$|[^0-9A-Za-z.+-])`)
  return pattern.test(output)
}
