// @ts-check
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  EXPECTED_WINDOW_TITLE,
  MSI_ARP_ROOTS,
  PRODUCT_NAME,
  UNINSTALL_ROOT_KEY,
  compareArpValues,
  formatRegistryKey,
  getExpectedArpMetadata,
  getMsiLayout,
  getNsisLayout,
  isExpectedWindowTitle,
  shortcutTargetMatches,
  versionOutputMatches,
  windowsPathsEqual,
} from './expectations.mjs'
import {
  cleanupAppDataSentinels,
  compareFileSnapshots,
  createAppDataSentinels,
  createSentinelWorkspace,
  createTempRoot,
  removeTempRoot,
  snapshotDirectory,
} from './fixtures.mjs'
import {
  closeProcessGracefully,
  findArpEntries,
  formatCommandFailure,
  getHostFolders,
  getProcessInfo,
  getRunningProcesses,
  inspectPath,
  isElevated,
  pathExists,
  readRegistryKey,
  readShortcut,
  runCommand,
  startProcess,
  terminateProcess,
} from './host.mjs'

const GUI_WINDOW_TIMEOUT_MS = 20_000
const GUI_CLOSE_GRACE_MS = 5_000
const UNINSTALL_CLEANUP_TIMEOUT_MS = 30_000
const MSI_UNINSTALL_CLEANUP_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 500

export const MSI_ELEVATED_COMMAND = 'node scripts/windows/smoke-installer.mjs --installer msi'

/**
 * Artifact paths produced by the Tauri build.
 * @typedef {object} ArtifactPaths
 * @property {string} guiExe
 * @property {string} cliExe
 * @property {string} nsisInstaller
 * @property {string} msiInstaller
 */

/**
 * Options for one smoke run.
 * @typedef {object} SmokeRunOptions
 * @property {'nsis' | 'msi'} installer
 * @property {boolean} [deleteAppData]
 * @property {string} repoRoot
 * @property {string} version
 * @property {ArtifactPaths} paths
 */

/**
 * Result of a smoke run.
 * @typedef {{ status: 'passed' } | { status: 'skipped', message: string }} SmokeResult
 */

/**
 * Whether app data directories existed before the test.
 * @typedef {object} AppDataState
 * @property {boolean} roamingExists
 * @property {boolean} localExists
 */

/**
 * Resources owned by the harness that need cleanup in finally.
 * @typedef {object} CleanupState
 * @property {string | null} tempRoot
 * @property {import('./fixtures.mjs').AppDataSentinels | null} appDataSentinels
 * @property {number | null} guiPid
 * @property {(() => Promise<void>) | null} fallbackUninstall
 */

/**
 * @typedef {import('./expectations.mjs').NsisLayout} NsisLayout
 * @typedef {import('./expectations.mjs').MsiLayout} MsiLayout
 * @typedef {import('./expectations.mjs').HostFolders} HostFolders
 * @typedef {import('./expectations.mjs').RegistryMismatch} RegistryMismatch
 * @typedef {import('./fixtures.mjs').FileSnapshotEntry} FileSnapshotEntry
 */

/**
 * Run the smoke test for the selected installer.
 * @param {SmokeRunOptions} options
 * @returns {Promise<SmokeResult>}
 */
export async function runInstallerSmoke(options) {
  if (options.installer === 'msi') {
    return runMsiSmoke(options)
  }
  return runNsisSmoke(options)
}

/**
 * Message shown when MSI cannot be tested without elevation.
 * @param {string} repoRoot
 * @returns {string}
 */
export function formatMsiSkipMessage(repoRoot) {
  return [
    'SKIPPED: The MSI smoke test requires an elevated (Administrator) PowerShell.',
    'No MSI installation was attempted.',
    '',
    `Run from an elevated PowerShell in ${repoRoot}:`,
    `  ${MSI_ELEVATED_COMMAND}`,
    '',
    'Exit code 3 means the test was skipped, not passed.',
  ].join('\n')
}

/**
 * Run the per-user NSIS install, verify, launch, and uninstall lifecycle.
 * @param {SmokeRunOptions} options
 * @returns {Promise<SmokeResult>}
 */
