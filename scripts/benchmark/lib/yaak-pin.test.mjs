// @vitest-environment node
// @ts-check

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_YAAK_ROOT,
  REPO_ROOT,
  YAAK_PIN,
  assertAllowedDownloadUrl,
  assertNoExistingYaakProfile,
  assertOutputOutsideRepo,
  assertSafeYaakRoot,
  buildPnpmAddInvocation,
  buildYaakCliEnv,
  buildYaakCliInvocation,
  defaultYaakRoot,
  detectExistingYaakState,
  fetchPinnedAsset,
  fetchYaakAssets,
  getKnownYaakLocations,
  isPathInside,
  resolveUnderRoot,
  setupYaakCli,
  sha256Buffer,
  sha256File,
  verifyPinnedFile,
} from './yaak-pin.mjs'

/** @typedef {import('../../realworld/lib/exec.mjs').CommandResult} CommandResult */

/** @type {string[]} */
const tempDirs = []

/**
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

/**
 * @param {Partial<CommandResult>} overrides
 * @returns {CommandResult}
 */
function commandResult(overrides = {}) {
  return {
    command: overrides.command ?? 'mock',
    args: overrides.args ?? [],
    code: overrides.code ?? 0,
    signal: overrides.signal ?? null,
    stdout: overrides.stdout ?? '',
    stderr: overrides.stderr ?? '',
    durationMs: overrides.durationMs ?? 1,
    timedOut: overrides.timedOut ?? false,
    overflow: overrides.overflow ?? false,
    error: overrides.error ?? null,
  }
}

describe('yaak pin metadata', () => {
  it('freezes the approved pinned release and CLI metadata', () => {
    expect(YAAK_PIN.version).toBe('2026.9.1')
    expect(YAAK_PIN.tag).toBe('v2026.9.1')
    expect(YAAK_PIN.repo).toBe('mountain-loop/yaak')
    expect(YAAK_PIN.commit).toBe('479a2af6c3b6b7465479421220ca8e3dc95741ea')
    expect(YAAK_PIN.assets.installer.sha256).toBe(
      '823084c8833add90c5ffd35bf38f49d2b9867f054920b2f22e00662b88a05750',
    )
    expect(YAAK_PIN.assets.installer.sizeBytes).toBe(46732096)
    expect(YAAK_PIN.assets.signature.sha256).toBe(
      '4ae3f4a8c06bd21f9a7c2938a0fdc900737cb29128b6b6f4797cf23f7efd4d07',
    )
    expect(YAAK_PIN.assets.latestJson.sizeBytes).toBe(9375)
    expect(YAAK_PIN.cli.specifier).toBe('@yaakapp/cli@2026.9.1')
    expect(YAAK_PIN.cli.integrity).toBe(
      'sha512-OwPSUNcmgSEFQkJVlfAl3Vhb3AH62olOwabz4ushNn6ZWqDFR0CIvmITyS0Wsy7UPiijxx9eH+5N/5XUF/4Yvw==',
    )
    expect(Object.isFrozen(YAAK_PIN)).toBe(true)
    expect(Object.isFrozen(YAAK_PIN.assets.installer)).toBe(true)
    expect(defaultYaakRoot()).toBe(path.join(os.homedir(), 'Desktop', 'FerroAPI-Yaak-Bench'))
    expect(DEFAULT_YAAK_ROOT).toBe(defaultYaakRoot())
  })
})

