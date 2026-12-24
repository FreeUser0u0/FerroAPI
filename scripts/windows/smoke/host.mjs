// @ts-check
import { execFile, spawn } from 'node:child_process'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'

/** @typedef {import('./expectations.mjs').HostFolders} HostFolders */

const POWERSHELL_PATH = path.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
)
const POWERSHELL_REQUEST_ENV = 'FERROAPI_SMOKE_PS_REQUEST'

// Fixed PowerShell helper. All dynamic values are passed as JSON in an environment variable.
const POWERSHELL_HELPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$requestJson = $env:FERROAPI_SMOKE_PS_REQUEST
if ([string]::IsNullOrWhiteSpace($requestJson)) { throw 'Missing request environment variable.' }
$req = $requestJson | ConvertFrom-Json

function Get-RegistryRootPath([string]$hive, [string]$subKey) {
  if ($hive -eq 'HKLM') { $root = 'HKEY_LOCAL_MACHINE' }
  elseif ($hive -eq 'HKCU') { $root = 'HKEY_CURRENT_USER' }
  else { throw "Unsupported registry hive: $hive" }
  return "Registry::$root\$subKey"
}

function Read-RegistryKey([string]$hive, [string]$subKey) {
  $path = Get-RegistryRootPath $hive $subKey
  try {
    if (-not (Test-Path -LiteralPath $path)) {
      return @{ exists = $false; defaultValue = $null; values = @{} }
    }
    $key = Get-Item -LiteralPath $path -ErrorAction Stop
    $values = @{}
    $defaultValue = $null
    foreach ($name in @($key.GetValueNames())) {
      $raw = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $text = [string]$raw
      if ($name -eq '') {
        $defaultValue = $text
        $values['(default)'] = $text
      } else {
        $values[$name] = $text
      }
    }
    return @{ exists = $true; defaultValue = $defaultValue; values = $values }
  } catch {
    # An uninstaller may leave a key marked for deletion until its last handle closes.
    # Such a key has no readable values and should count as absent while cleanup is polled.
    $cursor = $_.Exception
    while ($null -ne $cursor) {
      $isPendingDeletion = ([string]$cursor.Message) -match 'marked for deletion'
      if ($cursor -is [System.IO.IOException] -and $cursor.HResult -eq -2147023878) {
        $isPendingDeletion = $true
      }
      if ($isPendingDeletion) {
        return @{ exists = $false; defaultValue = $null; values = @{} }
      }
      $cursor = $cursor.InnerException
    }
    throw
  }
}