export async function runNsisSmoke(options) {
  const deleteAppData = options.deleteAppData === true
  const installerPath = options.paths.nsisInstaller

  console.log(`FerroAPI NSIS installer smoke test (version ${options.version})`)
  if (deleteAppData) {
    console.log('Mode: opt-in --delete-app-data (uninstall uses /DELETEAPPDATA)')
  }

  await runStep('Preflight: verify installer artifact', async () => {
    await assertInstallerFile(installerPath, 'NSIS installer')
  })

  const folders = await getHostFolders()
  const layout = getNsisLayout(folders)

  await runStep('Preflight: check for existing installation', async () => {
    await assertNoExistingInstallation(folders)
  })

  const appDataBefore = await recordAppDataState(layout)
  if (deleteAppData && (appDataBefore.roamingExists || appDataBefore.localExists)) {
    return { status: 'skipped', message: formatDeleteAppDataSkipMessage(layout, appDataBefore) }
  }

  const state = createCleanupState()
  /** @type {unknown} */
  let primaryError = null

  try {
    state.tempRoot = await createTempRoot()
    if (deleteAppData) {
      state.appDataSentinels = await createAppDataSentinels(
        layout.roamingAppDataDir,
        layout.localAppDataDir,
      )
    }
    const workspaceDir = await createSentinelWorkspace(state.tempRoot)
    const sentinelBefore = await snapshotDirectory(workspaceDir)
    console.log(`  > Created temp fixtures: ${state.tempRoot}`)

    await runStep('Install silently (/S)', async () => {
      const result = await runCommand(installerPath, ['/S'], {
        cwd: options.repoRoot,
        timeoutMs: 180_000,
      })
      if (!result.ok || result.exitCode !== 0) {
        throw new Error(formatCommandFailure('NSIS installer /S', result))
      }
      state.fallbackUninstall = async () => {
        const rollback = await runCommand(layout.uninstallerPath, ['/S'], {
          cwd: options.repoRoot,
          timeoutMs: 120_000,
        })
        if (!rollback.ok || rollback.exitCode !== 0) {
          throw new Error(formatCommandFailure('Fallback NSIS uninstaller /S', rollback))
        }
        await waitFor(
          () => isNsisInstallationClean(layout, false),
          UNINSTALL_CLEANUP_TIMEOUT_MS,
          POLL_INTERVAL_MS,
        )
      }
    })

    await runStep('Verify installed files, shortcut, and registry metadata', async () => {
      await verifyNsisInstalled(layout, options.version)
    })

    if (!deleteAppData) {
      await runStep('Launch GUI, wait for window, close gracefully', async () => {
        await launchGuiAndVerify(layout, state)
      })
    }

    await runStep('Verify CLI version', async () => {
      const output = await verifyCliVersion(layout.cliExePath, layout.installDir, options.version)
      console.log(`    ${output}`)
    })

    await runStep('Uninstall silently', async () => {
      state.fallbackUninstall = null
      const args = deleteAppData ? ['/DELETEAPPDATA', '/S'] : ['/S']
      const result = await runCommand(layout.uninstallerPath, args, {
        cwd: options.repoRoot,
        timeoutMs: 120_000,
      })
      if (!result.ok || result.exitCode !== 0) {
        throw new Error(formatCommandFailure(`NSIS uninstaller ${args.join(' ')}`, result))
      }
    })

    await runStep('Verify uninstall cleanup, sentinel workspace, and app data', async () => {
      await waitFor(
        () => isNsisInstallationClean(layout, deleteAppData),
        UNINSTALL_CLEANUP_TIMEOUT_MS,
        POLL_INTERVAL_MS,
      )
      const problems = await collectNsisPostUninstallProblems({
        layout,
        workspaceDir,
        sentinelBefore,
        appDataBefore,
        deleteAppData,
      })
      if (problems.length > 0) {
        throw new Error(problems.map((problem) => `- ${problem}`).join('\n'))
      }
    })
  } catch (error) {
    primaryError = error
  }

  return finalizeRun(state, primaryError)
}

/**
 * Run the per-machine MSI install, verify, launch, and uninstall lifecycle.
 * @param {SmokeRunOptions} options
 * @returns {Promise<SmokeResult>}
 */
