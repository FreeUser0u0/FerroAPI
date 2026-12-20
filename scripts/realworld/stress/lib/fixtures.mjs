// @ts-check
// Loopback fixtures, fake secrets, workspace builders, imported corpus copying
// and full-tree hashing used by the stress runners.

import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import {
  pathExists,
  readJsonFile,
  safeJoin,
  sha256File,
  sha256Text,
  writeJsonFile,
} from '../../lib/fs-util.mjs'
import { createWorkspace, writeEnvironment } from '../../lib/workspace.mjs'

/** Workspace display name used by the CLI fixture. */
export const FIXTURE_WORKSPACE_NAME = 'FerroAPI Stress Fixture'
/** Workspace display name used by the MCP fixture. */
export const MCP_WORKSPACE_NAME = 'FerroAPI Stress MCP'
/** Headless CLI response body limit mirrored from `DEFAULT_MAX_RESPONSE_BYTES`. */
export const HEADLESS_MAX_RESPONSE_BYTES = 10 * 1024 * 1024
/** Body size sent by the stress server to exceed the CLI response cap. */
export const OVERSIZE_BODY_BYTES = HEADLESS_MAX_RESPONSE_BYTES + 17
/** Expected number of request files in the imported Agent 1 workspace. */
export const IMPORTED_EXPECTED_REQUESTS = 109
/** Known F1 empty-URL request files in the imported workspace. */
export const IMPORTED_EMPTY_URL_FILES = [
  'imported/200 ok.ferro.json',
  'imported/This is a folder/400 bad request.ferro.json',
]

/** Fake secret values used only by this harness. */
export const FAKE_SECRETS = {
  fixtureDefault: 'stress-fixture-default-secret-2f8a1c',
  fixtureExplicit: 'stress-fixture-explicit-secret-6b4d9e',
  fixtureOverride: 'stress-fixture-override-secret-7c2f5a',
  mcpDefault: 'stress-mcp-default-secret-53a9e7',
  mcpExplicit: 'stress-mcp-explicit-secret-b84c21',
  mcpToolOverride: 'stress-mcp-tool-secret-68d0af',
  importedFresh: 'stress-imported-fresh-secret-0e7b3c',
  literalUser: 'stress-literal-user-0d4f',
  literalPassword: 'stress-literal-password-47e2',
  literalParam: 'stress-literal-param-91a0',
  literalHeader: 'stress-literal-header-d3f6',
  literalApiKey: 'stress-literal-apikey-5b8c',
  literalBody: 'stress-literal-body-ac12',
}

/** Public non-secret values used by CLI override checks. */
export const FIXTURE_VALUES = {
  defaultOverride: 'env-value',
  explicitOverride: 'explicit-env-value',
  firstOverride: 'first-value',
  lastOverride: 'second-value',
  mcpDefaultOverride: 'mcp-env-value',
  mcpExplicitOverride: 'mcp-explicit-value',
  mcpToolValue: 'mcp-tool-value',
}

/**
 * @typedef {{ label: string, value: string }} SecretEntry
 * @typedef {{ key: string, value: string, enabled: boolean }} EnvironmentEntry
 * @typedef {Object} InspectedEnvironment
 * @property {string} root
 * @property {string | null} markerName
 * @property {string | null} defaultEnvironment
 * @property {EnvironmentEntry[]} environment
 * @property {EnvironmentEntry[]} secrets
 * @property {string[]} requestFiles
 * @property {number} requestCount
 * @property {string[]} emptyUrlFiles
 * @property {number} nonEmptyUrlCount
 * @property {string[]} placeholderKeys
 * @property {string} [selectedFrom]
 * @property {number} [candidateCount]
 * @property {string[]} [skippedCandidates]
 */

/**
 * Fake secrets known before reading the imported workspace.
 * @returns {SecretEntry[]}
 */