$result = $null
switch ($req.op) {
  'elevation' {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $result = @{ elevated = [bool]$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) }
  }
  'folders' {
    $result = @{
      desktop = [string][Environment]::GetFolderPath('Desktop')
      commonDesktop = [string][Environment]::GetFolderPath('CommonDesktopDirectory')
      programs = [string][Environment]::GetFolderPath('Programs')
      commonPrograms = [string][Environment]::GetFolderPath('CommonPrograms')
      appData = [string][Environment]::GetFolderPath('ApplicationData')
      localAppData = [string][Environment]::GetFolderPath('LocalApplicationData')
      programFiles = [string][Environment]::GetFolderPath('ProgramFiles')
      programData = [string][Environment]::GetFolderPath('CommonApplicationData')
    }
  }
  'registry' {
    $result = Read-RegistryKey ([string]$req.hive) ([string]$req.key)
  }
  'arp-search' {
    $matches = @()
    foreach ($rootKey in @($req.roots)) {
      $rootPath = Get-RegistryRootPath ([string]$req.hive) ([string]$rootKey)
      if (-not (Test-Path -LiteralPath $rootPath)) { continue }
      foreach ($child in @(Get-ChildItem -LiteralPath $rootPath)) {
        $subKey = ([string]$rootKey).TrimEnd('\') + '\' + $child.PSChildName
        $info = Read-RegistryKey ([string]$req.hive) $subKey
        if ($info.exists -and $info.values.ContainsKey('DisplayName') -and $info.values['DisplayName'] -eq [string]$req.displayName) {
          $matches += @{ hive = [string]$req.hive; key = $subKey; values = $info.values }
        }
      }
    }
    $result = @{ matches = @($matches) }
  }
  'shortcut' {
    $shortcutPath = [string]$req.path
    if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) {
      $result = @{ exists = $false; targetPath = ''; workingDirectory = '' }
    } else {
      $shell = New-Object -ComObject WScript.Shell
      $shortcut = $shell.CreateShortcut($shortcutPath)
      $result = @{
        exists = $true
        targetPath = [string]$shortcut.TargetPath
        workingDirectory = [string]$shortcut.WorkingDirectory
      }
    }
  }
  'process' {
    $proc = Get-Process -Id ([int]$req.pid) -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $proc) {
      $result = @{ exists = $false; id = 0; processName = ''; mainWindowTitle = ''; mainWindowHandle = 0; responding = $false }
    } else {
      $proc.Refresh()
      $result = @{
        exists = $true
        id = [int]$proc.Id
        processName = [string]$proc.ProcessName
        mainWindowTitle = [string]$proc.MainWindowTitle
        mainWindowHandle = [long]$proc.MainWindowHandle
        responding = [bool]$proc.Responding
      }
    }
  }
  'close-process' {
    $proc = Get-Process -Id ([int]$req.pid) -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $proc) {
      $result = @{ closed = $true; forced = $false; wasRunning = $false }
    } else {
      $exited = $proc.HasExited
      if (-not $exited) {
        $null = $proc.CloseMainWindow()
        $exited = $proc.WaitForExit([int]$req.graceTimeoutMs)
      }
      $forced = $false
      if (-not $exited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $null = $proc.WaitForExit(5000)
        $forced = $true
      }
      $result = @{ closed = $true; forced = $forced; wasRunning = $true }
    }
  }
  'terminate-process' {
    $proc = Get-Process -Id ([int]$req.pid) -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $proc) {
      $result = @{ terminated = $false }
    } else {
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      $result = @{ terminated = $true }
    }
  }
  'processes' {
    $found = @()
    foreach ($name in @($req.names)) {
      foreach ($proc in @(Get-Process -Name ([string]$name) -ErrorAction SilentlyContinue)) {
        $procPath = $null
        try { $procPath = [string]$proc.Path } catch { $procPath = $null }
        $found += @{ id = [int]$proc.Id; processName = [string]$proc.ProcessName; path = $procPath }
      }
    }
    $result = @{ processes = @($found) }
  }
  default { throw "Unsupported PowerShell helper operation: $($req.op)" }
}

$result | ConvertTo-Json -Compress -Depth 8
`

/**
 * Result of running an external command without a shell.
 * @typedef {object} CommandResult
 * @property {boolean} ok True when the command exited with code 0.
 * @property {number | null} exitCode Numeric exit code, or null when unavailable.
 * @property {string} stdout Captured standard output.
 * @property {string} stderr Captured standard error.
 * @property {string | null} errorMessage Spawn or exit error message, if any.
 * @property {boolean} timedOut True when the process was killed by the timeout.
 */

/**
 * Options for runCommand.
 * @typedef {object} RunCommandOptions
 * @property {string} [cwd]
 * @property {number} [timeoutMs]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {boolean} [windowsHide]
 */

/**
 * File or directory metadata.
 * @typedef {object} PathInfo
 * @property {boolean} exists
 * @property {boolean} isFile
 * @property {boolean} isDirectory
 * @property {number} size
 */

/**
 * Registry key snapshot.
 * @typedef {object} RegistryKeySnapshot
 * @property {boolean} exists
 * @property {string | null} defaultValue
 * @property {Record<string, string>} values
 */

/**
 * Add/Remove Programs entry found by DisplayName.
 * @typedef {object} ArpEntry
 * @property {'HKCU' | 'HKLM'} hive
 * @property {string} key
 * @property {Record<string, string>} values
 */

/**
 * Shortcut metadata read through WScript.Shell.
 * @typedef {object} ShortcutInfo
 * @property {boolean} exists
 * @property {string} targetPath
 * @property {string} workingDirectory
 */

/**
 * Running process metadata.
 * @typedef {object} ProcessInfo
 * @property {boolean} exists
 * @property {number} id
 * @property {string} processName
 * @property {string} mainWindowTitle
 * @property {number} mainWindowHandle
 * @property {boolean} responding
 */

/**
 * Result of gracefully closing a process.
 * @typedef {object} ProcessCloseResult
 * @property {boolean} closed
 * @property {boolean} forced True when the process had to be force-killed.
 * @property {boolean} wasRunning
 */

/**
 * Running process entry.
 * @typedef {object} RunningProcess
 * @property {number} id
 * @property {string} processName
 * @property {string | null} path
 */

/**
 * Run an executable without a shell and capture its output.
 * @param {string} command
 * @param {string[]} args
 * @param {RunCommandOptions} [options]
 * @returns {Promise<CommandResult>}
 */
export function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ExecFileOptionsWithStringEncoding} */
    const execOptions = {
      cwd: options.cwd,
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? 0,
      windowsHide: options.windowsHide ?? true,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    }

    execFile(command, args, execOptions, (error, stdout, stderr) => {
      resolve({
        ok: error === null,
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : null,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        errorMessage: error === null ? null : error.message,
        timedOut: Boolean(error && error.killed),
      })
    })
  })
}

/**
 * Format a failed command result for error messages.
 * @param {string} label
 * @param {CommandResult} result
 * @returns {string}
 */
export function formatCommandFailure(label, result) {
  const rawDetail =
    result.stderr.trim() || result.stdout.trim() || result.errorMessage || 'no output'
  const detail = rawDetail.length > 800 ? `${rawDetail.slice(0, 800)}...` : rawDetail
  const reason = result.timedOut
    ? 'timed out'
    : result.exitCode === null
      ? 'spawn error'
      : `exit code ${result.exitCode}`
  return `${label} failed (${reason}): ${detail}`
}

/**
 * Start a process without a shell.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, windowsHide?: boolean }} [options]
 * @returns {import('node:child_process').ChildProcess}
 */
export function startProcess(command, args, options = {}) {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: 'ignore',
    windowsHide: options.windowsHide ?? false,
    shell: false,
  })
}

/**
 * Inspect whether a path exists and what kind of entry it is.
 * @param {string} targetPath
 * @returns {Promise<PathInfo>}
 */
export async function inspectPath(targetPath) {
  try {
    const info = await stat(targetPath)
    return {
      exists: true,
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      size: info.size,
    }
  } catch (error) {
    if (isMissingPath(error)) {
      return { exists: false, isFile: false, isDirectory: false, size: 0 }
    }
    throw new Error(`Cannot inspect path ${targetPath}: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Check whether a path exists.
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
export async function pathExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch (error) {
    if (isMissingPath(error)) {
      return false
    }
    throw new Error(`Cannot access path ${targetPath}: ${errorMessage(error)}`, { cause: error })
  }
}