export async function runMsiSmoke(options) {
  if (!(await isElevated())) {
    return { status: 'skipped', message: formatMsiSkipMessage(options.repoRoot) }
  }

  const installerPath = options.paths.msiInstaller
  console.log(`FerroAPI MSI installer smoke test (version ${options.version})`)

  await runStep('Preflight: verify installer artifact', async () => {
    await assertInstallerFile(installerPath, 'MSI installer')
  })

  const folders = await getHostFolders()
  const layout = getMsiLayout(folders)

  await runStep('Preflight: check for existing installation', async () => {
    await assertNoExistingInstallation(folders)
  })

  const appDataBefore = await recordAppDataState(layout)
  const state = createCleanupState()
  /** @type {unknown} */
  let primaryError = null

  try {
    state.tempRoot = await createTempRoot()
    const workspaceDir = await createSentinelWorkspace(state.tempRoot)
    const sentinelBefore = await snapshotDirectory(workspaceDir)
    const installLog = path.join(state.tempRoot, 'msi-install.log')
    const uninstallLog = path.join(state.tempRoot, 'msi-uninstall.log')
    console.log(`  > Created temp fixtures: ${state.tempRoot}`)

    await runStep('Install silently with msiexec', async () => {
      const result = await runCommand(
        'msiexec.exe',
        ['/i', installerPath, '/qn', '/norestart', '/l*v', installLog],
        { cwd: options.repoRoot, timeoutMs: 300_000 },
      )
      if (!result.ok || result.exitCode !== 0) {
        throw new Error(await formatMsiexecFailure('MSI install', result, installLog))
      }
      state.fallbackUninstall = async () => {
        const rollback = await runCommand(
          'msiexec.exe',
          ['/x', installerPath, '/qn', '/norestart'],
          { cwd: options.repoRoot, timeoutMs: 300_000 },
        )
        if (!rollback.ok || rollback.exitCode !== 0) {
          throw new Error(formatCommandFailure('Fallback MSI uninstall', rollback))
        }
        await waitFor(
          () => isMsiInstallationClean(layout),
          UNINSTALL_CLEANUP_TIMEOUT_MS,
          POLL_INTERVAL_MS,
        )
      }
    })

    await runStep(
      'Verify installed files, Start Menu shortcut, and registry metadata',
      async () => {
        await verifyMsiInstalled(layout, options.version)
      },
    )

    await runStep('Launch GUI, wait for window, close gracefully', async () => {
      await launchGuiAndVerify(layout, state)
    })

    await runStep('Verify CLI version', async () => {
      const output = await verifyCliVersion(layout.cliExePath, layout.installDir, options.version)
      console.log(`    ${output}`)
    })

    await runStep('Uninstall silently with msiexec', async () => {
      state.fallbackUninstall = null
      const result = await runCommand(
        'msiexec.exe',
        ['/x', installerPath, '/qn', '/norestart', '/l*v', uninstallLog],
        { cwd: options.repoRoot, timeoutMs: 300_000 },
      )
      if (!result.ok || result.exitCode !== 0) {
        throw new Error(await formatMsiexecFailure('MSI uninstall', result, uninstallLog))
      }
    })

    await runStep('Verify uninstall cleanup, sentinel workspace, and app data', async () => {
      await waitFor(
        () => isMsiInstallationClean(layout),
        MSI_UNINSTALL_CLEANUP_TIMEOUT_MS,
        POLL_INTERVAL_MS,
      )
      const problems = await collectMsiPostUninstallProblems({
        layout,
        workspaceDir,
        sentinelBefore,
        appDataBefore,
      })
      if (problems.length > 0) {
        throw new Error(problems.map((problem) => `- ${problem}`).join('\n'))
      }
    })
  } catch (error) {
    primaryError = error
  }

  return finalizeRun(state, primaryError)
}

/**
 * Message shown when --delete-app-data is skipped because app data exists.
 * @param {NsisLayout} layout
 * @param {AppDataState} appDataBefore
 * @returns {string}
 */
export function formatDeleteAppDataSkipMessage(layout, appDataBefore) {
  /** @type {string[]} */
  const existing = []
  if (appDataBefore.roamingExists) {
    existing.push(layout.roamingAppDataDir)
  }
  if (appDataBefore.localExists) {
    existing.push(layout.localAppDataDir)
  }
  return [
    'SKIPPED: --delete-app-data requires both app data directories to be absent before the test.',
    'Existing app data was found and will not be modified:',
    ...existing.map((dir) => `  - ${dir}`),
    '',
    'Run without --delete-app-data to verify default uninstall preserves app data.',
    'Exit code 3 means the test was skipped, not passed.',
  ].join('\n')
}

/**
 * @returns {CleanupState}
 */
function createCleanupState() {
  return { tempRoot: null, appDataSentinels: null, guiPid: null, fallbackUninstall: null }
}

/**
 * Clean up harness resources and return the primary failure or success.
 * @param {CleanupState} state
 * @param {unknown} primaryError
 * @returns {Promise<SmokeResult>}
 */
async function finalizeRun(state, primaryError) {
  const cleanupIssues = await cleanupHarnessResources(state)
  if (primaryError !== null) {
    if (cleanupIssues.length > 0) {
      for (const issue of cleanupIssues) {
        console.error(`Cleanup issue: ${issue}`)
      }
    }
    throw primaryError
  }
  if (cleanupIssues.length > 0) {
    throw new Error(`Cleanup failed after a passing test: ${cleanupIssues.join('; ')}`)
  }
  return { status: 'passed' }
}

/**
 * Terminate our GUI process, roll back an installed package, remove app data
 * sentinels we created, and remove the temp fixture root.
 * @param {CleanupState} state
 * @returns {Promise<string[]>}
 */
