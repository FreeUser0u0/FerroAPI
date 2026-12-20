// @ts-check
// Temp run roots, workspace markers, environments and SHA-256 sentinels.

import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { safeJoin, sha256File, writeJsonFile } from './fs-util.mjs'

/** Prefix every harness-owned temp folder must use. */
export const TEMP_RUN_PREFIX = 'ferroapi-realworld-'

/**
 * Create a unique run root under the OS temp folder.
 * @param {string} label Short lowercase label, for example `imports` or `http`.
 * @returns {Promise<string>}
 */
export async function createTempRunRoot(label) {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const tempRoot = path.resolve(os.tmpdir())
  const runRoot = path.join(
    tempRoot,
    `${TEMP_RUN_PREFIX}${safeLabel}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
  )
  await mkdir(runRoot, { recursive: false })
  return runRoot
}

/**
 * Assert a folder is a direct child of the OS temp folder and uses our prefix.
 * @param {string} runRoot
 * @returns {string}
 */
export function assertOwnedRunRoot(runRoot) {
  const resolved = path.resolve(runRoot)
  const tempRoot = path.resolve(os.tmpdir())
  if (path.dirname(resolved) !== tempRoot) {
    throw new Error(`Refusing to touch a folder outside the OS temp folder: ${resolved}`)
  }
  if (!new RegExp(`^${TEMP_RUN_PREFIX}[a-z0-9-]+$`).test(path.basename(resolved))) {
    throw new Error(`Refusing to touch a folder without the ${TEMP_RUN_PREFIX} prefix: ${resolved}`)
  }
  return resolved
}

/**
 * Remove only a harness-owned temp run root. Never touches the Desktop corpus.
 * @param {string} runRoot
 * @returns {Promise<string>}
 */
export async function removeOwnedRunRoot(runRoot) {
  const resolved = assertOwnedRunRoot(runRoot)
  await rm(resolved, { recursive: true, force: true })
  return resolved
}

/**
 * Create `.ferroapi/workspace.json` and optionally select a default environment.
 * @param {string} root
 * @param {{ name: string, defaultEnvironment?: string | null }} options
 * @returns {Promise<string>}
 */
export async function createWorkspace(root, options) {
  const marker = {
    version: 1,
    name: options.name,
    ...(options.defaultEnvironment ? { defaultEnvironment: options.defaultEnvironment } : {}),
  }
  await writeJsonFile(safeJoin(root, '.ferroapi/workspace.json'), marker)
  return root
}

/**
 * Write a public environment file and optional secrets file.
 * @param {string} root
 * @param {string} name
 * @param {{
 *   values?: Array<{ key: string, value: string, enabled?: boolean }>,
 *   secrets?: Array<{ key: string, value: string, enabled?: boolean }>,
 * }} [options]
 * @returns {Promise<{ publicPath: string, secretsPath: string | null }>}
 */
export async function writeEnvironment(root, name, options = {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)) {
    throw new Error(`Invalid harness environment name: ${name}`)
  }
  const values = (options.values ?? []).map(normalizeEnvironmentValue)
  const secrets = (options.secrets ?? []).map(normalizeEnvironmentValue)
  const publicPath = safeJoin(root, `.ferroapi/environments/${name}.json`)
  await writeJsonFile(publicPath, { version: 1, values })
  let secretsPath = null
  if (secrets.length > 0) {
    secretsPath = safeJoin(root, `.ferroapi/environments/${name}.secrets.json`)
    await writeJsonFile(secretsPath, { version: 1, values: secrets })
  }
  return { publicPath, secretsPath }
}

/**
 * @param {{ key: string, value: string, enabled?: boolean }} value
 * @returns {{ key: string, value: string, enabled: boolean }}
 */
function normalizeEnvironmentValue(value) {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value.key)) {
    throw new Error(`Invalid harness variable name: ${value.key}`)
  }
  return { key: value.key, value: value.value, enabled: value.enabled ?? true }
}

/**
 * @typedef {Object} Sentinel
 * @property {string} path Workspace-relative path.
 * @property {string} sha256Before
 */

/**
 * Write sentinel files and remember their SHA-256 digests.
 * @param {string} root
 * @param {Array<{ path: string, content: string }>} specs
 * @returns {Promise<Sentinel[]>}
 */
export async function writeSentinelFiles(root, specs) {
  /** @type {Sentinel[]} */
  const sentinels = []
  for (const spec of specs) {
    const absolute = safeJoin(root, spec.path)
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(absolute, spec.content, 'utf8')
    sentinels.push({ path: spec.path, sha256Before: await sha256File(absolute) })
  }
  return sentinels
}

/**
 * Verify sentinel files still have the same bytes after request execution.
 * @param {string} root
 * @param {Sentinel[]} sentinels
 * @returns {Promise<{ ok: boolean, files: Array<Sentinel & { sha256After: string | null, unchanged: boolean }> }>}
 */
export async function verifySentinelFiles(root, sentinels) {
  const files = []
  let ok = true
  for (const sentinel of sentinels) {
    const absolute = safeJoin(root, sentinel.path)
    let sha256After = null
    try {
      sha256After = await sha256File(absolute)
    } catch {
      sha256After = null
    }
    const unchanged = sha256After === sentinel.sha256Before
    if (!unchanged) {
      ok = false
    }
    files.push({ ...sentinel, sha256After, unchanged })
  }
  return { ok, files }
}