/**
 * Detect whether the current process is elevated.
 * @returns {Promise<boolean>}
 */
export async function isElevated() {
  const data = await invokePowerShell({ op: 'elevation' })
  if (typeof data.elevated !== 'boolean') {
    throw new Error('PowerShell helper returned an unexpected elevation response.')
  }
  return data.elevated
}

/**
 * Read shell folders from Windows.
 * @returns {Promise<HostFolders>}
 */
export async function getHostFolders() {
  const data = await invokePowerShell({ op: 'folders' })
  /** @type {string[]} */
  const required = [
    'desktop',
    'commonDesktop',
    'programs',
    'commonPrograms',
    'appData',
    'localAppData',
    'programFiles',
    'programData',
  ]
  /** @type {Record<string, string>} */
  const folders = {}
  for (const field of required) {
    const value = data[field]
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`PowerShell helper did not return a valid "${field}" folder.`)
    }
    folders[field] = value
  }
  return /** @type {HostFolders} */ (folders)
}

/**
 * Read a registry key and its values. The default value uses the key '(default)' in values.
 * @param {'HKCU' | 'HKLM'} hive
 * @param {string} key
 * @returns {Promise<RegistryKeySnapshot>}
 */
export async function readRegistryKey(hive, key) {
  const data = await invokePowerShell({ op: 'registry', hive, key })
  return {
    exists: data.exists === true,
    defaultValue: typeof data.defaultValue === 'string' ? data.defaultValue : null,
    values: toStringRecord(data.values),
  }
}

/**
 * Find Add/Remove Programs entries whose DisplayName matches exactly.
 * @param {'HKCU' | 'HKLM'} hive
 * @param {string[]} roots Uninstall root keys to search.
 * @param {string} displayName
 * @returns {Promise<ArpEntry[]>}
 */
export async function findArpEntries(hive, roots, displayName) {
  const data = await invokePowerShell({
    op: 'arp-search',
    hive,
    roots,
    displayName,
  })
  /** @type {unknown[]} */
  let rawMatches = []
  if (Array.isArray(data.matches)) {
    rawMatches = data.matches
  } else if (data.matches !== undefined && data.matches !== null) {
    rawMatches = [data.matches]
  }

  /** @type {ArpEntry[]} */
  const entries = []
  for (const item of rawMatches) {
    const record = asRecord(item)
    if (!record || typeof record.key !== 'string') {
      continue
    }
    entries.push({
      hive,
      key: record.key,
      values: toStringRecord(record.values),
    })
  }
  return entries
}