export function baseSecretEntries() {
  return [
    { label: 'fixture-default-secret', value: FAKE_SECRETS.fixtureDefault },
    { label: 'fixture-explicit-secret', value: FAKE_SECRETS.fixtureExplicit },
    { label: 'fixture-override-secret', value: FAKE_SECRETS.fixtureOverride },
    { label: 'mcp-default-secret', value: FAKE_SECRETS.mcpDefault },
    { label: 'mcp-explicit-secret', value: FAKE_SECRETS.mcpExplicit },
    { label: 'mcp-tool-override-secret', value: FAKE_SECRETS.mcpToolOverride },
    { label: 'imported-fresh-secret', value: FAKE_SECRETS.importedFresh },
    { label: 'literal-user', value: FAKE_SECRETS.literalUser },
    { label: 'literal-password', value: FAKE_SECRETS.literalPassword },
    { label: 'literal-param', value: FAKE_SECRETS.literalParam },
    { label: 'literal-header', value: FAKE_SECRETS.literalHeader },
    { label: 'literal-apikey', value: FAKE_SECRETS.literalApiKey },
    { label: 'literal-body', value: FAKE_SECRETS.literalBody },
  ]
}

/**
 * Build the CLI fixture workspace.
 * @param {string} root
 * @param {{ serverUrl: string, closedPort: number, oversizeUrl: string }} options
 * @returns {Promise<{ root: string, requestPaths: string[], folderPaths: string[], totalRequests: number }>}
 */
export async function createCliFixtureWorkspace(root, options) {
  const parsedServer = new URL(options.serverUrl)
  await createWorkspace(root, {
    name: FIXTURE_WORKSPACE_NAME,
    defaultEnvironment: 'default',
  })
  await writeEnvironment(root, 'default', {
    values: [
      { key: 'base_url', value: options.serverUrl },
      { key: 'override_value', value: FIXTURE_VALUES.defaultOverride },
      { key: 'public_label', value: 'default-label' },
    ],
    secrets: [{ key: 'fixture_secret', value: FAKE_SECRETS.fixtureDefault }],
  })
  await writeEnvironment(root, 'explicit', {
    values: [
      { key: 'base_url', value: options.serverUrl },
      { key: 'override_value', value: FIXTURE_VALUES.explicitOverride },
      { key: 'public_label', value: 'explicit-label' },
    ],
    secrets: [{ key: 'fixture_secret', value: FAKE_SECRETS.fixtureExplicit }],
  })

  /** @type {string[]} */
  const requestPaths = []
  /**
   * @param {string} relative
   * @param {any} body
   */
  const addRequest = async (relative, body) => {
    await writeJsonFile(safeJoin(root, relative), body)
    requestPaths.push(relative)
  }

  await addRequest('single/ok.ferro.json', {
    version: 1,
    transport: 'http',
    method: 'GET',
    url: '{{base_url}}/json',
    params: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
    description: 'Single OK request',
  })
  await addRequest('single/large.ferro.json', {
    version: 1,
    transport: 'http',
    method: 'GET',
    url: '{{base_url}}/large',
    description: 'Large response request',
  })
  await addRequest('single/secret-redaction.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/echo/secret',
    headers: [{ key: 'x-stress-check', value: 'redaction', enabled: true }],
    auth: { type: 'bearer', token: '{{fixture_secret}}' },
    description: 'Secret redaction request',
  })
  await addRequest('single/override.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/echo',
    params: [{ key: 'value', value: '{{override_value}}', enabled: true }],
    description: 'Variable override request',
  })
  await addRequest('single/missing.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/missing/{{missing_b}}/{{missing_a}}',
    description: 'Missing variables request',
  })
  await addRequest('single/status-404.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/status/404',
    description: '404 response request',
  })
  await addRequest('single/status-500.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/status/500',
    description: '500 response request',
  })
  await addRequest('single/timeout.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/slow',
    settings: { timeoutMs: 50 },
    description: 'Timeout request',
  })
  await addRequest('single/connect.ferro.json', {
    version: 1,
    method: 'GET',
    url: `http://127.0.0.1:${options.closedPort}/closed`,
    description: 'Closed port request',
  })
  await addRequest('single/websocket.ferro.json', {
    version: 1,
    transport: 'websocket',
    method: 'GET',
    url: `ws://127.0.0.1:${parsedServer.port}/socket`,
    description: 'WebSocket unsupported request',
  })
  await addRequest('single/sse.ferro.json', {
    version: 1,
    transport: 'sse',
    method: 'GET',
    url: '{{base_url}}/events',
    description: 'SSE unsupported request',
  })
  await addRequest('single/graphql-valid.ferro.json', {
    version: 1,
    method: 'POST',
    url: '{{base_url}}/graphql',
    body: {
      type: 'graphql',
      query: 'query Ping($id: ID!) { ping(id: $id) }',
      variables: '{"id":"7"}',
      operationName: 'Ping',
    },
    description: 'Valid GraphQL request',
  })
  await addRequest('single/graphql-invalid-json.ferro.json', {
    version: 1,
    method: 'POST',
    url: '{{base_url}}/graphql',
    body: {
      type: 'graphql',
      query: 'query Bad { field }',
      variables: '{ not json',
    },
    description: 'Invalid GraphQL variables JSON',
  })
  await addRequest('single/graphql-not-object.ferro.json', {
    version: 1,
    method: 'POST',
    url: '{{base_url}}/graphql',
    body: {
      type: 'graphql',
      query: 'query Bad { field }',
      variables: '[]',
    },
    description: 'Non-object GraphQL variables',
  })
  await addRequest('single/graphql-blank-query.ferro.json', {
    version: 1,
    method: 'POST',
    url: '{{base_url}}/graphql',
    body: {
      type: 'graphql',
      query: '   ',
      variables: '{}',
    },
    description: 'Blank GraphQL query',
  })
  await addRequest('single/too-large.ferro.json', {
    version: 1,
    method: 'GET',
    url: options.oversizeUrl,
    description: 'Response cap request',
  })

  /** @type {string[]} */
  const folderPaths = []
  /**
   * @param {string} relative
   * @param {any} body
   */
  const addFolderRequest = async (relative, body) => {
    await addRequest(relative, body)
    folderPaths.push(relative)
  }
  await addFolderRequest('folder/a-ok.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/json',
    description: 'Folder first OK request',
  })
  await addFolderRequest('folder/b-missing.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/missing/{{missing_folder}}',
    description: 'Folder failing request',
  })
  await addFolderRequest('folder/c-ok.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/json',
    description: 'Folder last OK request',
  })

  await writeJsonFile(safeJoin(root, 'notes/ignored.ferro.txt'), {
    note: 'Non-request notes must not appear in reports.',
  })
  await writeFile(safeJoin(root, 'notes/keep-me.txt'), 'Fixture notes stay untouched.\n', 'utf8')

  return {
    root,
    requestPaths,
    folderPaths,
    totalRequests: requestPaths.length,
  }
}