describe('path guards', () => {
  it('accepts a root outside the repository and rejects unsafe roots', async () => {
    const temp = await makeTempDir('ferro-yaak-root-')
    expect(assertSafeYaakRoot(temp)).toBe(path.resolve(temp))
    expect(() => assertSafeYaakRoot(REPO_ROOT)).toThrow(/outside the repository/i)
    expect(() => assertSafeYaakRoot(path.join(REPO_ROOT, 'nested'))).toThrow(
      /outside the repository/i,
    )
    expect(() => assertSafeYaakRoot(path.dirname(REPO_ROOT))).toThrow(/parent folder/i)
    expect(() => assertSafeYaakRoot(path.parse(REPO_ROOT).root)).toThrow(/filesystem root/i)
  })

  it('accepts arbitrary output paths outside the repository', () => {
    const output = path.join(os.tmpdir(), 'ferro-yaak-output', 'evidence.json')
    expect(assertOutputOutsideRepo(output)).toBe(path.resolve(output))
    expect(() => assertOutputOutsideRepo(path.join(REPO_ROOT, 'evidence.json'))).toThrow(
      /outside the repository/i,
    )
    expect(() => assertOutputOutsideRepo(path.parse(REPO_ROOT).root)).toThrow(/filesystem root/i)
  })

  it('resolves only relative segments under the guarded root', () => {
    const temp = path.join(os.tmpdir(), 'ferro-yaak-resolve')
    expect(resolveUnderRoot(temp, 'runs', 'r1', 'data')).toBe(
      path.resolve(temp, 'runs', 'r1', 'data'),
    )
    expect(() => resolveUnderRoot(temp, '..', 'outside')).toThrow(/escapes/i)
    expect(() => resolveUnderRoot(temp, path.parse(temp).root)).toThrow(/relative path segment/i)
    expect(isPathInside(temp, path.join(temp, 'child'))).toBe(true)
    expect(isPathInside(temp, path.join(temp, '..', 'child'))).toBe(false)
  })
})

describe('hashing and verification', () => {
  it('verifies size and sha256 and rejects mismatches', async () => {
    const dir = await makeTempDir('ferro-yaak-hash-')
    const filePath = path.join(dir, 'asset.bin')
    const bytes = Buffer.from('pinned-bytes')
    await writeFile(filePath, bytes)
    const digest = sha256Buffer(bytes)
    expect(await sha256File(filePath)).toBe(digest)
    await expect(
      verifyPinnedFile(filePath, { sha256: digest, sizeBytes: bytes.length }),
    ).resolves.toEqual({ sizeBytes: bytes.length, sha256: digest })
    await expect(
      verifyPinnedFile(filePath, { sha256: digest, sizeBytes: bytes.length + 1 }),
    ).rejects.toThrow(/size mismatch/i)
    await expect(verifyPinnedFile(filePath, { sha256: '0'.repeat(64) })).rejects.toThrow(
      /sha-256 mismatch/i,
    )
    await expect(verifyPinnedFile(filePath, { sha256: 'not-a-digest' })).rejects.toThrow(
      /64 lowercase hex/i,
    )
  })
})

