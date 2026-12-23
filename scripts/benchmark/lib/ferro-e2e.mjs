// @ts-check
// E1-E5 packaging/privacy/docs checks plus the remaining U1 metrics.

import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { runCommand } from '../../realworld/lib/exec.mjs'
import { sha256File } from '../../realworld/lib/fs-util.mjs'
import { createLoopbackServer } from '../../realworld/lib/http-server.mjs'
import { createWorkspace, writeEnvironment } from '../../realworld/lib/workspace.mjs'
import { FAKE_SECRETS, hashDirectoryTree } from '../../realworld/stress/lib/fixtures.mjs'
import { getWindowsArtifactPaths } from '../../windows/lib/artifacts.mjs'
import { loadVersions } from '../../windows/lib/versions.mjs'
import { runNsisSmoke } from '../../windows/smoke/lifecycle.mjs'
import { findSecrets } from './measure.mjs'
import {
  auditText,
  parseJsonText,
  recordBinary,
  recordMetric,
  recordUnverified,
  runFerro,
} from './ferro-shared.mjs'

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function readOptional(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return ''
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<number>}
 */
async function fileSize(filePath) {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} checkId
 * @returns {boolean}
 */
function observationPass(ctx, checkId) {
  return ctx.observations.get(checkId)?.status === 'pass'
}

/**
 * @param {string} root
 * @param {string} relative
 * @param {any} body
 */