async function cleanupHarnessResources(state) {
  /** @type {string[]} */
  const issues = []

  if (state.guiPid !== null) {
    const pid = state.guiPid
    state.guiPid = null
    try {
      await terminateProcess(pid)
    } catch (error) {
      issues.push(`Failed to stop GUI process ${pid}: ${errorMessage(error)}`)
    }
  }

  if (state.fallbackUninstall !== null) {
    const fallback = state.fallbackUninstall
    state.fallbackUninstall = null
    console.log('  > Failure cleanup: uninstalling the package installed by this test')
    try {
      await fallback()
    } catch (error) {
      issues.push(`Fallback uninstall failed: ${errorMessage(error)}`)
    }
  }

  if (state.appDataSentinels !== null) {
    const sentinels = state.appDataSentinels
    state.appDataSentinels = null
    try {
      await cleanupAppDataSentinels(sentinels)
    } catch (error) {
      issues.push(`App data sentinel cleanup: ${errorMessage(error)}`)
    }
  }

  if (state.tempRoot !== null) {
    const tempRoot = state.tempRoot
    state.tempRoot = null
    try {
      await removeTempRoot(tempRoot)
      console.log(`  > Removed temp fixtures: ${tempRoot}`)
    } catch (error) {
      issues.push(`Temp fixture cleanup: ${errorMessage(error)}`)
    }
  }

  return issues
}

/**
 * Log and run one lifecycle step.
 * @template T
 * @param {string} title
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
async function runStep(title, action) {
  console.log(`  > ${title}`)
  try {
    return await action()
  } catch (error) {
    throw new Error(`${title}: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * @param {string} installerPath
 * @param {string} label
 * @returns {Promise<void>}
 */
async function assertInstallerFile(installerPath, label) {
  const info = await inspectPath(installerPath)
  if (!info.exists || !info.isFile || info.size === 0) {
    throw new Error(
      `${label} is missing or empty: ${installerPath}\nBuild the Windows bundles first with "pnpm build:windows".`,
    )
  }
}

/**
 * @param {HostFolders} folders
 * @returns {Promise<void>}
 */
async function assertNoExistingInstallation(folders) {
  const reasons = await detectExistingInstallation(folders)
  if (reasons.length > 0) {
    throw new Error(
      [
        'Refusing to run: an existing FerroAPI installation or leftover was detected. Remove it before running the smoke test.',
        ...reasons.map((reason) => `- ${reason}`),
      ].join('\n'),
    )
  }
}

/**
 * Detect registry keys, install directories, shortcuts, and running processes
 * that indicate an existing FerroAPI installation.
 * @param {HostFolders} folders
 * @returns {Promise<string[]>}
 */
async function detectExistingInstallation(folders) {
  const nsis = getNsisLayout(folders)
  const msi = getMsiLayout(folders)

  const [nsisArpKey, installLocationKey, hkcuArpEntries, hklmArpEntries, runningProcesses] =
    await Promise.all([
      readRegistryKey(nsis.arpKey.hive, nsis.arpKey.key),
      readRegistryKey(nsis.installLocationKey.hive, nsis.installLocationKey.key),
      findArpEntries('HKCU', [UNINSTALL_ROOT_KEY], PRODUCT_NAME),
      findArpEntries('HKLM', [...MSI_ARP_ROOTS], PRODUCT_NAME),
      getRunningProcesses([PRODUCT_NAME, 'ferro']),
    ])

  /** @type {string[]} */
  const reasons = []
  if (nsisArpKey.exists) {
    reasons.push(`registry key exists: ${formatRegistryKey(nsis.arpKey)}`)
  }
  if (installLocationKey.exists) {
    reasons.push(`registry key exists: ${formatRegistryKey(nsis.installLocationKey)}`)
  }

  const nsisArpId = `${nsis.arpKey.hive}\\${nsis.arpKey.key}`
  for (const entry of [...hkcuArpEntries, ...hklmArpEntries]) {
    const id = `${entry.hive}\\${entry.key}`
    if (id !== nsisArpId) {
      reasons.push(`Add/Remove Programs entry exists: ${id}`)
    }
  }

  /** @type {{ label: string, target: string }[]} */
  const pathChecks = [
    { label: 'NSIS install directory', target: nsis.installDir },
    { label: 'MSI install directory', target: msi.installDir },
    { label: 'Start Menu folder (current user)', target: nsis.startMenuFolder },
    { label: 'Start Menu shortcut (current user)', target: nsis.startMenuShortcut },
    { label: 'Start Menu folder (all users)', target: msi.startMenuFolders[0] },
    { label: 'Start Menu shortcut (all users)', target: msi.startMenuShortcuts[0] },
    {
      label: 'Desktop shortcut (current user)',
      target: path.join(folders.desktop, `${PRODUCT_NAME}.lnk`),
    },
    {
      label: 'Desktop shortcut (all users)',
      target: path.join(folders.commonDesktop, `${PRODUCT_NAME}.lnk`),
    },
  ]
  const pathResults = await Promise.all(
    pathChecks.map(async (check) => ({ ...check, exists: await pathExists(check.target) })),
  )
  for (const result of pathResults) {
    if (result.exists) {
      reasons.push(`${result.label} exists: ${result.target}`)
    }
  }

  for (const process of runningProcesses) {
    const detail = process.path === null ? '' : `, ${process.path}`
    reasons.push(`Process ${process.processName} is running (pid ${process.id}${detail})`)
  }

  return [...new Set(reasons)]
}

