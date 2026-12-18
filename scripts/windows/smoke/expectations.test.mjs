// @vitest-environment node
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  APP_IDENTIFIER,
  EXPECTED_WINDOW_TITLE,
  INSTALL_LOCATION_KEY,
  MSI_ARP_ROOTS,
  NSIS_ARP_KEY,
  PRODUCT_NAME,
  PUBLISHER,
  compareArpValues,
  formatRegistryKey,
  getExpectedArpMetadata,
  getMsiLayout,
  getNsisLayout,
  isExpectedWindowTitle,
  normalizeRegistryValue,
  normalizeWindowsPath,
  shortcutTargetMatches,
  versionOutputMatches,
  windowsPathsEqual,
} from './expectations.mjs'

const folders = {
  desktop: 'C:\\Users\\Test\\Desktop',
  commonDesktop: 'C:\\Users\\Public\\Desktop',
  programs: 'C:\\Users\\Test\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs',
  commonPrograms: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs',
  appData: 'C:\\Users\\Test\\AppData\\Roaming',
  localAppData: 'C:\\Users\\Test\\AppData\\Local',
  programFiles: 'C:\\Program Files',
  programData: 'C:\\ProgramData',
}

const expectedArp = {
  DisplayName: 'FerroAPI',
  DisplayVersion: '0.1.0',
  Publisher: 'FerroAPI',
  InstallLocation: 'C:\\Users\\Test\\AppData\\Local\\FerroAPI',
  DisplayIcon: 'C:\\Users\\Test\\AppData\\Local\\FerroAPI\\FerroAPI.exe',
}