/**
 * Build the MCP fixture workspace, including a security-sensitive inspection
 * request that is never executed by the harness.
 * @param {string} root
 * @param {{ serverUrl: string }} options
 * @returns {Promise<{ root: string, requestPaths: string[], totalRequests: number, sensitivePath: string, sensitiveUrl: string, sensitiveBodyBytes: number }>}
 */
export async function createMcpFixtureWorkspace(root, options) {
  const parsedServer = new URL(options.serverUrl)
  await createWorkspace(root, {
    name: MCP_WORKSPACE_NAME,
    defaultEnvironment: 'default',
  })
  await writeEnvironment(root, 'default', {
    values: [
      { key: 'base_url', value: options.serverUrl },
      { key: 'override_value', value: FIXTURE_VALUES.mcpDefaultOverride },
    ],
    secrets: [{ key: 'api_token', value: FAKE_SECRETS.mcpDefault }],
  })
  await writeEnvironment(root, 'explicit', {
    values: [
      { key: 'base_url', value: options.serverUrl },
      { key: 'override_value', value: FIXTURE_VALUES.mcpExplicitOverride },
    ],
    secrets: [{ key: 'api_token', value: FAKE_SECRETS.mcpExplicit }],
  })

  /** @type {string[]} */
  const requestPaths = []
  /**
   * @param {string} relative
   * @param {any} body
   */
  const addRequest = async (relative, body) => {
    await writeJsonFile(safeJoin(root, relative), body)
    requestPaths.push(relative)
  }

  await addRequest('requests/ok.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/echo/secret',
    auth: { type: 'bearer', token: '{{api_token}}' },
    description: 'MCP request run fixture',
  })
  await addRequest('folder/override.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/echo',
    params: [{ key: 'value', value: '{{override_value}}', enabled: true }],
    description: 'MCP override request fixture',
  })
  await addRequest('folder/missing.ferro.json', {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/missing/{{required_missing}}',
    description: 'MCP missing variables fixture',
  })

  const sensitiveUrl = `http://${FAKE_SECRETS.literalUser}:${FAKE_SECRETS.literalPassword}@${parsedServer.host}/echo`
  const sensitiveRawBody = JSON.stringify({
    secret: FAKE_SECRETS.literalBody,
    note: 'inspection must never return body content',
  })
  const sensitivePath = 'inspect/sensitive.ferro.json'
  await addRequest(sensitivePath, {
    version: 1,
    method: 'POST',
    url: sensitiveUrl,
    params: [
      { key: 'p1', value: FAKE_SECRETS.literalParam, enabled: true },
      { key: 'p2', value: `${FAKE_SECRETS.literalParam}-disabled`, enabled: false },
    ],
    headers: [
      { key: 'X-Test', value: FAKE_SECRETS.literalHeader, enabled: true },
      { key: 'X-Disabled', value: `${FAKE_SECRETS.literalHeader}-disabled`, enabled: false },
    ],
    auth: { type: 'apiKey', key: 'X-Api-Key', value: FAKE_SECRETS.literalApiKey, in: 'header' },
    body: { type: 'json', raw: sensitiveRawBody },
    settings: { timeoutMs: 1234, followRedirects: false },
    description: 'Sanitized inspection fixture',
  })

  await mkdir(safeJoin(root, 'notes'), { recursive: true })
  await writeFile(safeJoin(root, 'notes/mcp-note.txt'), 'MCP notes stay untouched.\n', 'utf8')

  return {
    root,
    requestPaths,
    totalRequests: requestPaths.length,
    sensitivePath,
    sensitiveUrl,
    sensitiveBodyBytes: Buffer.byteLength(sensitiveRawBody, 'utf8'),
  }
}

