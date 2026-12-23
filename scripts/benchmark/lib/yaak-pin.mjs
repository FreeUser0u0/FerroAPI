// @ts-check
// Pinned Yaak release metadata, path guards, digest verification and isolated CLI setup.
// This module never executes downloaded repository code or the desktop installer.

import { createHash, randomBytes } from 'node:crypto'
import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCommand as defaultRunCommand } from '../../realworld/lib/exec.mjs'

/** @typedef {import('../../realworld/lib/exec.mjs').CommandResult} CommandResult */
/** @typedef {(command: string, args: string[], options?: {
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 *   maxBufferBytes?: number,
 * }) => Promise<CommandResult>} CommandRunner */

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..', '..')

export const YAAK_PIN = Object.freeze({
  version: '2026.9.1',
  tag: 'v2026.9.1',
  repo: 'mountain-loop/yaak',
  commit: '479a2af6c3b6b7465479421220ca8e3dc95741ea',
  releaseUrl: 'https://github.com/mountain-loop/yaak/releases/tag/v2026.9.1',
  assets: Object.freeze({
    installer: Object.freeze({
      role: 'installer',
      name: 'Yaak_2026.9.1_x64-setup.exe',
      url: 'https://github.com/mountain-loop/yaak/releases/download/v2026.9.1/Yaak_2026.9.1_x64-setup.exe',
      sizeBytes: 46732096,
      sha256: '823084c8833add90c5ffd35bf38f49d2b9867f054920b2f22e00662b88a05750',
    }),
    signature: Object.freeze({
      role: 'signature',
      name: 'Yaak_2026.9.1_x64-setup.exe.sig',
      url: 'https://github.com/mountain-loop/yaak/releases/download/v2026.9.1/Yaak_2026.9.1_x64-setup.exe.sig',
      sizeBytes: 416,
      sha256: '4ae3f4a8c06bd21f9a7c2938a0fdc900737cb29128b6b6f4797cf23f7efd4d07',
    }),
    latestJson: Object.freeze({
      role: 'latestJson',
      name: 'latest.json',
      url: 'https://github.com/mountain-loop/yaak/releases/download/v2026.9.1/latest.json',
      sizeBytes: 9375,
      sha256: 'e522960d2619ad95007113e59b14ab88f1648ac7e3d8cca0cea7f33ad43b85ad',
    }),
  }),
  cli: Object.freeze({
    packageName: '@yaakapp/cli',
    version: '2026.9.1',
    specifier: '@yaakapp/cli@2026.9.1',
    license: 'MIT',
    tarballUrl: 'https://registry.npmjs.org/@yaakapp/cli/-/cli-2026.9.1.tgz',
    shasum: '9bbbfc0a390dadfd1c202e6c25b55a667b2829c5',
    integrity:
      'sha512-OwPSUNcmgSEFQkJVlfAl3Vhb3AH62olOwabz4ushNn6ZWqDFR0CIvmITyS0Wsy7UPiijxx9eH+5N/5XUF/4Yvw==',
    unpackedSize: 8334,
    gitHead: '479a2af6c3b6b7465479421220ca8e3dc95741ea',
    bin: Object.freeze({ yaak: 'bin/cli.js', yaakcli: 'bin/cli.js' }),
    optionalDependencies: Object.freeze({
      '@yaakapp/cli-win32-x64': Object.freeze({
        version: '2026.9.1',
        tarballUrl:
          'https://registry.npmjs.org/@yaakapp/cli-win32-x64/-/cli-win32-x64-2026.9.1.tgz',
        shasum: 'f53746c99386e130cfd84b0b1fe8f1267ee0be7f',
        integrity:
          'sha512-Rnemb+cEAiX2vBjgC8vk2D6pSMLLN8bkIOxymaQSt5LDapGsNwfEnwngrnD5uPPaIQ59jZ0X7idfhkRufgbiCA==',
        unpackedSize: 54183662,
      }),
    }),
  }),
})

