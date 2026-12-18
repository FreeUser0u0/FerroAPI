// @ts-check
import path from 'node:path'

/**
 * Expected Windows x64 artifact file names.
 * @typedef {object} WindowsArtifactNames
 * @property {string} guiExe
 * @property {string} cliExe
 * @property {string} nsisInstaller
 * @property {string} msiInstaller
 */

/**
 * Expected Windows x64 artifact paths under the repo root.
 * @typedef {object} WindowsArtifactPaths
 * @property {string} releaseDir
 * @property {string} guiExe
 * @property {string} cliExe
 * @property {string} nsisInstaller
 * @property {string} msiInstaller
 */

/**
 * Compute expected Windows x64 artifact file names for a version.
 * @param {string} version
 * @returns {WindowsArtifactNames}
 */
export function getWindowsArtifactNames(version) {
  return {
    guiExe: 'FerroAPI.exe',
    cliExe: 'ferro.exe',
    nsisInstaller: `FerroAPI_${version}_x64-setup.exe`,
    msiInstaller: `FerroAPI_${version}_x64_en-US.msi`,
  }
}

/**
 * Compute expected Windows x64 artifact paths for a version.
 * @param {string} repoRoot
 * @param {string} version
 * @returns {WindowsArtifactPaths}
 */
export function getWindowsArtifactPaths(repoRoot, version) {
  const releaseDir = path.join(repoRoot, 'src-tauri', 'target', 'release')
  const bundleDir = path.join(releaseDir, 'bundle')
  const names = getWindowsArtifactNames(version)
  return {
    releaseDir,
    guiExe: path.join(releaseDir, names.guiExe),
    cliExe: path.join(releaseDir, names.cliExe),
    nsisInstaller: path.join(bundleDir, 'nsis', names.nsisInstaller),
    msiInstaller: path.join(bundleDir, 'msi', names.msiInstaller),
  }
}