/**
 * Start the loopback server that serves a response above the 10 MiB CLI cap.
 * @returns {Promise<{
 *   url: string,
 *   host: string,
 *   port: number,
 *   oversizeUrl: string,
 *   log: Array<{ method: string, path: string, status: number }>,
 *   close: () => Promise<void>,
 * }>}
 */
export async function createStressFixtureServer() {
  /** @type {Array<{ method: string, path: string, status: number }>} */
  const log = []
  const oversizeBody = Buffer.alloc(OVERSIZE_BODY_BYTES, 0x61)
  const server = http.createServer((req, res) => {
    req.on('error', () => {})
    res.on('error', () => {})
    const method = (req.method ?? 'GET').toUpperCase()
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      pathname = '/'
    }
    if (pathname === '/oversize') {
      log.push({ method, path: pathname, status: 200 })
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.setHeader('content-length', String(oversizeBody.length))
      res.end(oversizeBody)
      return
    }
    log.push({ method, path: pathname, status: 200 })
    res.statusCode = 200
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: true, stressFallback: true, method, path: pathname }))
  })
  server.on('clientError', (_error, socket) => {
    socket.destroy()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Stress fixture server did not expose a TCP port')
  }
  const host = `127.0.0.1:${address.port}`
  const url = `http://${host}`
  return {
    url,
    host,
    port: address.port,
    oversizeUrl: `${url}/oversize`,
    log,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve(undefined))
        server.closeAllConnections()
      })
    },
  }
}

/**
 * Allocate and immediately release an ephemeral loopback port so the fixture
 * has a deterministic connection-refused target.
 * @returns {Promise<number>}
 */
export async function allocateClosedPort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Closed-port fixture did not expose a TCP port')
  }
  const port = address.port
  await new Promise((resolve) => {
    server.close(() => resolve(undefined))
  })
  return port
}

/**
 * @param {string} root
 * @returns {Promise<string[]>}
 */
async function listFilesRecursive(root) {
  /** @type {string[]} */
  const files = []
  /**
   * @param {string} directory
   * @param {string} relative
   * @returns {Promise<void>}
   */
  const visit = async (directory, relative) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolute, childRelative)
      } else if (entry.isFile()) {
        files.push(childRelative)
      } else {
        throw new Error(`Unsupported imported workspace entry: ${childRelative}`)
      }
    }
  }
  await visit(root, '')
  files.sort()
  return files
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {EnvironmentEntry[]}
 */