/** Approved artifact root name under the user's Desktop folder. */
export const YAAK_BENCH_ROOT_NAME = 'FerroAPI-Yaak-Bench'
/** Default external artifact root (no hardcoded user name). */
export const DEFAULT_YAAK_ROOT = path.join(os.homedir(), 'Desktop', YAAK_BENCH_ROOT_NAME)

/**
 * @returns {string}
 */
export function defaultYaakRoot() {
  return path.join(os.homedir(), 'Desktop', YAAK_BENCH_ROOT_NAME)
}

/** @type {ReadonlySet<string>} */
const PINNED_URLS = new Set([
  YAAK_PIN.assets.installer.url,
  YAAK_PIN.assets.signature.url,
  YAAK_PIN.assets.latestJson.url,
  YAAK_PIN.cli.tarballUrl,
  ...Object.values(YAAK_PIN.cli.optionalDependencies).map((entry) => entry.tarballUrl),
])

/**
 * GitHub release downloads redirect to signed asset hosts. Only these exact
 * hosts are accepted after an allowlisted release URL redirect.
 * @type {ReadonlySet<string>}
 */
const REDIRECT_HOST_ALLOWLIST = new Set([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

/**
 * Resolve the canonical absolute path.
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function requirePath(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty path string`)
  }
  return path.resolve(value)
}

/**
 * True when child equals parent or is inside parent.
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  )
}

/**
 * Guard the external Yaak artifact root. It must be outside the repository,
 * must not be the filesystem root and must not be the repository's parent folder.
 * @param {string} root
 * @param {{ repoRoot?: string }} [options]
 * @returns {string} resolved absolute root
 */
export function assertSafeYaakRoot(root, options = {}) {
  const resolved = requirePath(root, 'Yaak benchmark root')
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT)
  const parsed = path.parse(resolved)
  if (resolved === parsed.root) {
    throw new Error(`Yaak benchmark root must not be a filesystem root: ${resolved}`)
  }
  if (isPathInside(repoRoot, resolved)) {
    throw new Error(`Yaak benchmark root must be outside the repository: ${resolved}`)
  }
  if (resolved === path.dirname(repoRoot)) {
    throw new Error(`Yaak benchmark root must not be the repository parent folder: ${resolved}`)
  }
  return resolved
}

/**
 * Guard an explicit output file (for example evidence `--out`). It may live
 * anywhere outside the repository, except filesystem roots.
 * @param {string} outputPath
 * @param {{ repoRoot?: string }} [options]
 * @returns {string}
 */
export function assertOutputOutsideRepo(outputPath, options = {}) {
  const resolved = requirePath(outputPath, 'Output path')
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT)
  if (resolved === path.parse(resolved).root) {
    throw new Error(`Output path must not be a filesystem root: ${resolved}`)
  }
  if (isPathInside(repoRoot, resolved)) {
    throw new Error(`Output path must be outside the repository: ${resolved}`)
  }
  return resolved
}

/**
 * Resolve a path segment under a guarded root and reject traversal.
 * @param {string} root
 * @param {...string} segments
 * @returns {string}
 */
export function resolveUnderRoot(root, ...segments) {
  const resolvedRoot = assertSafeYaakRoot(root)
  if (segments.length === 0) {
    return resolvedRoot
  }
  for (const segment of segments) {
    if (typeof segment !== 'string' || path.isAbsolute(segment)) {
      throw new Error(`Expected a relative path segment under ${resolvedRoot}`)
    }
  }
  const target = path.resolve(resolvedRoot, ...segments)
  if (!isPathInside(resolvedRoot, target) || target === resolvedRoot) {
    throw new Error(`Path escapes the guarded Yaak root: ${segments.join('/')}`)
  }
  return target
}

/**
 * @param {Buffer | Uint8Array | string} data
 * @returns {string}
 */