/**
 * @param {NsisLayout | MsiLayout} layout
 * @returns {Promise<AppDataState>}
 */
async function recordAppDataState(layout) {
  return {
    roamingExists: await pathExists(layout.roamingAppDataDir),
    localExists: await pathExists(layout.localAppDataDir),
  }
}

/**
 * @param {NsisLayout} layout
 * @param {string} version
 * @returns {Promise<void>}
 */
async function verifyNsisInstalled(layout, version) {
  /** @type {string[]} */
  const problems = []

  await collectMissingFiles(
    [
      ['GUI executable', layout.guiExePath],
      ['CLI executable', layout.cliExePath],
      ['Uninstaller', layout.uninstallerPath],
    ],
    problems,
  )

  problems.push(
    ...(await verifyShortcut(layout.startMenuShortcut, layout.guiExePath, 'Start Menu shortcut')),
  )

  const arp = await readRegistryKey(layout.arpKey.hive, layout.arpKey.key)
  if (!arp.exists) {
    problems.push(
      `Add/Remove Programs registry key is missing: ${formatRegistryKey(layout.arpKey)}`,
    )
  } else {
    const mismatches = compareArpValues(arp.values, getExpectedArpMetadata('nsis', layout, version))
    for (const mismatch of mismatches) {
      problems.push(formatRegistryMismatch('ARP', mismatch))
    }
  }

  const location = await readRegistryKey(
    layout.installLocationKey.hive,
    layout.installLocationKey.key,
  )
  if (!location.exists) {
    problems.push(
      `Install-location registry key is missing: ${formatRegistryKey(layout.installLocationKey)}`,
    )
  } else if (location.defaultValue === null) {
    problems.push(
      `Install-location registry key has no default value: ${formatRegistryKey(layout.installLocationKey)}`,
    )
  } else if (!windowsPathsEqual(location.defaultValue, layout.installDir)) {
    problems.push(
      `Install-location value mismatch: expected "${layout.installDir}", found "${location.defaultValue}"`,
    )
  }

  if (problems.length > 0) {
    throw new Error(problems.map((problem) => `- ${problem}`).join('\n'))
  }
}

/**
 * @param {MsiLayout} layout
 * @param {string} version
 * @returns {Promise<void>}
 */
async function verifyMsiInstalled(layout, version) {
  /** @type {string[]} */
  const problems = []

  await collectMissingFiles(
    [
      ['GUI executable', layout.guiExePath],
      ['CLI executable', layout.cliExePath],
    ],
    problems,
  )

  problems.push(
    ...(await verifyAnyShortcut(
      layout.startMenuShortcuts,
      layout.guiExePath,
      'Start Menu shortcut',
    )),
  )

  const arpEntries = await findArpEntriesForLayout(layout, PRODUCT_NAME)
  if (arpEntries.length === 0) {
    problems.push(`No Add/Remove Programs entry with DisplayName "${PRODUCT_NAME}" was found.`)
  } else if (arpEntries.length > 1) {
    problems.push(
      `Expected exactly one Add/Remove Programs entry, found ${arpEntries.length}: ${arpEntries
        .map((entry) => `${entry.hive}\\${entry.key}`)
        .join(', ')}`,
    )
  } else {
    const mismatches = compareArpValues(
      arpEntries[0].values,
      getExpectedArpMetadata('msi', layout, version),
    )
    for (const mismatch of mismatches) {
      problems.push(formatRegistryMismatch('ARP', mismatch))
    }
  }

  const location = await readRegistryKey(
    layout.installLocationKey.hive,
    layout.installLocationKey.key,
  )
  if (!location.exists) {
    problems.push(
      `Install-location registry key is missing: ${formatRegistryKey(layout.installLocationKey)}`,
    )
  } else {
    const installDirValue = location.values.InstallDir
    if (installDirValue === undefined) {
      problems.push(
        `Install-location registry value InstallDir is missing: ${formatRegistryKey(layout.installLocationKey)}`,
      )
    } else if (!windowsPathsEqual(installDirValue, layout.installDir)) {
      problems.push(
        `Install-location value mismatch: expected "${layout.installDir}", found "${installDirValue}"`,
      )
    }
  }

  if (problems.length > 0) {
    throw new Error(problems.map((problem) => `- ${problem}`).join('\n'))
  }
}

/**
 * Launch the installed GUI, wait for the main window, then close it gracefully.
 * @param {NsisLayout | MsiLayout} layout
 * @param {CleanupState} state
 * @returns {Promise<void>}
 */