function parseEnvironmentFile(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`)
  }
  const values = /** @type {{ values?: unknown }} */ (value).values
  if (!Array.isArray(values)) {
    throw new Error(`${label} must contain a values array`)
  }
  return values.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${label} entry ${index} must be an object`)
    }
    const item = /** @type {{ key?: unknown, value?: unknown, enabled?: unknown }} */ (entry)
    if (typeof item.key !== 'string' || typeof item.value !== 'string') {
      throw new Error(`${label} entry ${index} needs string key and value fields`)
    }
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      throw new Error(`${label} entry ${index} enabled flag must be boolean`)
    }
    return { key: item.key, value: item.value, enabled: item.enabled ?? true }
  })
}

/**
 * Validate an Agent 1 imported workspace without modifying it.
 * @param {string} directory
 * @returns {Promise<InspectedEnvironment>}
 */
export async function inspectImportedWorkspace(directory) {
  const root = path.resolve(directory)
  if (!(await pathExists(root))) {
    throw new Error(`Imported workspace does not exist: ${root}`)
  }
  const rootStat = await stat(root)
  if (!rootStat.isDirectory()) {
    throw new Error(`Imported workspace is not a directory: ${root}`)
  }
  const marker = await readJsonFile(safeJoin(root, '.ferroapi/workspace.json'))
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw new Error('Imported workspace marker must be a JSON object')
  }
  const environment = parseEnvironmentFile(
    await readJsonFile(safeJoin(root, '.ferroapi/environments/harness.json')),
    'Imported harness environment',
  )
  const secrets = parseEnvironmentFile(
    await readJsonFile(safeJoin(root, '.ferroapi/environments/harness.secrets.json')),
    'Imported harness secrets',
  )
  const files = await listFilesRecursive(root)
  const requestFiles = files.filter((file) => file.endsWith('.ferro.json'))
  if (requestFiles.length !== IMPORTED_EXPECTED_REQUESTS) {
    throw new Error(
      `Imported workspace must contain ${IMPORTED_EXPECTED_REQUESTS} request files, found ${requestFiles.length}`,
    )
  }
  /** @type {string[]} */
  const emptyUrlFiles = []
  /** @type {string[]} */
  const nonTemplateUrlFiles = []
  /** @type {Set<string>} */
  const placeholderKeys = new Set()
  let nonEmptyUrlCount = 0
  for (const relative of requestFiles) {
    const document = await readJsonFile(safeJoin(root, relative))
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw new Error(`Imported request is not a JSON object: ${relative}`)
    }
    if (typeof document.url !== 'string') {
      throw new Error(`Imported request URL must be a string: ${relative}`)
    }
    const url = document.url.trim()
    if (url.length === 0) {
      emptyUrlFiles.push(relative)
    } else {
      nonEmptyUrlCount += 1
      if (!url.startsWith('{{base_url}}')) {
        nonTemplateUrlFiles.push(relative)
      }
      const text = JSON.stringify(document)
      for (const match of text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
        placeholderKeys.add(match[1].trim())
      }
    }
  }
  const expectedEmpty = [...IMPORTED_EMPTY_URL_FILES].sort()
  const actualEmpty = [...emptyUrlFiles].sort()
  if (
    actualEmpty.length !== expectedEmpty.length ||
    actualEmpty.some((value, index) => value !== expectedEmpty[index])
  ) {
    throw new Error(
      `Imported workspace empty-URL files mismatch: expected ${expectedEmpty.join(', ')}, found ${actualEmpty.join(', ')}`,
    )
  }
  if (nonTemplateUrlFiles.length > 0) {
    throw new Error(
      `Imported non-empty request URLs must start with {{base_url}}: ${nonTemplateUrlFiles.slice(0, 5).join(', ')}`,
    )
  }
  return {
    root,
    markerName: typeof marker.name === 'string' ? marker.name : null,
    defaultEnvironment:
      typeof marker.defaultEnvironment === 'string' ? marker.defaultEnvironment : null,
    environment,
    secrets,
    requestFiles,
    requestCount: requestFiles.length,
    emptyUrlFiles,
    nonEmptyUrlCount,
    placeholderKeys: [...placeholderKeys].sort(),
  }
}

/**
 * Resolve the imported workspace from `--imported`, the env override, or the
 * newest valid Agent 1 temp run.
 * @param {{ explicit?: string | null, env?: NodeJS.ProcessEnv, tempRoot?: string }} [options]
 * @returns {Promise<InspectedEnvironment>}
 */