export function sha256Buffer(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function sha256File(filePath) {
  const bytes = await readFile(filePath)
  return sha256Buffer(bytes)
}

/**
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
export async function pathExists(filePath) {
  try {
    await access(filePath)
    return true
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
      return false
    }
    throw error
  }
}

/**
 * Verify one file against a pinned digest and optional exact size.
 * @param {string} filePath
 * @param {{ sha256: string, sizeBytes?: number }} expected
 * @param {string} [label]
 * @returns {Promise<{ sizeBytes: number, sha256: string }>}
 */
export async function verifyPinnedFile(filePath, expected, label = path.basename(filePath)) {
  if (typeof expected?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expected.sha256)) {
    throw new TypeError(`Expected SHA-256 for ${label} must be 64 lowercase hex characters`)
  }
  const info = await stat(filePath)
  if (!info.isFile()) {
    throw new Error(`Expected a regular file for ${label}: ${filePath}`)
  }
  if (expected.sizeBytes !== undefined && info.size !== expected.sizeBytes) {
    throw new Error(
      `Size mismatch for ${label}: got ${info.size} bytes, expected ${expected.sizeBytes}`,
    )
  }
  const digest = await sha256File(filePath)
  if (digest !== expected.sha256) {
    throw new Error(`SHA-256 mismatch for ${label}: got ${digest}, expected ${expected.sha256}`)
  }
  return { sizeBytes: info.size, sha256: digest }
}

/**
 * Write bytes atomically using a sibling temporary file and rename.
 * @param {string} filePath
 * @param {string | Buffer | Uint8Array} data
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(filePath, data) {
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  await mkdir(dir, { recursive: true })
  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    await writeFile(tempPath, data)
    await rename(tempPath, resolved)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * @param {string} filePath
 * @param {unknown} value
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(filePath, value) {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Hard allowlist check for pinned downloads and redirects.
 * @param {string} url
 * @param {{ allowRedirectHost?: boolean }} [options]
 * @returns {string} canonical URL
 */
export function assertAllowedDownloadUrl(url, options = {}) {
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('Download URL must be a non-empty string')
  }
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`Download URL is not valid: ${url}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Download URL must use https: ${url}`)
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('Download URL must not contain credentials')
  }
  if (PINNED_URLS.has(url) || PINNED_URLS.has(parsed.href)) {
    return parsed.href
  }
  if (
    options.allowRedirectHost === true &&
    REDIRECT_HOST_ALLOWLIST.has(parsed.hostname) &&
    parsed.pathname.length > 1
  ) {
    return parsed.href
  }
  throw new Error(`Download URL is not in the pinned Yaak allowlist: ${url}`)
}

/**
 * @param {string} url
 * @param {{ allowRedirectHost?: boolean }} [options]
 * @returns {boolean}
 */
export function isAllowedDownloadUrl(url, options = {}) {
  try {
    assertAllowedDownloadUrl(url, options)
    return true
  } catch {
    return false
  }
}

/**
 * Download one pinned asset with a manual, allowlisted redirect chain. The
 * destination is written atomically only after size and SHA-256 verification.
 * @param {{
 *   url: string,
 *   destinationPath: string,
 *   expectedSha256: string,
 *   expectedSizeBytes?: number,
 *   label?: string,
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<{ path: string, sizeBytes: number, sha256: string }>}
 */