async function launchGuiAndVerify(layout, state) {
  const child = startProcess(layout.guiExePath, [], { cwd: layout.installDir })
  // Spawn failures are reported through child.pid being undefined; keep an error listener
  // so Node never treats a late child error as unhandled.
  child.once('error', () => {})
  const pid = child.pid
  if (pid === undefined) {
    throw new Error(`Failed to start ${layout.guiExePath}: no process id was returned.`)
  }
  state.guiPid = pid

  const deadline = Date.now() + GUI_WINDOW_TIMEOUT_MS
  /** @type {import('./host.mjs').ProcessInfo | null} */
  let lastInfo = null
  let windowSeen = false

  while (Date.now() < deadline) {
    await sleep(250)
    lastInfo = await getProcessInfo(pid)
    if (lastInfo.exists && isExpectedWindowTitle(lastInfo.mainWindowTitle)) {
      windowSeen = true
      break
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      const code = child.exitCode === null ? 'unknown' : String(child.exitCode)
      const signal = child.signalCode === null ? '' : `, signal ${child.signalCode}`
      throw new Error(
        `${layout.guiExePath} exited before showing the "${EXPECTED_WINDOW_TITLE}" window (exit code ${code}${signal}).`,
      )
    }
  }

  if (!windowSeen) {
    let observed = 'process was not observed'
    if (lastInfo !== null) {
      observed = lastInfo.exists
        ? `last window title: "${lastInfo.mainWindowTitle}"`
        : 'process exited before showing a window'
    }
    throw new Error(
      `Timed out after ${GUI_WINDOW_TIMEOUT_MS / 1000}s waiting for the "${EXPECTED_WINDOW_TITLE}" window (${observed}).`,
    )
  }

  const closeResult = await closeProcessGracefully(pid, GUI_CLOSE_GRACE_MS)
  if (closeResult.forced) {
    console.log(
      `    warning: GUI process ${pid} did not close gracefully within ${GUI_CLOSE_GRACE_MS / 1000}s; force-killed only pid ${pid}.`,
    )
  }

  const exited = await waitFor(async () => !(await getProcessInfo(pid)).exists, 5_000, 200)
  if (!exited) {
    throw new Error(`GUI process ${pid} is still running after close.`)
  }
  state.guiPid = null
}

/**
 * @param {string} cliExePath
 * @param {string} cwd
 * @param {string} version
 * @returns {Promise<string>}
 */
async function verifyCliVersion(cliExePath, cwd, version) {
  const result = await runCommand(cliExePath, ['--version'], { cwd, timeoutMs: 30_000 })
  if (!result.ok || result.exitCode !== 0) {
    throw new Error(formatCommandFailure(`"${cliExePath}" --version`, result))
  }
  const output = `${result.stdout}\n${result.stderr}`.trim()
  if (!versionOutputMatches(output, version)) {
    throw new Error(
      `"${cliExePath}" --version output does not include ${version}: ${output || '(empty output)'}`,
    )
  }
  return output
}

/**
 * @param {[string, string][]} files
 * @param {string[]} problems
 * @returns {Promise<void>}
 */
async function collectMissingFiles(files, problems) {
  for (const [label, filePath] of files) {
    const info = await inspectPath(filePath)
    if (!info.exists || !info.isFile || info.size === 0) {
      problems.push(`${label} is missing or empty: ${filePath}`)
    }
  }
}

/**
 * @param {string} shortcutPath
 * @param {string} expectedTarget
 * @param {string} label
 * @returns {Promise<string[]>}
 */
async function verifyShortcut(shortcutPath, expectedTarget, label) {
  const shortcut = await readShortcut(shortcutPath)
  if (!shortcut.exists) {
    return [`${label} is missing: ${shortcutPath}`]
  }
  if (!shortcutTargetMatches(shortcut.targetPath, expectedTarget)) {
    return [
      `${label} target mismatch: expected "${expectedTarget}", found "${shortcut.targetPath || '(empty)'}"`,
    ]
  }
  return []
}

/**
 * Verify at least one candidate shortcut exists and all existing candidates target the expected exe.
 * @param {string[]} shortcutPaths
 * @param {string} expectedTarget
 * @param {string} label
 * @returns {Promise<string[]>}
 */
async function verifyAnyShortcut(shortcutPaths, expectedTarget, label) {
  /** @type {{ targetPath: string, shortcutPath: string }[]} */
  const existing = []
  for (const shortcutPath of shortcutPaths) {
    const shortcut = await readShortcut(shortcutPath)
    if (shortcut.exists) {
      existing.push({ targetPath: shortcut.targetPath, shortcutPath })
    }
  }
  if (existing.length === 0) {
    return [`${label} is missing (checked: ${shortcutPaths.join(', ')})`]
  }
  /** @type {string[]} */
  const problems = []
  for (const shortcut of existing) {
    if (!shortcutTargetMatches(shortcut.targetPath, expectedTarget)) {
      problems.push(
        `${label} target mismatch at ${shortcut.shortcutPath}: expected "${expectedTarget}", found "${shortcut.targetPath || '(empty)'}"`,
      )
    }
  }
  return problems
}