describe('pinned URL allowlist and downloads', () => {
  it('allows only exact pinned URLs and trusted GitHub asset redirect hosts', () => {
    expect(assertAllowedDownloadUrl(YAAK_PIN.assets.installer.url)).toBe(
      YAAK_PIN.assets.installer.url,
    )
    expect(assertAllowedDownloadUrl(YAAK_PIN.cli.tarballUrl)).toBe(YAAK_PIN.cli.tarballUrl)
    expect(
      assertAllowedDownloadUrl('https://release-assets.githubusercontent.com/asset/abc', {
        allowRedirectHost: true,
      }),
    ).toBe('https://release-assets.githubusercontent.com/asset/abc')
    expect(() =>
      assertAllowedDownloadUrl(
        'https://github.com/mountain-loop/yaak/releases/latest/download/Yaak.exe',
      ),
    ).toThrow(/not in the pinned Yaak allowlist/i)
    expect(() => assertAllowedDownloadUrl('https://registry.npmjs.org/@yaakapp/cli')).toThrow(
      /not in the pinned Yaak allowlist/i,
    )
    expect(() =>
      assertAllowedDownloadUrl('https://release-assets.githubusercontent.com/asset/abc'),
    ).toThrow(/not in the pinned Yaak allowlist/i)
    expect(() =>
      assertAllowedDownloadUrl('https://evil.example/asset', { allowRedirectHost: true }),
    ).toThrow(/not in the pinned Yaak allowlist/i)
    expect(() => assertAllowedDownloadUrl('http://github.com/file')).toThrow(/https/i)
  })

  it('downloads through an allowlisted redirect, verifies and writes atomically', async () => {
    const dir = await makeTempDir('ferro-yaak-fetch-')
    const destination = path.join(dir, 'asset.bin')
    const bytes = Buffer.from('downloaded payload')
    const digest = sha256Buffer(bytes)
    /** @type {string[]} */
    const requested = []
    const fetchFn = /** @type {typeof fetch} */ (
      async (input) => {
        const url = String(input)
        requested.push(url)
        if (requested.length === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://release-assets.githubusercontent.com/release/asset-1' },
          })
        }
        return new Response(bytes, { status: 200 })
      }
    )
    const result = await fetchPinnedAsset({
      url: YAAK_PIN.assets.installer.url,
      destinationPath: destination,
      expectedSha256: digest,
      expectedSizeBytes: bytes.length,
      fetchFn,
    })
    expect(result).toEqual({ path: destination, sizeBytes: bytes.length, sha256: digest })
    expect(requested).toEqual([
      YAAK_PIN.assets.installer.url,
      'https://release-assets.githubusercontent.com/release/asset-1',
    ])
    expect(await readFile(destination)).toEqual(bytes)
  })

  it('rejects unlisted redirect targets and digest mismatches without writing the file', async () => {
    const dir = await makeTempDir('ferro-yaak-fetch-bad-')
    const destination = path.join(dir, 'asset.bin')
    const redirectFetch = /** @type {typeof fetch} */ (
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/evil.bin' },
        })
    )
    await expect(
      fetchPinnedAsset({
        url: YAAK_PIN.assets.latestJson.url,
        destinationPath: destination,
        expectedSha256: sha256Buffer(Buffer.from('x')),
        fetchFn: redirectFetch,
      }),
    ).rejects.toThrow(/not in the pinned Yaak allowlist/i)

    const bytes = Buffer.from('wrong bytes')
    const mismatchFetch = /** @type {typeof fetch} */ (
      async () => new Response(bytes, { status: 200 })
    )
    await expect(
      fetchPinnedAsset({
        url: YAAK_PIN.assets.latestJson.url,
        destinationPath: destination,
        expectedSha256: 'f'.repeat(64),
        fetchFn: mismatchFetch,
      }),
    ).rejects.toThrow(/sha-256 mismatch/i)
    await expect(readFile(destination)).rejects.toThrow()
  })

  it('refuses to fetch assets into an unsafe root and does not write failed downloads', async () => {
    await expect(
      fetchYaakAssets({
        root: REPO_ROOT,
        fetchFn: /** @type {typeof fetch} */ (async () => new Response()),
      }),
    ).rejects.toThrow(/outside the repository/i)

    const root = await makeTempDir('ferro-yaak-assets-fail-')
    const errorFetch = /** @type {typeof fetch} */ (
      async () => new Response('nope', { status: 500 })
    )
    await expect(fetchYaakAssets({ root, fetchFn: errorFetch })).rejects.toThrow(/HTTP 500/i)
    await expect(
      readFile(path.join(root, 'assets', YAAK_PIN.assets.installer.name)),
    ).rejects.toThrow()
  })
})