export async function fetchPinnedAsset(options) {
  const fetchFn = options.fetchFn ?? globalThis.fetch
  if (typeof fetchFn !== 'function') {
    throw new Error('No fetch implementation is available')
  }
  const label = options.label ?? path.basename(options.destinationPath)
  let currentUrl = assertAllowedDownloadUrl(options.url)
  const timeoutMs = options.timeoutMs ?? 120_000

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetchFn(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': 'ferroapi-step3-benchmark-yaak-fetch' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      if (!location) {
        throw new Error(`HTTP ${response.status} for ${label} did not include a Location header`)
      }
      if (redirects === 5) {
        throw new Error(`Too many redirects while downloading ${label}`)
      }
      const nextUrl = new URL(location, currentUrl).href
      currentUrl = assertAllowedDownloadUrl(nextUrl, { allowRedirectHost: true })
      continue
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} downloading ${label}`)
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (options.expectedSizeBytes !== undefined && bytes.length !== options.expectedSizeBytes) {
      throw new Error(
        `Downloaded size mismatch for ${label}: got ${bytes.length}, expected ${options.expectedSizeBytes}`,
      )
    }
    const digest = sha256Buffer(bytes)
    if (digest !== options.expectedSha256) {
      throw new Error(
        `Downloaded SHA-256 mismatch for ${label}: got ${digest}, expected ${options.expectedSha256}`,
      )
    }
    await writeFileAtomic(options.destinationPath, bytes)
    return { path: options.destinationPath, sizeBytes: bytes.length, sha256: digest }
  }
  throw new Error(`Too many redirects while downloading ${label}`)
}

/**
 * Fetch and verify all pinned Yaak release assets under `<root>/assets`.
 * @param {{
 *   root: string,
 *   log?: (message: string) => void,
 *   fetchFn?: typeof fetch,
 *   force?: boolean,
 * }} options
 * @returns {Promise<{
 *   root: string,
 *   assetsDir: string,
 *   installerPath: string,
 *   signaturePath: string,
 *   latestJsonPath: string,
 *   assets: Array<{ role: string, name: string, path: string, sizeBytes: number, sha256: string, status: 'cached' | 'downloaded' }>,
 *   manifestPath: string,
 * }>}
 */
export async function fetchYaakAssets(options) {
  const root = assertSafeYaakRoot(options.root)
  const log = options.log ?? (() => {})
  const assetsDir = resolveUnderRoot(root, 'assets')
  await mkdir(assetsDir, { recursive: true })

  /** @type {Array<[string, { name: string, url: string, sizeBytes: number, sha256: string }]>} */
  const entries = [
    ['installer', YAAK_PIN.assets.installer],
    ['signature', YAAK_PIN.assets.signature],
    ['latestJson', YAAK_PIN.assets.latestJson],
  ]
  /** @type {Array<{ role: string, name: string, path: string, sizeBytes: number, sha256: string, status: 'cached' | 'downloaded' }>} */
  const assets = []
  for (const [role, asset] of entries) {
    const destination = path.join(assetsDir, asset.name)
    /** @type {'cached' | 'downloaded'} */
    let status = 'cached'
    /** @type {{ sizeBytes: number, sha256: string } | null} */
    let verified = null
    if (!options.force && (await pathExists(destination))) {
      try {
        verified = await verifyPinnedFile(destination, asset, asset.name)
        log(`verified cached ${asset.name} (${verified.sizeBytes} bytes)`)
      } catch (error) {
        log(
          `cached ${asset.name} failed verification, downloading again: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
    if (verified === null) {
      const downloaded = await fetchPinnedAsset({
        url: asset.url,
        destinationPath: destination,
        expectedSha256: asset.sha256,
        expectedSizeBytes: asset.sizeBytes,
        label: asset.name,
        fetchFn: options.fetchFn,
      })
      verified = { sizeBytes: downloaded.sizeBytes, sha256: downloaded.sha256 }
      status = 'downloaded'
      log(`downloaded and verified ${asset.name} (${verified.sizeBytes} bytes)`)
    }
    assets.push({
      role,
      name: asset.name,
      path: destination,
      sizeBytes: verified.sizeBytes,
      sha256: verified.sha256,
      status,
    })
  }

  const manifestPath = path.join(assetsDir, 'yaak-assets-manifest.json')
  await writeJsonAtomic(manifestPath, {
    schemaVersion: 1,
    tool: 'yaak',
    version: YAAK_PIN.version,
    tag: YAAK_PIN.tag,
    repo: YAAK_PIN.repo,
    commit: YAAK_PIN.commit,
    assets: assets.map((asset) => ({
      role: asset.role,
      name: asset.name,
      sizeBytes: asset.sizeBytes,
      sha256: asset.sha256,
    })),
    installerExecuted: false,
  })

  return {
    root,
    assetsDir,
    installerPath: path.join(assetsDir, YAAK_PIN.assets.installer.name),
    signaturePath: path.join(assetsDir, YAAK_PIN.assets.signature.name),
    latestJsonPath: path.join(assetsDir, YAAK_PIN.assets.latestJson.name),
    assets,
    manifestPath,
  }
}