/**
 * @param {string} context
 * @param {RegistryMismatch} mismatch
 * @returns {string}
 */
function formatRegistryMismatch(context, mismatch) {
  const actual = mismatch.actual === undefined ? '(missing)' : `"${mismatch.actual}"`
  return `${context} value ${mismatch.field} mismatch: expected "${mismatch.expected}", found ${actual}`
}

/**
 * @param {NsisLayout} layout
 * @param {boolean} deleteAppData
 * @returns {Promise<boolean>}
 */
async function isNsisInstallationClean(layout, deleteAppData) {
  const [
    installDir,
    guiExe,
    cliExe,
    uninstaller,
    startMenuFolder,
    startMenuShortcut,
    desktopShortcut,
    arp,
    location,
    roamingAppData,
    localAppData,
  ] = await Promise.all([
    pathExists(layout.installDir),
    pathExists(layout.guiExePath),
    pathExists(layout.cliExePath),
    pathExists(layout.uninstallerPath),
    pathExists(layout.startMenuFolder),
    pathExists(layout.startMenuShortcut),
    pathExists(layout.desktopShortcut),
    readRegistryKey(layout.arpKey.hive, layout.arpKey.key),
    readRegistryKey(layout.installLocationKey.hive, layout.installLocationKey.key),
    deleteAppData ? pathExists(layout.roamingAppDataDir) : Promise.resolve(false),
    deleteAppData ? pathExists(layout.localAppDataDir) : Promise.resolve(false),
  ])

  return (
    !installDir &&
    !guiExe &&
    !cliExe &&
    !uninstaller &&
    !startMenuFolder &&
    !startMenuShortcut &&
    !desktopShortcut &&
    !arp.exists &&
    !location.exists &&
    !roamingAppData &&
    !localAppData
  )
}

/**
 * @param {object} input
 * @param {NsisLayout} input.layout
 * @param {string} input.workspaceDir
 * @param {FileSnapshotEntry[]} input.sentinelBefore
 * @param {AppDataState} input.appDataBefore
 * @param {boolean} input.deleteAppData
 * @returns {Promise<string[]>}
 */
async function collectNsisPostUninstallProblems(input) {
  const { layout, workspaceDir, sentinelBefore, appDataBefore, deleteAppData } = input
  /** @type {string[]} */
  const problems = []

  /** @type {[string, string][]} */
  const pathChecks = [
    ['Install directory', layout.installDir],
    ['GUI executable', layout.guiExePath],
    ['CLI executable', layout.cliExePath],
    ['Uninstaller', layout.uninstallerPath],
    ['Start Menu folder', layout.startMenuFolder],
    ['Start Menu shortcut', layout.startMenuShortcut],
    ['Desktop shortcut', layout.desktopShortcut],
  ]
  for (const [label, target] of pathChecks) {
    if (await pathExists(target)) {
      problems.push(`${label} still exists: ${target}`)
    }
  }

  const arp = await readRegistryKey(layout.arpKey.hive, layout.arpKey.key)
  const arpEntries = await findArpEntries('HKCU', [UNINSTALL_ROOT_KEY], PRODUCT_NAME)
  if (arp.exists || arpEntries.length > 0) {
    problems.push(`Add/Remove Programs entry still exists: ${formatRegistryKey(layout.arpKey)}`)
  }

  const location = await readRegistryKey(
    layout.installLocationKey.hive,
    layout.installLocationKey.key,
  )
  if (location.exists) {
    problems.push(
      `Install-location registry key still exists: ${formatRegistryKey(layout.installLocationKey)}`,
    )
  }

  const sentinelAfter = await snapshotDirectory(workspaceDir)
  problems.push(...compareFileSnapshots(sentinelBefore, sentinelAfter))

  if (deleteAppData) {
    if (await pathExists(layout.roamingAppDataDir)) {
      problems.push(
        `Roaming app data directory still exists after /DELETEAPPDATA: ${layout.roamingAppDataDir}`,
      )
    }
    if (await pathExists(layout.localAppDataDir)) {
      problems.push(
        `Local app data directory still exists after /DELETEAPPDATA: ${layout.localAppDataDir}`,
      )
    }
  } else {
    if (appDataBefore.roamingExists && !(await pathExists(layout.roamingAppDataDir))) {
      problems.push(
        `Roaming app data directory was removed by default uninstall: ${layout.roamingAppDataDir}`,
      )
    }
    if (appDataBefore.localExists && !(await pathExists(layout.localAppDataDir))) {
      problems.push(
        `Local app data directory was removed by default uninstall: ${layout.localAppDataDir}`,
      )
    }
  }

  return problems
}

/**
 * @param {MsiLayout} layout
 * @param {string} displayName
 * @returns {Promise<import('./host.mjs').ArpEntry[]>}
 */