export async function resolveImportedWorkspace(options = {}) {
  const env = options.env ?? process.env
  const explicit = options.explicit ?? env.FERROAPI_IMPORTED_WORKSPACE
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    const inspected = await inspectImportedWorkspace(explicit.trim())
    return { ...inspected, selectedFrom: inspected.root, candidateCount: 1, skippedCandidates: [] }
  }
  const tempRoot = options.tempRoot ?? os.tmpdir()
  const entries = await readdir(tempRoot, { withFileTypes: true })
  /** @type {Array<{ inspected: InspectedEnvironment, mtimeMs: number, dir: string }>} */
  const candidates = []
  /** @type {string[]} */
  const skippedCandidates = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('ferroapi-realworld-http-')) {
      continue
    }
    const candidateRoot = path.join(tempRoot, entry.name, 'workspace-imported')
    if (!(await pathExists(candidateRoot))) {
      continue
    }
    try {
      const inspected = await inspectImportedWorkspace(candidateRoot)
      const info = await stat(candidateRoot)
      candidates.push({ inspected, mtimeMs: info.mtimeMs, dir: candidateRoot })
    } catch (error) {
      skippedCandidates.push(
        `${candidateRoot}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  if (candidates.length === 0) {
    throw new Error(
      'No valid imported workspace was found; run scripts/realworld/run-http.mjs or pass --imported <dir> / FERROAPI_IMPORTED_WORKSPACE',
    )
  }
  candidates.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) {
      return right.mtimeMs - left.mtimeMs
    }
    return left.dir < right.dir ? -1 : left.dir > right.dir ? 1 : 0
  })
  const chosen = candidates[0]
  return {
    ...chosen.inspected,
    selectedFrom: chosen.dir,
    candidateCount: candidates.length,
    skippedCandidates,
  }
}

/**
 * Recursively copy a directory tree and reject non-file/non-directory entries.
 * @param {string} source
 * @param {string} target
 * @returns {Promise<void>}
 */
export async function copyDirectoryTree(source, target) {
  await mkdir(target, { recursive: true })
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const from = path.join(source, entry.name)
    const to = path.join(target, entry.name)
    if (entry.isDirectory()) {
      await copyDirectoryTree(from, to)
    } else if (entry.isFile()) {
      await copyFile(from, to)
    } else {
      throw new Error(`Refusing to copy unsupported workspace entry: ${entry.name}`)
    }
  }
}

/**
 * Copy the inspected imported workspace into the stress run root, rewrite the
 * copied harness environment to the fresh loopback server and fake secret, and
 * return summary metadata only (never raw secret values).
 * @param {InspectedEnvironment} sourceInfo
 * @param {string} targetRoot
 * @param {{ serverUrl: string, freshSecret: string }} options
 * @returns {Promise<{
 *   workspaceRoot: string,
 *   requestCount: number,
 *   emptyUrlFiles: string[],
 *   nonEmptyUrlCount: number,
 *   placeholderKeys: string[],
 *   envPublicValues: number,
 *   envSecretValues: number,
 *   directUrlRewrites: number,
 *   markerName: string | null,
 *   defaultEnvironment: string | null,
 *   freshSecretPresent: boolean,
 * }>}
 */
export async function prepareImportedCopy(sourceInfo, targetRoot, options) {
  await copyDirectoryTree(sourceInfo.root, targetRoot)
  const oldBase = sourceInfo.environment.find((entry) => entry.key === 'base_url')?.value ?? ''
  const mappedPublic = sourceInfo.environment.map((entry) => {
    if (entry.key === 'base_url') {
      return { ...entry, value: options.serverUrl }
    }
    if (entry.key === 'graphql_url') {
      return { ...entry, value: `${options.serverUrl}/graphql` }
    }
    if (oldBase && entry.value.startsWith(oldBase)) {
      return { ...entry, value: `${options.serverUrl}${entry.value.slice(oldBase.length)}` }
    }
    return { ...entry }
  })
  const mappedSecrets = sourceInfo.secrets.map((entry) => {
    if (entry.key === 'secret_token') {
      return { ...entry, value: options.freshSecret }
    }
    return { ...entry }
  })
  await writeEnvironment(targetRoot, 'harness', {
    values: mappedPublic,
    secrets: mappedSecrets,
  })

  let directUrlRewrites = 0
  for (const relative of sourceInfo.requestFiles) {
    const filePath = safeJoin(targetRoot, relative)
    const document = await readJsonFile(filePath)
    if (typeof document.url === 'string' && document.url.trim().length > 0) {
      if (oldBase && document.url.includes(oldBase)) {
        document.url = document.url.split(oldBase).join(options.serverUrl)
        await writeJsonFile(filePath, document)
        directUrlRewrites += 1
      }
    }
  }

  const copied = await inspectImportedWorkspace(targetRoot)
  return {
    workspaceRoot: path.resolve(targetRoot),
    requestCount: copied.requestCount,
    emptyUrlFiles: copied.emptyUrlFiles,
    nonEmptyUrlCount: copied.nonEmptyUrlCount,
    placeholderKeys: copied.placeholderKeys,
    envPublicValues: mappedPublic.length,
    envSecretValues: mappedSecrets.length,
    directUrlRewrites,
    markerName: copied.markerName,
    defaultEnvironment: copied.defaultEnvironment,
    freshSecretPresent: copied.secrets.some((entry) => entry.value === options.freshSecret),
  }
}

/**
 * @typedef {{ path: string, type: 'dir' | 'file', size?: number, sha256?: string }} TreeEntry
 * @typedef {{
 *   entries: TreeEntry[],
 *   fileCount: number,
 *   dirCount: number,
 *   treeSha256: string,
 *   ferroapiExists: boolean,
 *   ferroapiEntries: TreeEntry[],
 *   ferroapiSha256: string | null,
 * }} TreeHash
 */

/**
 * Hash every file and record every directory under a workspace root.
 * @param {string} root
 * @returns {Promise<TreeHash>}
 */
export async function hashDirectoryTree(root) {
  const resolved = path.resolve(root)
  /** @type {TreeEntry[]} */
  const entries = []
  /**
   * @param {string} directory
   * @param {string} relative
   * @returns {Promise<void>}
   */
  const visit = async (directory, relative) => {
    const children = await readdir(directory, { withFileTypes: true })
    for (const child of children) {
      const childRelative = relative ? `${relative}/${child.name}` : child.name
      const absolute = path.join(directory, child.name)
      if (child.isDirectory()) {
        entries.push({ path: childRelative, type: 'dir' })
        await visit(absolute, childRelative)
      } else if (child.isFile()) {
        const info = await stat(absolute)
        entries.push({
          path: childRelative,
          type: 'file',
          size: info.size,
          sha256: await sha256File(absolute),
        })
      } else {
        throw new Error(`Unsupported workspace entry during hashing: ${childRelative}`)
      }
    }
  }
  await visit(resolved, '')
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const fileCount = entries.filter((entry) => entry.type === 'file').length
  const dirCount = entries.filter((entry) => entry.type === 'dir').length
  const ferroapiExists = entries.some((entry) => entry.path === '.ferroapi' && entry.type === 'dir')
  const ferroapiEntries = entries.filter(
    (entry) => entry.path === '.ferroapi' || entry.path.startsWith('.ferroapi/'),
  )
  return {
    entries,
    fileCount,
    dirCount,
    treeSha256: sha256Text(JSON.stringify(entries)),
    ferroapiExists,
    ferroapiEntries,
    ferroapiSha256: ferroapiExists ? sha256Text(JSON.stringify(ferroapiEntries)) : null,
  }
}

/**
 * Assert two tree hashes describe exactly the same entries and bytes.
 * @param {TreeHash} before
 * @param {TreeHash} after
 * @returns {{ unchanged: boolean, treeSha256Before: string, treeSha256After: string, fileCountBefore: number, fileCountAfter: number, ferroapiUnchanged: boolean }}
 */
export function compareTreeHashes(before, after) {
  const unchanged = before.treeSha256 === after.treeSha256
  return {
    unchanged,
    treeSha256Before: before.treeSha256,
    treeSha256After: after.treeSha256,
    fileCountBefore: before.fileCount,
    fileCountAfter: after.fileCount,
    ferroapiUnchanged:
      before.ferroapiExists === after.ferroapiExists &&
      before.ferroapiSha256 === after.ferroapiSha256,
  }
}

/**
 * Read a small text file without exposing it anywhere unless needed.
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export async function readTextFile(filePath) {
  return readFile(filePath, 'utf8')
}