/**
 * Environment for every spawned Yaak CLI process. Update checks are disabled
 * explicitly (and CI is set as a second documented opt-out).
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {NodeJS.ProcessEnv} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildYaakCliEnv(baseEnv = process.env, overrides = {}) {
  return {
    ...baseEnv,
    ...overrides,
    YAAK_CLI_NO_UPDATE_CHECK: '1',
    CI: '1',
    NO_COLOR: '1',
  }
}

/**
 * Build the safe child-process invocation for the locally installed CLI.
 * @param {string} cliPath
 * @param {string[]} args
 * @param {{ nodePath?: string, env?: NodeJS.ProcessEnv, envOverrides?: NodeJS.ProcessEnv }} [options]
 * @returns {{ command: string, args: string[], env: NodeJS.ProcessEnv }}
 */
export function buildYaakCliInvocation(cliPath, args, options = {}) {
  return {
    command: options.nodePath ?? process.execPath,
    args: [cliPath, ...args],
    env: buildYaakCliEnv(options.env ?? process.env, options.envOverrides),
  }
}

/**
 * Build the local `pnpm add` invocation. On Windows pnpm is a `.cmd` shim, so
 * it is launched through `cmd.exe /d /s /c` with only the static pinned
 * package specifier (never untrusted input, never `shell: true`).
 * @param {{ platform?: NodeJS.Platform, comspec?: string, specifier?: string }} [options]
 * @returns {{ command: string, args: string[] }}
 */
export function buildPnpmAddInvocation(options = {}) {
  const platform = options.platform ?? process.platform
  const specifier = options.specifier ?? YAAK_PIN.cli.specifier
  if (specifier !== YAAK_PIN.cli.specifier) {
    throw new Error(`Refusing to install an unpinned Yaak CLI package: ${specifier}`)
  }
  if (platform === 'win32') {
    return {
      command: options.comspec ?? process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `pnpm add ${specifier}`],
    }
  }
  return { command: 'pnpm', args: ['add', specifier] }
}

/**
 * Create the local CLI project package.json when it is missing.
 * @param {string} packageJsonPath
 * @returns {Promise<void>}
 */
async function ensureCliPackageJson(packageJsonPath) {
  if (await pathExists(packageJsonPath)) {
    return
  }
  await writeJsonAtomic(packageJsonPath, {
    name: 'ferroapi-yaak-bench-cli',
    version: '0.0.0',
    private: true,
    description: 'Isolated local Yaak CLI installation for the FerroAPI Step 3 benchmark',
    dependencies: {},
  })
}

/**
 * Extract the first 4-part Yaak version from CLI output.
 * @param {string} output
 * @returns {string | null}
 */
function extractCliVersion(output) {
  const match = /\b(\d{4}\.\d+\.\d+)\b/.exec(output)
  return match?.[1] ?? null
}