async function findArpEntriesForLayout(layout, displayName) {
  /** @type {import('./host.mjs').ArpEntry[]} */
  const entries = []
  const seen = new Set()
  for (const root of layout.arpSearchRoots) {
    const found = await findArpEntries(root.hive, [root.key], displayName)
    for (const entry of found) {
      const id = `${entry.hive}\\${entry.key}`
      if (!seen.has(id)) {
        seen.add(id)
        entries.push(entry)
      }
    }
  }
  return entries
}

/**
 * @param {MsiLayout} layout
 * @returns {Promise<boolean>}
 */
async function isMsiInstallationClean(layout) {
  for (const target of [
    layout.installDir,
    layout.guiExePath,
    layout.cliExePath,
    ...layout.startMenuFolders,
    ...layout.startMenuShortcuts,
    ...layout.desktopShortcuts,
  ]) {
    if (await pathExists(target)) {
      return false
    }
  }
  const arpEntries = await findArpEntriesForLayout(layout, PRODUCT_NAME)
  if (arpEntries.length > 0) {
    return false
  }
  const location = await readRegistryKey(
    layout.installLocationKey.hive,
    layout.installLocationKey.key,
  )
  return !location.exists
}

/**
 * @param {object} input
 * @param {MsiLayout} input.layout
 * @param {string} input.workspaceDir
 * @param {FileSnapshotEntry[]} input.sentinelBefore
 * @param {AppDataState} input.appDataBefore
 * @returns {Promise<string[]>}
 */
async function collectMsiPostUninstallProblems(input) {
  const { layout, workspaceDir, sentinelBefore, appDataBefore } = input
  /** @type {string[]} */
  const problems = []

  /** @type {[string, string][]} */
  const pathChecks = [
    ['Install directory', layout.installDir],
    ['GUI executable', layout.guiExePath],
    ['CLI executable', layout.cliExePath],
    ...layout.startMenuFolders.map(
      /** @returns {[string, string]} */
      (target) => ['Start Menu folder', target],
    ),
    ...layout.startMenuShortcuts.map(
      /** @returns {[string, string]} */
      (target) => ['Start Menu shortcut', target],
    ),
    ...layout.desktopShortcuts.map(
      /** @returns {[string, string]} */
      (target) => ['Desktop shortcut', target],
    ),
  ]
  for (const [label, target] of pathChecks) {
    if (await pathExists(target)) {
      problems.push(`${label} still exists: ${target}`)
    }
  }

  const arpEntries = await findArpEntriesForLayout(layout, PRODUCT_NAME)
  if (arpEntries.length > 0) {
    problems.push(
      `Add/Remove Programs entry still exists: ${arpEntries
        .map((entry) => `${entry.hive}\\${entry.key}`)
        .join(', ')}`,
    )
  }

  const location = await readRegistryKey(
    layout.installLocationKey.hive,
    layout.installLocationKey.key,
  )
  if (location.exists) {
    problems.push(
      `Install-location registry key still exists: ${formatRegistryKey(layout.installLocationKey)}`,
    )
  }

  const sentinelAfter = await snapshotDirectory(workspaceDir)
  problems.push(...compareFileSnapshots(sentinelBefore, sentinelAfter))

  if (appDataBefore.roamingExists && !(await pathExists(layout.roamingAppDataDir))) {
    problems.push(
      `Roaming app data directory was removed by MSI uninstall: ${layout.roamingAppDataDir}`,
    )
  }
  if (appDataBefore.localExists && !(await pathExists(layout.localAppDataDir))) {
    problems.push(
      `Local app data directory was removed by MSI uninstall: ${layout.localAppDataDir}`,
    )
  }

  return problems
}

/**
 * @param {string} label
 * @param {import('./host.mjs').CommandResult} result
 * @param {string} logPath
 * @returns {Promise<string>}
 */
async function formatMsiexecFailure(label, result, logPath) {
  const base = formatCommandFailure(label, result)
  const tail = await readLogTail(logPath)
  if (tail.length === 0) {
    return base
  }
  return `${base}\nMSI log tail:\n${tail}`
}

/**
 * @param {string} logPath
 * @param {number} [maxChars]
 * @returns {Promise<string>}
 */
async function readLogTail(logPath, maxChars = 2000) {
  try {
    const text = (await readFile(logPath, 'utf8')).trim()
    return text.length > maxChars ? text.slice(-maxChars) : text
  } catch {
    return ''
  }
}

/**
 * @param {() => Promise<boolean> | boolean} predicate
 * @param {number} timeoutMs
 * @param {number} intervalMs
 * @returns {Promise<boolean>}
 */
async function waitFor(predicate, timeoutMs, intervalMs) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await predicate()) {
      return true
    }
    if (Date.now() >= deadline) {
      return false
    }
    await sleep(intervalMs)
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