describe('CLI environment and local setup', () => {
  it('builds safe CLI env and invocations', () => {
    const env = buildYaakCliEnv({ PATH: 'x' }, { EXTRA: '1' })
    expect(env.YAAK_CLI_NO_UPDATE_CHECK).toBe('1')
    expect(env.CI).toBe('1')
    expect(env.EXTRA).toBe('1')
    const invocation = buildYaakCliInvocation('C:\\root\\cli.js', ['--version'], {
      nodePath: 'node.exe',
      env: { PATH: 'x' },
    })
    expect(invocation.command).toBe('node.exe')
    expect(invocation.args).toEqual(['C:\\root\\cli.js', '--version'])
    expect(invocation.env.YAAK_CLI_NO_UPDATE_CHECK).toBe('1')

    const winInvocation = buildPnpmAddInvocation({ platform: 'win32', comspec: 'cmd.exe' })
    expect(winInvocation.command).toBe('cmd.exe')
    expect(winInvocation.args).toEqual(['/d', '/s', '/c', 'pnpm add @yaakapp/cli@2026.9.1'])
    expect(buildPnpmAddInvocation({ platform: 'linux' })).toEqual({
      command: 'pnpm',
      args: ['add', '@yaakapp/cli@2026.9.1'],
    })
    expect(() => buildPnpmAddInvocation({ specifier: '@yaakapp/cli@latest' })).toThrow(/unpinned/i)
  })

  it('installs the pinned CLI locally, verifies the version and reuses it', async () => {
    const root = await makeTempDir('ferro-yaak-cli-')
    /** @type {Array<{ command: string, args: string[], env: NodeJS.ProcessEnv | undefined }>} */
    const calls = []
    /** @type {import('./yaak-pin.mjs').CommandRunner} */
    const runner = async (command, args, options) => {
      calls.push({ command, args, env: options?.env })
      if (args.some((arg) => arg.includes('@yaakapp/cli@2026.9.1'))) {
        const packageDir = path.join(root, 'cli', 'node_modules', '@yaakapp', 'cli')
        await mkdir(path.join(packageDir, 'bin'), { recursive: true })
        await writeFile(
          path.join(packageDir, 'package.json'),
          JSON.stringify({ name: '@yaakapp/cli', version: '2026.9.1' }),
        )
        await writeFile(path.join(packageDir, 'bin', 'cli.js'), "console.log('2026.9.1')\n")
        return commandResult({ command, args, stdout: 'added 1 package' })
      }
      if (args.includes('--version')) {
        return commandResult({ command, args, stdout: '2026.9.1\n' })
      }
      return commandResult({ command, args, code: 1, stderr: 'unexpected command' })
    }

    const first = await setupYaakCli({
      root,
      runCommand: runner,
      env: {
        APPDATA: path.join(root, 'fake-appdata'),
        LOCALAPPDATA: path.join(root, 'fake-localappdata'),
      },
    })
    expect(first.version).toBe('2026.9.1')
    expect(first.pnpmAdded).toBe(true)
    expect(first.cliPath).toBe(
      path.join(root, 'cli', 'node_modules', '@yaakapp', 'cli', 'bin', 'cli.js'),
    )
    expect(first.preExisting.clean).toBe(true)
    expect(calls).toHaveLength(2)
    const installCall = calls[0]
    expect(installCall.args.join(' ')).toContain('pnpm add @yaakapp/cli@2026.9.1')
    expect(installCall.env?.YAAK_CLI_NO_UPDATE_CHECK).toBe('1')
    expect(calls[1].args).toEqual([first.cliPath, '--version'])
    const manifest = JSON.parse(await readFile(first.manifestPath, 'utf8'))
    expect(manifest.metadata.integrity).toBe(YAAK_PIN.cli.integrity)
    expect(manifest.cliSha256).toMatch(/^[0-9a-f]{64}$/)

    const second = await setupYaakCli({
      root,
      runCommand: runner,
      env: {
        APPDATA: path.join(root, 'fake-appdata'),
        LOCALAPPDATA: path.join(root, 'fake-localappdata'),
      },
    })
    expect(second.pnpmAdded).toBe(false)
    expect(calls).toHaveLength(3)
    expect(calls[2].args).toEqual([first.cliPath, '--version'])
  })

  it('fails clearly when the CLI reports an unexpected version', async () => {
    const root = await makeTempDir('ferro-yaak-cli-bad-')
    /** @type {import('./yaak-pin.mjs').CommandRunner} */
    const runner = async (command, args) => {
      if (args.some((arg) => arg.includes('@yaakapp/cli@2026.9.1'))) {
        const packageDir = path.join(root, 'cli', 'node_modules', '@yaakapp', 'cli')
        await mkdir(path.join(packageDir, 'bin'), { recursive: true })
        await writeFile(
          path.join(packageDir, 'package.json'),
          JSON.stringify({ name: '@yaakapp/cli', version: '2026.9.1' }),
        )
        await writeFile(path.join(packageDir, 'bin', 'cli.js'), '// fake\n')
      }
      return commandResult({ command, args, stdout: '1999.1.1\n' })
    }
    await expect(
      setupYaakCli({
        root,
        runCommand: runner,
        env: { APPDATA: path.join(root, 'a'), LOCALAPPDATA: path.join(root, 'b') },
      }),
    ).rejects.toThrow(/reported version 1999\.1\.1/i)
  })
})