/**
 * Install the pinned Yaak CLI locally under `<root>/cli` (never globally),
 * verify its version and record its path/hash/metadata.
 * @param {{
 *   root: string,
 *   log?: (message: string) => void,
 *   runCommand?: CommandRunner,
 *   force?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   nodePath?: string,
 *   timeoutMs?: number,
 *   includeRegistryState?: boolean,
 * }} options
 * @returns {Promise<{
 *   root: string,
 *   cliDir: string,
 *   packageJsonPath: string,
 *   manifestPath: string,
 *   cliPath: string,
 *   cliSha256: string,
 *   packageVersion: string,
 *   version: string,
 *   versionOutput: string,
 *   pnpmAdded: boolean,
 *   preExisting: Awaited<ReturnType<typeof detectExistingYaakState>>,
 *   metadata: {
 *     packageName: string,
 *     packageVersion: string,
 *     specifier: string,
 *     license: string,
 *     tarballUrl: string,
 *     integrity: string,
 *     gitHead: string,
 *     bin: Record<string, string>,
 *     platformPackage: string | null,
 *   },
 * }>}
 */
export async function setupYaakCli(options) {
  const root = assertSafeYaakRoot(options.root)
  const log = options.log ?? (() => {})
  const runner = options.runCommand ?? defaultRunCommand
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 240_000
  const cliDir = resolveUnderRoot(root, 'cli')
  const packageJsonPath = path.join(cliDir, 'package.json')
  await mkdir(cliDir, { recursive: true })
  await ensureCliPackageJson(packageJsonPath)

  const preExisting = await detectExistingYaakState({
    env,
    includeRegistry: options.includeRegistryState === true,
    runCommand: runner,
  })
  if (!preExisting.clean) {
    log(
      `pre-existing Yaak state detected (profiles=${preExisting.profiles.length}, installs=${preExisting.installs.length}); ` +
        'local CLI setup is isolated and will not touch it',
    )
  }

  const installedPackageJsonPath = path.join(
    cliDir,
    'node_modules',
    '@yaakapp',
    'cli',
    'package.json',
  )
  const expectedCliPath = path.join(cliDir, 'node_modules', '@yaakapp', 'cli', 'bin', 'cli.js')
  let alreadyInstalled = false
  if (
    !options.force &&
    (await pathExists(installedPackageJsonPath)) &&
    (await pathExists(expectedCliPath))
  ) {
    try {
      const parsed = JSON.parse(await readFile(installedPackageJsonPath, 'utf8'))
      alreadyInstalled = parsed?.version === YAAK_PIN.cli.version
    } catch {
      alreadyInstalled = false
    }
  }

  let pnpmAdded = false
  if (!alreadyInstalled) {
    const invocation = buildPnpmAddInvocation()
    log(`installing ${YAAK_PIN.cli.specifier} locally in ${cliDir}`)
    const result = await runner(invocation.command, invocation.args, {
      cwd: cliDir,
      env: buildYaakCliEnv(env),
      timeoutMs,
      maxBufferBytes: 16 * 1024 * 1024,
    })
    if (result.error || result.code !== 0) {
      const detail =
        result.error?.message ?? result.stderr.trim() ?? `exit code ${String(result.code)}`
      throw new Error(
        `Failed to install ${YAAK_PIN.cli.specifier} locally: ${detail.slice(0, 2000)}`,
      )
    }
    pnpmAdded = true
  } else {
    log(`reusing verified local ${YAAK_PIN.cli.specifier} installation`)
  }

  const packageJsonText = await readFile(installedPackageJsonPath, 'utf8')
  const installedPackage = JSON.parse(packageJsonText.replace(/^\uFEFF/, ''))
  if (installedPackage?.version !== YAAK_PIN.cli.version) {
    throw new Error(
      `Installed @yaakapp/cli version mismatch: got ${String(installedPackage?.version)}, expected ${YAAK_PIN.cli.version}`,
    )
  }
  if (!(await pathExists(expectedCliPath))) {
    throw new Error(`Installed CLI entry point is missing: ${expectedCliPath}`)
  }
  const cliPath = expectedCliPath
  const cliSha256 = await sha256File(cliPath)

  const invocation = buildYaakCliInvocation(cliPath, ['--version'], {
    nodePath: options.nodePath,
    env,
  })
  const versionResult = await runner(invocation.command, invocation.args, {
    cwd: cliDir,
    env: invocation.env,
    timeoutMs: 30_000,
    maxBufferBytes: 1024 * 1024,
  })
  if (versionResult.error || versionResult.code !== 0) {
    throw new Error(
      `Yaak CLI --version failed: ${
        versionResult.error?.message ??
        versionResult.stderr.trim() ??
        `exit code ${String(versionResult.code)}`
      }`.slice(0, 2000),
    )
  }
  const versionOutput = versionResult.stdout.trim()
  const reportedVersion = extractCliVersion(versionOutput)
  if (reportedVersion !== YAAK_PIN.cli.version) {
    throw new Error(
      `Yaak CLI reported version ${String(reportedVersion)} (${JSON.stringify(versionOutput.slice(0, 200))}), expected ${YAAK_PIN.cli.version}`,
    )
  }

  const platformKey = `${process.platform}-${process.arch}`
  const platformPackageName = platformKey === 'win32-x64' ? '@yaakapp/cli-win32-x64' : null
  const manifestPath = path.join(cliDir, 'yaak-cli-manifest.json')
  const metadata = {
    packageName: YAAK_PIN.cli.packageName,
    packageVersion: YAAK_PIN.cli.version,
    specifier: YAAK_PIN.cli.specifier,
    license: YAAK_PIN.cli.license,
    tarballUrl: YAAK_PIN.cli.tarballUrl,
    integrity: YAAK_PIN.cli.integrity,
    gitHead: YAAK_PIN.cli.gitHead,
    bin: { ...YAAK_PIN.cli.bin },
    platformPackage: platformPackageName,
  }
  await writeJsonAtomic(manifestPath, {
    schemaVersion: 1,
    tool: 'yaak-cli',
    cliPath,
    cliSha256,
    reportedVersion: versionOutput,
    metadata,
    preExisting: {
      clean: preExisting.clean,
      profiles: preExisting.profiles.length,
      installs: preExisting.installs.length,
      registryEntries: preExisting.registryEntries.length,
    },
  })

  log(`verified local Yaak CLI ${reportedVersion} (${cliSha256.slice(0, 12)}...)`)
  return {
    root,
    cliDir,
    packageJsonPath,
    manifestPath,
    cliPath,
    cliSha256,
    packageVersion: installedPackage.version,
    version: reportedVersion,
    versionOutput,
    pnpmAdded,
    preExisting,
    metadata,
  }
}

