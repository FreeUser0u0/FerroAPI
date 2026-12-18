// @vitest-environment node
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { getWindowsArtifactNames, getWindowsArtifactPaths } from './artifacts.mjs'

describe('getWindowsArtifactNames', () => {
  it('returns the pinned Windows x64 artifact names', () => {
    expect(getWindowsArtifactNames('0.1.0')).toEqual({
      guiExe: 'FerroAPI.exe',
      cliExe: 'ferro.exe',
      nsisInstaller: 'FerroAPI_0.1.0_x64-setup.exe',
      msiInstaller: 'FerroAPI_0.1.0_x64_en-US.msi',
    })
  })

  it('embeds the requested version in both installer names', () => {
    const names = getWindowsArtifactNames('1.2.3')

    expect(names.nsisInstaller).toBe('FerroAPI_1.2.3_x64-setup.exe')
    expect(names.msiInstaller).toBe('FerroAPI_1.2.3_x64_en-US.msi')
  })

  it('never expects signature artifacts', () => {
    const names = getWindowsArtifactNames('0.1.0')

    for (const name of Object.values(names)) {
      expect(name.endsWith('.sig')).toBe(false)
    }
  })
})

describe('getWindowsArtifactPaths', () => {
  it('returns the pinned release and bundle paths', () => {
    const repoRoot = path.resolve('ferroapi-repo')
    const releaseDir = path.join(repoRoot, 'src-tauri', 'target', 'release')
    const bundleDir = path.join(releaseDir, 'bundle')

    expect(getWindowsArtifactPaths(repoRoot, '0.1.0')).toEqual({
      releaseDir,
      guiExe: path.join(releaseDir, 'FerroAPI.exe'),
      cliExe: path.join(releaseDir, 'ferro.exe'),
      nsisInstaller: path.join(bundleDir, 'nsis', 'FerroAPI_0.1.0_x64-setup.exe'),
      msiInstaller: path.join(bundleDir, 'msi', 'FerroAPI_0.1.0_x64_en-US.msi'),
    })
  })
})