/**
 * Read a Windows shortcut through WScript.Shell.
 * @param {string} shortcutPath
 * @returns {Promise<ShortcutInfo>}
 */
export async function readShortcut(shortcutPath) {
  const data = await invokePowerShell({ op: 'shortcut', path: shortcutPath })
  if (data.exists !== true) {
    return { exists: false, targetPath: '', workingDirectory: '' }
  }
  return {
    exists: true,
    targetPath: typeof data.targetPath === 'string' ? data.targetPath : '',
    workingDirectory: typeof data.workingDirectory === 'string' ? data.workingDirectory : '',
  }
}

/**
 * Read information about a process by PID.
 * @param {number} pid
 * @returns {Promise<ProcessInfo>}
 */
export async function getProcessInfo(pid) {
  const data = await invokePowerShell({ op: 'process', pid })
  return {
    exists: data.exists === true,
    id: typeof data.id === 'number' ? data.id : 0,
    processName: typeof data.processName === 'string' ? data.processName : '',
    mainWindowTitle: typeof data.mainWindowTitle === 'string' ? data.mainWindowTitle : '',
    mainWindowHandle: typeof data.mainWindowHandle === 'number' ? data.mainWindowHandle : 0,
    responding: data.responding === true,
  }
}

/**
 * Close a process gracefully via CloseMainWindow, force-killing only that PID if needed.
 * @param {number} pid
 * @param {number} graceTimeoutMs
 * @returns {Promise<ProcessCloseResult>}
 */
export async function closeProcessGracefully(pid, graceTimeoutMs) {
  const data = await invokePowerShell({ op: 'close-process', pid, graceTimeoutMs })
  return {
    closed: data.closed === true,
    forced: data.forced === true,
    wasRunning: data.wasRunning === true,
  }
}

/**
 * Force-terminate a single process by PID.
 * @param {number} pid
 * @returns {Promise<boolean>}
 */
export async function terminateProcess(pid) {
  const data = await invokePowerShell({ op: 'terminate-process', pid })
  return data.terminated === true
}

/**
 * List running processes by image name (without .exe).
 * @param {string[]} names
 * @returns {Promise<RunningProcess[]>}
 */
export async function getRunningProcesses(names) {
  const data = await invokePowerShell({ op: 'processes', names })
  /** @type {unknown[]} */
  let rawProcesses = []
  if (Array.isArray(data.processes)) {
    rawProcesses = data.processes
  } else if (data.processes !== undefined && data.processes !== null) {
    rawProcesses = [data.processes]
  }

  /** @type {RunningProcess[]} */
  const processes = []
  for (const item of rawProcesses) {
    const record = asRecord(item)
    if (!record || typeof record.id !== 'number' || typeof record.processName !== 'string') {
      continue
    }
    processes.push({
      id: record.id,
      processName: record.processName,
      path: typeof record.path === 'string' && record.path.length > 0 ? record.path : null,
    })
  }
  return processes
}

/**
 * Invoke the fixed PowerShell helper with a JSON request in the environment.
 * @param {Record<string, unknown>} request
 * @returns {Promise<Record<string, unknown>>}
 */
async function invokePowerShell(request) {
  const op = typeof request.op === 'string' ? request.op : 'unknown'
  const result = await runCommand(
    POWERSHELL_PATH,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      POWERSHELL_HELPER_SCRIPT,
    ],
    {
      env: { ...process.env, [POWERSHELL_REQUEST_ENV]: JSON.stringify(request) },
      timeoutMs: 60_000,
      windowsHide: true,
    },
  )
  if (!result.ok) {
    throw new Error(formatCommandFailure(`PowerShell helper "${op}"`, result))
  }
  const text = result.stdout.replace(/^\uFEFF/, '').trim()
  if (text.length === 0) {
    throw new Error(`PowerShell helper "${op}" returned no output.`)
  }
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`PowerShell helper "${op}" returned invalid JSON: ${text.slice(0, 300)}`, {
      cause: error,
    })
  }
  const record = asRecord(parsed)
  if (!record) {
    throw new Error(`PowerShell helper "${op}" returned JSON that is not an object.`)
  }
  return record
}

/**
 * Convert an unknown value to a string-valued record, ignoring non-string entries.
 * @param {unknown} value
 * @returns {Record<string, string>}
 */
function toStringRecord(value) {
  const record = asRecord(value)
  /** @type {Record<string, string>} */
  const output = {}
  if (!record) {
    return output
  }
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') {
      output[key] = item
    } else if (item !== null && item !== undefined) {
      output[key] = String(item)
    }
  }
  return output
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
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingPath(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