/**
 * Known Yaak profile/install locations derived from environment variables.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ profiles: string[], installs: string[] }}
 */
export function getKnownYaakLocations(env = process.env) {
  /** @type {string[]} */
  const profiles = []
  /** @type {string[]} */
  const installs = []
  /**
   * @param {string[]} list
   * @param {string | undefined} base
   * @param {...string} parts
   */
  const add = (list, base, ...parts) => {
    if (typeof base === 'string' && base.trim().length > 0) {
      const candidate = path.join(base, ...parts)
      if (!list.some((entry) => entry.toLowerCase() === candidate.toLowerCase())) {
        list.push(candidate)
      }
    }
  }
  add(profiles, env.APPDATA, 'app.yaak.desktop')
  add(profiles, env.APPDATA, 'yaak')
  add(profiles, env.APPDATA, 'Yaak')
  add(profiles, env.LOCALAPPDATA, 'app.yaak.desktop')
  add(profiles, env.LOCALAPPDATA, 'yaak')
  add(profiles, env.LOCALAPPDATA, 'Yaak')
  add(profiles, env.HOME, '.config', 'app.yaak.desktop')
  add(profiles, env.HOME, 'Library', 'Application Support', 'app.yaak.desktop')
  add(installs, env.LOCALAPPDATA, 'Programs', 'Yaak')
  add(installs, env.LOCALAPPDATA, 'Programs', 'yaak')
  add(installs, env.LOCALAPPDATA, 'Yaak')
  add(installs, env.ProgramFiles, 'Yaak')
  add(installs, env['ProgramFiles(x86)'], 'Yaak')
  add(installs, env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Yaak')
  return { profiles, installs }
}

/** @type {readonly string[]} */
export const YAAK_UNINSTALL_REGISTRY_KEYS = Object.freeze([
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Yaak',
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\app.yaak.desktop',
])

/**
 * Scan known Yaak profile/install locations (and optionally Windows uninstall
 * registry keys) without modifying anything.
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   existsFn?: (filePath: string) => Promise<boolean>,
 *   includeRegistry?: boolean,
 *   runCommand?: CommandRunner,
 *   platform?: NodeJS.Platform,
 *   now?: () => number,
 * }} [options]
 * @returns {Promise<{
 *   clean: boolean,
 *   profiles: string[],
 *   installs: string[],
 *   registryEntries: string[],
 *   candidatesScanned: number,
 *   checkedAt: string,
 * }>}
 */
export async function detectExistingYaakState(options = {}) {
  const env = options.env ?? process.env
  const existsFn = options.existsFn ?? pathExists
  const platform = options.platform ?? process.platform
  const locations = getKnownYaakLocations(env)
  /** @type {string[]} */
  const profiles = []
  /** @type {string[]} */
  const installs = []
  for (const candidate of locations.profiles) {
    if (await existsFn(candidate)) {
      profiles.push(candidate)
    }
  }
  for (const candidate of locations.installs) {
    if (await existsFn(candidate)) {
      installs.push(candidate)
    }
  }
  /** @type {string[]} */
  const registryEntries = []
  if (options.includeRegistry === true && platform === 'win32') {
    const runner = options.runCommand ?? defaultRunCommand
    for (const key of YAAK_UNINSTALL_REGISTRY_KEYS) {
      try {
        const result = await runner('reg.exe', ['query', key], {
          timeoutMs: 10_000,
          maxBufferBytes: 256 * 1024,
        })
        if (!result.error && result.code === 0 && result.stdout.includes('Yaak')) {
          registryEntries.push(key)
        }
      } catch {
        // Missing registry entries are expected.
      }
    }
  }
  const candidatesScanned = locations.profiles.length + locations.installs.length
  return {
    clean: profiles.length === 0 && installs.length === 0 && registryEntries.length === 0,
    profiles,
    installs,
    registryEntries,
    candidatesScanned,
    checkedAt: new Date((options.now ?? Date.now)()).toISOString(),
  }
}

/**
 * Refuse installer/profile work when any pre-existing Yaak profile, install or
 * uninstall registry entry is present.
 * @param {{ clean: boolean, profiles: string[], installs: string[], registryEntries: string[] }} state
 */
export function assertNoExistingYaakProfile(state) {
  if (state.clean) {
    return
  }
  const lines = [
    ...state.profiles.map((entry) => `profile: ${entry}`),
    ...state.installs.map((entry) => `install: ${entry}`),
    ...state.registryEntries.map((entry) => `registry: ${entry}`),
  ]
  throw new Error(
    `Refusing to run Yaak installer/profile operations because existing Yaak state was found:\n${lines
      .map((line) => `- ${line}`)
      .join('\n')}`,
  )
}

/**
 * True when the environment/options object contains any pre-existing state.
 * @param {Awaited<ReturnType<typeof detectExistingYaakState>>} state
 * @returns {boolean}
 */
export function hasExistingYaakState(state) {
  return state.profiles.length > 0 || state.installs.length > 0 || state.registryEntries.length > 0
}

export { defaultRunCommand as runCommand, PINNED_URLS as ALLOWED_PINNED_URLS }