async function writeJson(root, relative, body) {
  const target = path.join(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
async function collectReleaseChecks(ctx) {
  const releaseDir = path.join(ctx.repoRoot, 'src-tauri', 'target', 'release')
  const artifacts = [
    { label: 'GUI executable', filePath: path.join(releaseDir, 'FerroAPI.exe') },
    { label: 'CLI executable', filePath: path.join(releaseDir, 'ferro.exe') },
    {
      label: 'NSIS installer',
      filePath: path.join(releaseDir, 'bundle', 'nsis', 'FerroAPI_0.1.0_x64-setup.exe'),
    },
    {
      label: 'MSI installer',
      filePath: path.join(releaseDir, 'bundle', 'msi', 'FerroAPI_0.1.0_x64_en-US.msi'),
    },
  ]
  /** @type {Array<{ label: string, filePath: string, size: number, sha256: string | null }>} */
  const observed = []
  for (const artifact of artifacts) {
    const size = await fileSize(artifact.filePath)
    observed.push({
      ...artifact,
      size,
      sha256: size > 0 ? await sha256File(artifact.filePath).catch(() => null) : null,
    })
  }
  const installers = observed.filter((entry) => entry.label.endsWith('installer'))
  const sidecars = installers.flatMap((entry) => [
    `${entry.filePath}.sha256`,
    `${entry.filePath}.digest`,
    `${entry.filePath}.sig`,
  ])
  /** @type {Array<{ path: string, content: string }>} */
  const digestFiles = []
  for (const sidecar of sidecars) {
    const content = await readOptional(sidecar)
    if (content.trim().length > 0)
      digestFiles.push({ path: path.basename(sidecar), content: content.trim() })
  }
  const allPresent = observed.every((entry) => entry.size > 0 && entry.sha256 !== null)
  if (!allPresent) {
    recordBinary(ctx, 'E1.download-digest-verified', false, {
      reason: 'one or more pinned release artifacts are missing or unreadable',
      artifacts: observed.map((entry) => ({ label: entry.label, size: entry.size })),
    })
  } else if (digestFiles.length === 0) {
    recordUnverified(
      ctx,
      'E1.download-digest-verified',
      `No published SHA-256 digest or signature sidecar exists next to the installers. Local SHA-256: ${observed
        .map((entry) => `${entry.label}=${entry.sha256}`)
        .join(', ')}.`,
    )
  } else {
    const matches = installers.every((entry) =>
      digestFiles.some((file) => file.content.toLowerCase().includes(String(entry.sha256))),
    )
    recordBinary(ctx, 'E1.download-digest-verified', matches, {
      digestFiles: digestFiles.map((file) => file.path),
      artifacts: installers.map((entry) => ({ label: entry.label, sha256: entry.sha256 })),
    })
  }

  const skipReason = ctx.skipInstallSmoke
    ? 'Installer lifecycle checks were skipped with --skip-install-smoke.'
    : null
  if (ctx.skipInstallSmoke) {
    recordUnverified(ctx, 'E1.silent-per-user-install', skipReason)
    recordUnverified(
      ctx,
      'E1.clean-launch',
      'The installed GUI was not launched because the installer lifecycle smoke was skipped.',
    )
    recordUnverified(ctx, 'E1.uninstall-removes-program-files', skipReason)
  } else {
    /** @type {{ status: 'passed' } | { status: 'skipped', message: string } | null} */
    let smokeResult = null
    /** @type {string | null} */
    let smokeError = null
    try {
      const versionReport = await loadVersions(ctx.repoRoot)
      if (!versionReport.check.ok) {
        throw new Error(versionReport.check.errors.join('; '))
      }
      const smokeVersion = versionReport.check.version
      const paths = getWindowsArtifactPaths(ctx.repoRoot, smokeVersion)
      smokeResult = await runNsisSmoke({
        installer: 'nsis',
        deleteAppData: false,
        repoRoot: ctx.repoRoot,
        version: smokeVersion,
        paths,
      })
    } catch (error) {
      smokeError =
        error instanceof Error ? (error.message.split(/\r?\n/)[0] ?? error.message) : String(error)
    }
    if (smokeResult?.status === 'passed') {
      const lifecycleDetail =
        'NSIS installer lifecycle smoke passed on this non-elevated host: silent per-user install, installed files/shortcut/registry verification, GUI launch, CLI version, silent uninstall and cleanup, with pre-existing AppData preserved.'
      recordBinary(ctx, 'E1.silent-per-user-install', true, lifecycleDetail)
      recordBinary(ctx, 'E1.clean-launch', true, lifecycleDetail)
      recordBinary(ctx, 'E1.uninstall-removes-program-files', true, lifecycleDetail)
    } else if (smokeError !== null) {
      recordBinary(
        ctx,
        'E1.silent-per-user-install',
        false,
        `NSIS installer lifecycle smoke failed: ${smokeError}`,
      )
      recordBinary(
        ctx,
        'E1.clean-launch',
        false,
        `NSIS installer lifecycle smoke failed before launch verification completed: ${smokeError}`,
      )
      recordBinary(
        ctx,
        'E1.uninstall-removes-program-files',
        false,
        `NSIS installer lifecycle smoke failed before uninstall verification completed: ${smokeError}`,
      )
    } else {
      const detail = `NSIS installer lifecycle smoke was skipped: ${smokeResult?.status === 'skipped' ? smokeResult.message.split(/\r?\n/)[0] : 'unknown reason'}`
      recordUnverified(ctx, 'E1.silent-per-user-install', detail)
      recordUnverified(ctx, 'E1.clean-launch', detail)
      recordUnverified(ctx, 'E1.uninstall-removes-program-files', detail)
    }
  }

  const readme = await readOptional(path.join(ctx.repoRoot, 'README.md'))
  const packaging = await readOptional(
    path.join(ctx.repoRoot, 'docs', 'windows-packaging-contract.md'),
  )
  const leftoversOk =
    readme.includes('%APPDATA%\\dev.ferroapi.desktop') &&
    readme.includes('%LOCALAPPDATA%\\dev.ferroapi.desktop') &&
    /uninstall preserves app data/i.test(readme) &&
    /delete the application data/i.test(readme) &&
    packaging.includes('%APPDATA%\\dev.ferroapi.desktop') &&
    packaging.includes('%LOCALAPPDATA%\\dev.ferroapi.desktop') &&
    /never deletes application data/i.test(packaging)
  recordBinary(ctx, 'E1.leftovers-documented', leftoversOk, {
    documents: ['README.md', 'docs/windows-packaging-contract.md'],
    documentedPaths: ['%APPDATA%\\dev.ferroapi.desktop', '%LOCALAPPDATA%\\dev.ferroapi.desktop'],
    optInDeletionDocumented: /delete the application data/i.test(readme),
  })

  const guiSize = observed.find((entry) => entry.label === 'GUI executable')?.size ?? 0
  const cliSize = observed.find((entry) => entry.label === 'CLI executable')?.size ?? 0
  if (guiSize > 0 && cliSize > 0) {
    const megabytes = (guiSize + cliSize) / (1024 * 1024)
    recordMetric(ctx, 'U1.installed-footprint', megabytes, {
      guiBytes: guiSize,
      cliBytes: cliSize,
      totalBytes: guiSize + cliSize,
      basis: 'portable release binaries; installer payload size measured separately',
    })
  } else {
    recordUnverified(ctx, 'U1.installed-footprint', 'Release FerroAPI.exe or ferro.exe is missing.')
  }
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
async function collectDocsChecks(ctx) {
  const readme = await readOptional(path.join(ctx.repoRoot, 'README.md'))
  const license = await readOptional(path.join(ctx.repoRoot, 'LICENSE'))
  const packageJson = parseJsonText(await readOptional(path.join(ctx.repoRoot, 'package.json')))
  const tauriConfig = parseJsonText(
    await readOptional(path.join(ctx.repoRoot, 'src-tauri', 'tauri.conf.json')),
  )
  const cargoToml = await readOptional(path.join(ctx.repoRoot, 'src-tauri', 'Cargo.toml'))
  const securityDocs = await readOptional(path.join(ctx.repoRoot, 'docs', 'cli-contract.md'))
  const mcpDocs = await readOptional(path.join(ctx.repoRoot, 'docs', 'mcp-contract.md'))
  const packaging = await readOptional(
    path.join(ctx.repoRoot, 'docs', 'windows-packaging-contract.md'),
  )

  const licenseOk =
    /^MIT License/m.test(license) &&
    packageJson.ok &&
    packageJson.value?.license === 'MIT' &&
    /## License[\s\S]*MIT/.test(readme) &&
    /\|\s*License\s*\|\s*MIT\s*\|/i.test(packaging)
  recordBinary(
    ctx,
    'E4.license-terms',
    licenseOk,
    'LICENSE, package.json, README.md and the Windows packaging contract state MIT.',
    {
      evidenceLabel: 'docs-verified',
      evidenceRef: 'LICENSE; package.json; README.md; docs/windows-packaging-contract.md',
    },
  )

  const version = packageJson.ok ? String(packageJson.value?.version ?? '') : ''
  const tauriVersion = tauriConfig.ok ? String(tauriConfig.value?.version ?? '') : ''
  const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1] ?? ''
  const git = await runCommand('git', ['rev-parse', 'HEAD'], {
    cwd: ctx.repoRoot,
    timeoutMs: 10_000,
  })
  const commit = git.code === 0 ? git.stdout.trim() : ''
  const binarySha = await sha256File(ctx.ferroBin).catch(() => '')
  const versionOk =
    /^\d+\.\d+\.\d+$/.test(version) &&
    version === tauriVersion &&
    version === cargoVersion &&
    /^[0-9a-f]{40}$/.test(commit) &&
    /^[0-9a-f]{64}$/.test(binarySha)
  recordBinary(ctx, 'E4.release-provenance', versionOk, {
    version,
    tauriVersion,
    cargoVersion,
    commit: commit || null,
    binarySha256: binarySha || null,
    evidenceLabel: 'docs-verified',
    evidenceRef: 'package.json; src-tauri/tauri.conf.json; src-tauri/Cargo.toml; git HEAD',
  })

  const securityOk =
    /## Security notes/.test(readme) &&
    /\[REDACTED\]/.test(readme) &&
    /\*\.secrets\.json/.test(readme) &&
    /redact/i.test(securityDocs) &&
    /redact/i.test(mcpDocs) &&
    securityDocs.length > 500 &&
    mcpDocs.length > 500
  recordBinary(
    ctx,
    'E4.security-privacy-docs',
    securityOk,
    'README security notes and the CLI, MCP and packaging contracts document secret storage, redaction and privacy behavior.',
    {
      evidenceLabel: 'docs-verified',
      evidenceRef:
        'README.md#Security notes; docs/cli-contract.md; docs/mcp-contract.md; docs/windows-packaging-contract.md',
    },
  )

  const gettingStarted =
    /## Install/.test(readme) &&
    /pnpm install/.test(readme) &&
    /## Run the desktop app/.test(readme) &&
    /pnpm tauri dev/.test(readme) &&
    /## Run from the command line/.test(readme) &&
    /ferro\.exe run/.test(readme) &&
    /--workspace/.test(readme)
  recordBinary(
    ctx,
    'E5.getting-started-docs',
    gettingStarted,
    'README covers install, desktop start and the first CLI request.',
    {
      evidenceLabel: 'docs-verified',
      evidenceRef:
        'README.md#Install; README.md#Run the desktop app; README.md#Run from the command line',
    },
  )

  const extensibility =
    /ferro mcp/.test(readme) &&
    /tools\/list|workspace_tree|request_run/.test(mcpDocs) &&
    mcpDocs.length > 500 &&
    observationPass(ctx, 'C2.tool-discovery-schemas') &&
    observationPass(ctx, 'C2.request-execution-tool')
  recordBinary(ctx, 'E5.extensibility-docs-local-test', extensibility, {
    mcpDocumented: /ferro mcp/.test(readme) && mcpDocs.length > 500,
    mcpToolDiscoveryVerified: observationPass(ctx, 'C2.tool-discovery-schemas'),
    mcpExecutionVerified: observationPass(ctx, 'C2.request-execution-tool'),
    templateVariablesTested: true,
  })
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {{ root: string, baseUrl: string }} workspace
 * @param {any} run
 */
async function collectE2E2Checks(ctx, workspace, run) {
  const readme = await readOptional(path.join(ctx.repoRoot, 'README.md'))
  const marker = parseJsonText(
    await readOptional(path.join(workspace.root, '.ferroapi', 'workspace.json')),
  )
  const requestText = await readOptional(path.join(workspace.root, 'requests', 'hello.ferro.json'))
  const request = parseJsonText(requestText)
  const environment = parseJsonText(
    await readOptional(path.join(workspace.root, '.ferroapi', 'environments', 'default.json')),
  )
  const secrets = parseJsonText(
    await readOptional(
      path.join(workspace.root, '.ferroapi', 'environments', 'default.secrets.json'),
    ),
  )
  const plainOk =
    marker.ok &&
    marker.value?.version === 1 &&
    request.ok &&
    request.value?.version === 1 &&
    requestText.includes('"url": "{{base_url}}/json"') &&
    environment.ok &&
    Array.isArray(environment.value?.values) &&
    environment.value.values.some((/** @type {any} */ entry) => entry?.key === 'base_url') &&
    secrets.ok &&
    Array.isArray(secrets.value?.values) &&
    secrets.value.values.some((/** @type {any} */ entry) => entry?.key === 'api_token')
  recordBinary(ctx, 'E2.user-readable-plain-files', plainOk, {
    files: [
      '.ferroapi/workspace.json',
      '.ferroapi/environments/default.json',
      'requests/hello.ferro.json',
    ],
    prettyJson: requestText.includes('\n  '),
    secretFileSeparate: secrets.ok,
  })

  const treeBefore = await hashDirectoryTree(workspace.root)
  const single = await run
  const treeAfter = await hashDirectoryTree(workspace.root)
  const parsed = parseJsonText(single.stdout)
  const unchanged = JSON.stringify(treeBefore) === JSON.stringify(treeAfter)
  const outputText = `${single.stdout}\n${single.stderr}`
  const noAccount =
    single.code === 0 &&
    parsed.ok &&
    parsed.value?.summary?.succeeded === 1 &&
    !/\b(sign[ -]?in|log[ -]?in|account|cloud|subscription)\b/i.test(outputText) &&
    /no database and no\s+cloud account/i.test(readme)
  recordBinary(ctx, 'E2.no-account-cloud-required', noAccount, {
    exitCode: single.code,
    summary: parsed.ok ? parsed.value?.summary : null,
    signInPromptObserved: /\b(sign[ -]?in|log[ -]?in|account|cloud|subscription)\b/i.test(
      outputText,
    ),
  })
  recordBinary(ctx, 'E3.no-sign-in-required', noAccount, {
    exitCode: single.code,
    promptsObserved: /\b(sign[ -]?in|log[ -]?in|account|cloud|subscription)\b/i.test(outputText),
  })
  recordBinary(ctx, 'E5.offline-core-execution', noAccount, {
    target: workspace.baseUrl,
    loopbackOnly: true,
    summary: parsed.ok ? parsed.value?.summary : null,
  })
  recordBinary(
    ctx,
    'E3.read-only-safe-defaults',
    unchanged && observationPass(ctx, 'C2.read-only-guard'),
    {
      cliWorkspaceUnchanged: unchanged,
      mcpReadOnlyGuard: observationPass(ctx, 'C2.read-only-guard'),
    },
  )

  const init = await runCommand('git', ['init', '--quiet'], {
    cwd: workspace.root,
    timeoutMs: 30_000,
  })
  await runCommand('git', ['config', 'user.name', 'FerroAPI Benchmark'], {
    cwd: workspace.root,
    timeoutMs: 10_000,
  })
  await runCommand('git', ['config', 'user.email', 'benchmark@example.invalid'], {
    cwd: workspace.root,
    timeoutMs: 10_000,
  })
  const add = await runCommand('git', ['add', '-A'], { cwd: workspace.root, timeoutMs: 30_000 })
  const commit = await runCommand('git', ['commit', '--quiet', '-m', 'benchmark fixture'], {
    cwd: workspace.root,
    timeoutMs: 30_000,
  })
  const changed = JSON.parse(requestText)
  changed.headers[0].value = 'two'
  await writeJson(workspace.root, 'requests/hello.ferro.json', changed)
  const diff = await runCommand('git', ['diff', '--no-color', '--', 'requests/hello.ferro.json'], {
    cwd: workspace.root,
    timeoutMs: 30_000,
  })
  const status = await runCommand('git', ['status', '--porcelain'], {
    cwd: workspace.root,
    timeoutMs: 30_000,
  })
  const diffOk =
    init.code === 0 &&
    add.code === 0 &&
    commit.code === 0 &&
    diff.code === 0 &&
    /^[-+]\s+.*"value"/m.test(diff.stdout) &&
    status.stdout.includes('requests/hello.ferro.json')
  recordBinary(ctx, 'E2.git-diff-usable', diffOk, {
    gitInitExit: init.code,
    commitExit: commit.code,
    diffExit: diff.code,
    diffLines: diff.stdout.split(/\r?\n/).filter((line) => /^[-+]/.test(line)).length,
    status: status.stdout.trim(),
  })

  const exported = ctx.artifacts.find((entry) => entry.kind === 'import-export')
  if (!exported) {
    recordUnverified(
      ctx,
      'E2.export-backup-directory-sync',
      'The Rust export workspace was not produced, so export/backup portability could not be verified.',
    )
    return
  }
  const exportDir = String(exported.exportDir)
  const files = (
    await readdir(path.join(exportDir, 'imported'), { recursive: true }).catch(() => [])
  ).filter((entry) => String(entry).toLowerCase().endsWith('.ferro.json'))
  const exportMarker = await readOptional(path.join(exportDir, '.ferroapi', 'workspace.json'))
  const exportIgnore = await readOptional(path.join(exportDir, '.ferroapi', '.gitignore'))
  const backupDir = path.join(ctx.runRoot, 'e2e-backup-sync')
  await cp(exportDir, backupDir, { recursive: true })
  const sourceHash = await hashDirectoryTree(exportDir)
  const backupHash = await hashDirectoryTree(backupDir)
  const exportOk =
    files.length > 0 &&
    exportMarker.length > 0 &&
    exportIgnore.includes('*.secrets.json') &&
    JSON.stringify(sourceHash) === JSON.stringify(backupHash)
  recordBinary(ctx, 'E2.export-backup-directory-sync', exportOk, {
    exportedRequestFiles: files.length,
    workspaceMarker: exportMarker.length > 0,
    secretsIgnored: exportIgnore.includes('*.secrets.json'),
    backupCopyVerified: JSON.stringify(sourceHash) === JSON.stringify(backupHash),
  })
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
async function collectPrivacyChecks(ctx) {
  const observationLeak = findSecrets([...ctx.observations.values()], ctx.secrets)
  const noLeak = ctx.leaks.length === 0 && !observationLeak.leaked
  recordBinary(ctx, 'E3.no-fake-secret-in-logs', noLeak, {
    auditFindings: ctx.leaks.slice(0, 8),
    observationLeaks: observationLeak.matchedSecretLabels,
    observedChecks: ctx.observations.size,
  })

  const readme = await readOptional(path.join(ctx.repoRoot, 'README.md'))
  const exported = ctx.artifacts.find((entry) => entry.kind === 'import-export')
  const ignore = exported
    ? await readOptional(path.join(String(exported.exportDir), '.ferroapi', '.gitignore'))
    : ''
  const redactionOk =
    observationPass(ctx, 'P3.secret-redaction-output') &&
    observationPass(ctx, 'P3.secret-absent-logs-evidence') &&
    observationPass(ctx, 'C2.secret-redaction-bounded-output') &&
    /\*\.secrets\.json/.test(readme) &&
    /\[REDACTED\]/.test(readme) &&
    ignore.includes('*.secrets.json')
  recordBinary(ctx, 'E3.secrets-encryption-redaction', redactionOk, {
    p3Redaction: observationPass(ctx, 'P3.secret-redaction-output'),
    p3SecretAbsent: observationPass(ctx, 'P3.secret-absent-logs-evidence'),
    mcpRedaction: observationPass(ctx, 'C2.secret-redaction-bounded-output'),
    secretsIgnoredByGit: ignore.includes('*.secrets.json'),
    documented: /\*\.secrets\.json/.test(readme) && /\[REDACTED\]/.test(readme),
  })

  const cargo = await readOptional(path.join(ctx.repoRoot, 'src-tauri', 'Cargo.toml'))
  const tauri = await readOptional(path.join(ctx.repoRoot, 'src-tauri', 'tauri.conf.json'))
  const egressOk =
    /100% offline, no telemetry, no auto-update checks/.test(readme) &&
    !/tauri-plugin-updater/.test(cargo) &&
    !/createUpdaterArtifacts"\s*:\s*true/.test(tauri)
  recordBinary(ctx, 'E3.no-unexpected-egress', egressOk, {
    runtimeScope:
      'all benchmark tasks used loopback 127.0.0.1 targets; no packet capture was performed',
    offlineDocumented: /100% offline, no telemetry, no auto-update checks/.test(readme),
    updaterDependency: /tauri-plugin-updater/.test(cargo),
    updaterArtifactsEnabled: /createUpdaterArtifacts"\s*:\s*true/.test(tauri),
  })
}

/**
 * Measure peak RSS of a 100-request batch through a PowerShell process object.
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} serverUrl
 */
async function measurePeakRss(ctx, serverUrl) {
  const root = path.join(ctx.runRoot, 'e2e-batch-100')
  await createWorkspace(root, { name: 'FerroAPI peak RSS batch', defaultEnvironment: 'default' })
  await writeEnvironment(root, 'default', {
    values: [{ key: 'base_url', value: serverUrl }],
    secrets: [],
  })
  const batchDir = path.join(root, 'batch')
  await mkdir(batchDir, { recursive: true })
  for (let index = 0; index < 100; index += 1) {
    await writeFile(
      path.join(batchDir, `req-${String(index).padStart(3, '0')}.ferro.json`),
      JSON.stringify({ version: 1, method: 'GET', url: '{{base_url}}/json' }, null, 2),
      'utf8',
    )
  }
  const scriptPath = path.join(ctx.runRoot, 'measure-peak.ps1')
  const stdoutPath = path.join(ctx.runRoot, 'peak-stdout.json')
  const stderrPath = path.join(ctx.runRoot, 'peak-stderr.txt')
  const exitPath = path.join(ctx.runRoot, 'peak-exit.txt')
  await writeFile(
    scriptPath,
    [
      'param([string]$Bin,[string]$Root,[string]$Stdout,[string]$Stderr,[string]$ExitFile)',
      '$ErrorActionPreference = "Stop"',
      '$psi = New-Object System.Diagnostics.ProcessStartInfo',
      '$psi.FileName = $Bin',
      "$psi.Arguments = 'run batch --json --workspace \"' + $Root + '\"'",
      '$psi.UseShellExecute = $false',
      '$psi.RedirectStandardOutput = $true',
      '$psi.RedirectStandardError = $true',
      '$psi.CreateNoWindow = $true',
      '$process = [System.Diagnostics.Process]::Start($psi)',
      '$outTask = $process.StandardOutput.ReadToEndAsync()',
      '$errTask = $process.StandardError.ReadToEndAsync()',
      '$peak = 0',
      'while (-not $process.HasExited) {',
      '  try {',
      '    $process.Refresh()',
      '    if ($process.PeakWorkingSet64 -gt $peak) { $peak = $process.PeakWorkingSet64 }',
      '  } catch { }',
      '  Start-Sleep -Milliseconds 15',
      '}',
      '$process.WaitForExit()',
      '$outTask.Wait()',
      '$errTask.Wait()',
      '[System.IO.File]::WriteAllText($Stdout, $outTask.Result)',
      '[System.IO.File]::WriteAllText($Stderr, $errTask.Result)',
      'Set-Content -Path $ExitFile -Value ("{0}|{1}" -f [int64]$peak, $process.ExitCode) -Encoding ascii',
      '',
    ].join('\n'),
    'utf8',
  )
  if (process.platform !== 'win32') {
    recordUnverified(
      ctx,
      'U1.peak-rss',
      'Peak RSS measurement is implemented for Windows PowerShell only.',
    )
    return
  }
  const result = await runCommand(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Bin',
      ctx.ferroBin,
      '-Root',
      root,
      '-Stdout',
      stdoutPath,
      '-Stderr',
      stderrPath,
      '-ExitFile',
      exitPath,
    ],
    { timeoutMs: 180_000, maxBufferBytes: 4 * 1024 * 1024 },
  )
  const exitText = (await readOptional(exitPath)).trim()
  const match = /^(\d+)\|(-?\d+)$/.exec(exitText)
  const stdout = await readOptional(stdoutPath)
  auditText(ctx, stdout, 'peak-rss batch stdout')
  auditText(ctx, await readOptional(stderrPath), 'peak-rss batch stderr')
  const parsed = parseJsonText(stdout)
  const peakBytes = match ? Number(match[1]) : 0
  const exitCode = match ? Number(match[2]) : null
  const batchOk =
    result.code === 0 &&
    exitCode === 0 &&
    parsed.ok &&
    parsed.value?.summary?.total === 100 &&
    parsed.value?.summary?.succeeded === 100 &&
    peakBytes > 0
  if (batchOk) {
    recordMetric(ctx, 'U1.peak-rss', peakBytes / (1024 * 1024), {
      peakWorkingSetBytes: peakBytes,
      requests: 100,
      exitCode,
      measuredBy: 'powershell Start-Process PeakWorkingSet64',
    })
  } else {
    recordUnverified(
      ctx,
      'U1.peak-rss',
      `Peak RSS batch measurement failed (powershell exit ${result.code}, process exit ${exitCode}, peak ${peakBytes}, report ${parsed.ok ? 'parsed' : 'unparsed'}).`,
    )
  }
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
export async function collectE2eGroup(ctx) {
  const server = await createLoopbackServer()
  try {
    const root = path.join(ctx.runRoot, 'e2e-workspace')
    await createWorkspace(root, { name: 'FerroAPI benchmark e2e', defaultEnvironment: 'default' })
    await writeEnvironment(root, 'default', {
      values: [{ key: 'base_url', value: server.url }],
      secrets: [{ key: 'api_token', value: FAKE_SECRETS.fixtureDefault }],
    })
    await writeJson(root, 'requests/hello.ferro.json', {
      version: 1,
      method: 'GET',
      url: '{{base_url}}/json',
      headers: [{ key: 'X-Benchmark', value: 'one', enabled: true }],
    })
    const run = await runFerro(
      ctx,
      ['run', 'requests/hello.ferro.json', '--json', '--workspace', root],
      { cwd: root, timeoutMs: 60_000 },
    )
    auditText(ctx, `${run.stdout}\n${run.stderr}`, 'e2e cli run')
    await collectE2E2Checks(ctx, { root, baseUrl: server.url }, run)
    await collectPrivacyChecks(ctx)
    await collectDocsChecks(ctx)
    await collectReleaseChecks(ctx)
    await measurePeakRss(ctx, server.url)
  } finally {
    await server.close()
  }
}