describe('pinned identity', () => {
  it('matches the packaging contract', () => {
    expect(PRODUCT_NAME).toBe('FerroAPI')
    expect(PUBLISHER).toBe('FerroAPI')
    expect(APP_IDENTIFIER).toBe('dev.ferroapi.desktop')
    expect(EXPECTED_WINDOW_TITLE).toBe('FerroAPI')
    expect(NSIS_ARP_KEY).toBe('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FerroAPI')
    expect(INSTALL_LOCATION_KEY).toBe('Software\\FerroAPI\\FerroAPI')
    expect(MSI_ARP_ROOTS).toEqual([
      'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ])
  })
})

describe('getNsisLayout', () => {
  it('builds the per-user install layout', () => {
    const layout = getNsisLayout(folders)

    expect(layout.installer).toBe('nsis')
    expect(layout.installDir).toBe(path.join(folders.localAppData, 'FerroAPI'))
    expect(layout.guiExePath).toBe(path.join(layout.installDir, 'FerroAPI.exe'))
    expect(layout.cliExePath).toBe(path.join(layout.installDir, 'ferro.exe'))
    expect(layout.uninstallerPath).toBe(path.join(layout.installDir, 'uninstall.exe'))
    expect(layout.startMenuFolder).toBe(path.join(folders.programs, 'FerroAPI'))
    expect(layout.startMenuShortcut).toBe(path.join(folders.programs, 'FerroAPI', 'FerroAPI.lnk'))
    expect(layout.desktopShortcut).toBe(path.join(folders.desktop, 'FerroAPI.lnk'))
    expect(layout.arpKey).toEqual({ hive: 'HKCU', key: NSIS_ARP_KEY })
    expect(layout.installLocationKey).toEqual({ hive: 'HKCU', key: INSTALL_LOCATION_KEY })
    expect(layout.roamingAppDataDir).toBe(path.join(folders.appData, APP_IDENTIFIER))
    expect(layout.localAppDataDir).toBe(path.join(folders.localAppData, APP_IDENTIFIER))
  })
})

describe('getMsiLayout', () => {
  it('builds the per-machine install layout', () => {
    const layout = getMsiLayout(folders)
    const startMenuFolders = [
      path.join(folders.commonPrograms, 'FerroAPI'),
      path.join(folders.programs, 'FerroAPI'),
    ]

    expect(layout.installer).toBe('msi')
    expect(layout.installDir).toBe(path.join(folders.programFiles, 'FerroAPI'))
    expect(layout.guiExePath).toBe(path.join(layout.installDir, 'FerroAPI.exe'))
    expect(layout.cliExePath).toBe(path.join(layout.installDir, 'ferro.exe'))
    expect(layout.startMenuFolders).toEqual(startMenuFolders)
    expect(layout.startMenuShortcuts).toEqual(
      startMenuFolders.map((folder) => path.join(folder, 'FerroAPI.lnk')),
    )
    expect(layout.desktopShortcuts).toEqual([
      path.join(folders.desktop, 'FerroAPI.lnk'),
      path.join(folders.commonDesktop, 'FerroAPI.lnk'),
    ])
    expect(layout.arpSearchRoots).toEqual([
      { hive: 'HKLM', key: MSI_ARP_ROOTS[0] },
      { hive: 'HKLM', key: MSI_ARP_ROOTS[1] },
    ])
    expect(layout.installLocationKey).toEqual({ hive: 'HKCU', key: INSTALL_LOCATION_KEY })
    expect(layout.roamingAppDataDir).toBe(path.join(folders.appData, APP_IDENTIFIER))
    expect(layout.localAppDataDir).toBe(path.join(folders.localAppData, APP_IDENTIFIER))
  })
})

describe('getExpectedArpMetadata', () => {
  it('includes the GUI icon path for NSIS', () => {
    const layout = getNsisLayout(folders)

    expect(getExpectedArpMetadata('nsis', layout, '0.1.0')).toEqual({
      DisplayName: 'FerroAPI',
      DisplayVersion: '0.1.0',
      Publisher: 'FerroAPI',
      InstallLocation: layout.installDir,
      DisplayIcon: layout.guiExePath,
    })
  })

  it('omits the icon value for MSI', () => {
    const layout = getMsiLayout(folders)
    const metadata = getExpectedArpMetadata('msi', layout, '0.1.0')

    expect(metadata.DisplayName).toBe('FerroAPI')
    expect(metadata.InstallLocation).toBe(layout.installDir)
    expect('DisplayIcon' in metadata).toBe(false)
  })
})

describe('formatRegistryKey', () => {
  it('prefixes the hive', () => {
    expect(formatRegistryKey({ hive: 'HKCU', key: NSIS_ARP_KEY })).toBe(`HKCU\\${NSIS_ARP_KEY}`)
    expect(formatRegistryKey({ hive: 'HKLM', key: MSI_ARP_ROOTS[0] })).toBe(
      `HKLM\\${MSI_ARP_ROOTS[0]}`,
    )
  })
})

describe('normalizeWindowsPath', () => {
  it('trims whitespace, quotes and trailing separators', () => {
    expect(normalizeWindowsPath('  "C:\\Program Files\\FerroAPI\\"  ')).toBe(
      'C:\\Program Files\\FerroAPI',
    )
    expect(normalizeWindowsPath('C:/FerroAPI/')).toBe('C:/FerroAPI')
    expect(normalizeWindowsPath('   ')).toBe('')
  })
})

describe('windowsPathsEqual', () => {
  it('ignores case, quotes and trailing separators', () => {
    expect(windowsPathsEqual('C:\\Program Files\\FerroAPI', 'c:\\program files\\ferroapi')).toBe(
      true,
    )
    expect(windowsPathsEqual('C:/Program Files/FerroAPI/', 'c:/program files/ferroapi')).toBe(true)
    expect(windowsPathsEqual(' "C:\\FerroAPI\\" ', 'c:\\ferroapi')).toBe(true)
  })

  it('rejects empty and different paths', () => {
    expect(windowsPathsEqual('', '')).toBe(false)
    expect(windowsPathsEqual('C:\\FerroAPI', 'C:\\FerroAPI2')).toBe(false)
  })
})

describe('normalizeRegistryValue', () => {
  it('normalizes path values and trims text values', () => {
    expect(normalizeRegistryValue('DisplayVersion', ' 0.1.0 ')).toBe('0.1.0')
    expect(normalizeRegistryValue('DisplayName', ' FerroAPI ')).toBe('FerroAPI')
    expect(normalizeRegistryValue('InstallLocation', '"C:\\FerroAPI\\"')).toBe('C:\\FerroAPI')
    expect(normalizeRegistryValue('DisplayIcon', '"C:\\FerroAPI\\FerroAPI.exe"')).toBe(
      'C:\\FerroAPI\\FerroAPI.exe',
    )
    expect(normalizeRegistryValue('UninstallString', '"C:\\FerroAPI\\uninstall.exe"')).toBe(
      'C:\\FerroAPI\\uninstall.exe',
    )
  })
})

describe('compareArpValues', () => {
  it('accepts matching metadata with Windows path differences', () => {
    const actual = {
      DisplayName: 'FerroAPI',
      DisplayVersion: ' 0.1.0 ',
      Publisher: 'FerroAPI',
      InstallLocation: '"c:\\users\\test\\appdata\\local\\ferroapi\\"',
      DisplayIcon: '"C:\\Users\\Test\\AppData\\Local\\FerroAPI\\FerroAPI.exe"',
    }

    expect(compareArpValues(actual, expectedArp)).toEqual([])
  })

  it('reports missing fields', () => {
    const mismatches = compareArpValues({ DisplayName: 'FerroAPI' }, expectedArp)

    expect(mismatches.map((mismatch) => mismatch.field)).toEqual([
      'DisplayVersion',
      'Publisher',
      'InstallLocation',
      'DisplayIcon',
    ])
    expect(mismatches[0]).toEqual({
      field: 'DisplayVersion',
      expected: '0.1.0',
      actual: undefined,
    })
  })

  it('reports changed text and path values', () => {
    const actual = {
      ...expectedArp,
      DisplayName: 'ferroapi',
      DisplayVersion: '0.1.1',
      InstallLocation: 'C:\\Other',
    }

    expect(compareArpValues(actual, expectedArp)).toEqual([
      { field: 'DisplayName', expected: 'FerroAPI', actual: 'ferroapi' },
      { field: 'DisplayVersion', expected: '0.1.0', actual: '0.1.1' },
      {
        field: 'InstallLocation',
        expected: 'C:\\Users\\Test\\AppData\\Local\\FerroAPI',
        actual: 'C:\\Other',
      },
    ])
  })
})

describe('shortcutTargetMatches', () => {
  it('compares shortcut targets like Windows paths', () => {
    expect(
      shortcutTargetMatches(
        '"C:\\Users\\Test\\AppData\\Local\\FerroAPI\\FerroAPI.exe"',
        'c:\\users\\test\\appdata\\local\\ferroapi\\ferroapi.exe',
      ),
    ).toBe(true)
    expect(shortcutTargetMatches('C:\\FerroAPI\\uninstall.exe', 'C:\\FerroAPI\\FerroAPI.exe')).toBe(
      false,
    )
    expect(shortcutTargetMatches('', 'C:\\FerroAPI\\FerroAPI.exe')).toBe(false)
  })
})

describe('isExpectedWindowTitle', () => {
  it('accepts only the FerroAPI title', () => {
    expect(isExpectedWindowTitle('FerroAPI')).toBe(true)
    expect(isExpectedWindowTitle('  FerroAPI  ')).toBe(true)
    expect(isExpectedWindowTitle('FerroAPI - untitled')).toBe(false)
    expect(isExpectedWindowTitle('ferroapi')).toBe(false)
    expect(isExpectedWindowTitle('')).toBe(false)
  })
})

describe('versionOutputMatches', () => {
  it('finds the expected version in CLI output', () => {
    expect(versionOutputMatches('ferro 0.1.0\n', '0.1.0')).toBe(true)
    expect(versionOutputMatches('FerroAPI CLI v0.1.0', '0.1.0')).toBe(true)
    expect(versionOutputMatches('ferro 0.1.0', '0.2.0')).toBe(false)
    expect(versionOutputMatches('', '0.1.0')).toBe(false)
    expect(versionOutputMatches('ferro 0.1.0', '')).toBe(false)
  })

  it('does not match a version embedded in a longer version token', () => {
    expect(versionOutputMatches('ferro 10.1.0', '0.1.0')).toBe(false)
    expect(versionOutputMatches('ferro 0.1.00', '0.1.0')).toBe(false)
    expect(versionOutputMatches('ferro 0.1.0-beta', '0.1.0')).toBe(false)
    expect(versionOutputMatches('ferro 0.1.0+build', '0.1.0')).toBe(false)
  })
})