describe('existing Yaak state detection', () => {
  it('lists known locations from environment variables', () => {
    const locations = getKnownYaakLocations({
      APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    })
    expect(locations.profiles).toContain(
      path.join('C:\\Users\\x\\AppData\\Roaming', 'app.yaak.desktop'),
    )
    expect(locations.profiles).toContain(path.join('C:\\Users\\x\\AppData\\Local', 'yaak'))
    expect(locations.installs).toContain(
      path.join('C:\\Users\\x\\AppData\\Local', 'Programs', 'Yaak'),
    )
    expect(locations.installs).toContain(path.join('C:\\Program Files', 'Yaak'))
  })

  it('detects existing profiles and refuses installer/profile operations', async () => {
    const root = await makeTempDir('ferro-yaak-state-')
    const appData = path.join(root, 'Roaming')
    const localAppData = path.join(root, 'Local')
    await mkdir(path.join(appData, 'app.yaak.desktop'), { recursive: true })
    await mkdir(path.join(localAppData, 'Programs', 'Yaak'), { recursive: true })
    const state = await detectExistingYaakState({
      env: { APPDATA: appData, LOCALAPPDATA: localAppData },
      platform: 'linux',
      now: () => Date.UTC(2026, 8, 1),
    })
    expect(state.clean).toBe(false)
    expect(state.profiles).toContain(path.join(appData, 'app.yaak.desktop'))
    expect(state.installs).toContain(path.join(localAppData, 'Programs', 'Yaak'))
    expect(state.checkedAt).toBe('2026-09-01T00:00:00.000Z')
    expect(() => assertNoExistingYaakProfile(state)).toThrow(/existing Yaak state/i)
    expect(() => assertNoExistingYaakProfile(state)).toThrow(/app\.yaak\.desktop/)
  })

  it('reports a clean state and scans the uninstall registry when requested', async () => {
    const root = await makeTempDir('ferro-yaak-clean-')
    const clean = await detectExistingYaakState({
      env: { APPDATA: path.join(root, 'R'), LOCALAPPDATA: path.join(root, 'L') },
      platform: 'win32',
      existsFn: async () => false,
      includeRegistry: true,
      runCommand: async (command, args) => commandResult({ command, args, code: 1 }),
    })
    expect(clean.clean).toBe(true)
    expect(() => assertNoExistingYaakProfile(clean)).not.toThrow()

    const withRegistry = await detectExistingYaakState({
      env: { APPDATA: path.join(root, 'R'), LOCALAPPDATA: path.join(root, 'L') },
      platform: 'win32',
      existsFn: async () => false,
      includeRegistry: true,
      runCommand: async (command, args) =>
        commandResult({
          command,
          args,
          code: 0,
          stdout:
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Yaak\r\n    DisplayName    REG_SZ    Yaak\r\n',
        }),
    })
    expect(withRegistry.clean).toBe(false)
    expect(withRegistry.registryEntries.length).toBeGreaterThan(0)
  })
})
