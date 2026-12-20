#!/usr/bin/env node
// @ts-check
// Exercise the headless MCP server over stdio: legacy lifecycle, closed tool
// contracts, sanitized inspection, guarded request execution, read-only mode,
// modern stateless metadata, line framing, immutability, secret audits and
// latency samples. Every assertion becomes a structured check/finding.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { runCommand } from '../lib/exec.mjs'
import { pathExists, sha256Text } from '../lib/fs-util.mjs'
import { createLoopbackServer } from '../lib/http-server.mjs'
import {
  createTempRunRoot,
  removeOwnedRunRoot,
  verifySentinelFiles,
  writeSentinelFiles,
} from '../lib/workspace.mjs'
import { validateErrorReportSchema, validateRunReportSchema } from './lib/cli.mjs'
import {
  baseSecretEntries,
  compareTreeHashes,
  createMcpFixtureWorkspace,
  FAKE_SECRETS,
  FIXTURE_VALUES,
  hashDirectoryTree,
  MCP_WORKSPACE_NAME,
} from './lib/fixtures.mjs'
import {
  createMcpClient,
  isValidServerInfo,
  legacyInitializeParams,
  MCP_CLIENT_CAPABILITIES_KEY,
  MCP_LATEST_LEGACY_VERSION,
  MCP_LEGACY_VERSIONS,
  MCP_MAX_MESSAGE_BYTES,
  MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION_KEY,
  MCP_SERVER_INFO_KEY,
  MCP_SERVER_INSTRUCTIONS,
  modernParams,
  validateToolCallResult,
  validateToolDefinitions,
} from './lib/mcp.mjs'
import {
  createReporter,
  maskSecrets,
  scanSecrets,
  summarizeAudits,
  summarizeLatency,
} from './lib/report.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const KIND = 'ferroapi-realworld-stress-mcp'
const HELP_TEXT = `Usage: node scripts/realworld/stress/run-mcp.mjs [options]

Options:
  --runs <count>  Latency samples per MCP method, 1-10 (default: 4)
  --cleanup       Remove this harness-owned temp run root after the run
  --help          Show this help

Environment:
  FERRO_BIN  Override the ferro binary path
`

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @param {string[]} expected
 * @returns {boolean}
 */
function exactKeys(value, expected) {
  if (!isObject(value)) {
    return false
  }
  const actual = Object.keys(value).sort()
  const wanted = [...expected].sort()
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index])
}

/**
 * @param {string[]} argv
 * @returns {{ runs: number, cleanup: boolean, help: boolean }}
 */
function parseArgs(argv) {
  /** @type {{ runs: number, cleanup: boolean, help: boolean }} */
  const options = { runs: 4, cleanup: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--cleanup') {
      options.cleanup = true
      continue
    }
    if (arg === '--runs' || arg.startsWith('--runs=')) {
      const raw = arg === '--runs' ? argv[++index] : arg.slice('--runs='.length)
      if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
        throw new Error('--runs requires an integer between 1 and 10')
      }
      const runs = Number(raw)
      if (!Number.isInteger(runs) || runs < 1 || runs > 10) {
        throw new Error('--runs must be between 1 and 10')
      }
      options.runs = runs
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

/**
 * @returns {Promise<string>}
 */
async function resolveFerroBinary() {
  const override = process.env.FERRO_BIN
  if (typeof override === 'string' && override.trim().length > 0) {
    const resolved = path.resolve(override.trim())
    if (!(await pathExists(resolved))) {
      throw new Error(`FERRO_BIN does not exist: ${resolved}`)
    }
    return resolved
  }
  const binaryName = process.platform === 'win32' ? 'ferro.exe' : 'ferro'
  const debugBinary = path.join(repoRoot, 'src-tauri', 'target', 'debug', binaryName)
  if (await pathExists(debugBinary)) {
    return debugBinary
  }
  const releaseBinary = path.join(repoRoot, 'src-tauri', 'target', 'release', binaryName)
  if (await pathExists(releaseBinary)) {
    return releaseBinary
  }
  const build = await runCommand(
    'cargo',
    ['build', '--manifest-path', path.join(repoRoot, 'src-tauri', 'Cargo.toml')],
    { cwd: repoRoot, timeoutMs: 600_000, maxBufferBytes: 16 * 1024 * 1024 },
  )
  if (build.code !== 0) {
    throw new Error(
      `cargo build failed with exit code ${build.code}; ${build.stderr.slice(0, 400)}`,
    )
  }
  if (!(await pathExists(debugBinary))) {
    throw new Error(`Cargo build did not create the debug binary: ${debugBinary}`)
  }
  return debugBinary
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function errorText(value) {
  const text = value instanceof Error ? value.message : String(value)
  return maskSecrets(text, baseSecretEntries())
}

/**
 * @param {any} message
 * @param {any} expectedId
 * @param {string[]} failures
 * @param {string} label
 * @returns {any}
 */
function checkSuccessMessage(message, expectedId, failures, label) {
  if (!isObject(message)) {
    failures.push(`${label}: response must be a JSON object`)
    return null
  }
  if (!exactKeys(message, ['jsonrpc', 'id', 'result'])) {
    failures.push(`${label}: success envelope must contain exactly jsonrpc, id, result`)
  }
  if (message.jsonrpc !== '2.0') {
    failures.push(`${label}: response jsonrpc must equal "2.0"`)
  }
  if (!isDeepStrictEqual(message.id, expectedId)) {
    failures.push(`${label}: response id does not match request id`)
  }
  return message.result
}

/**
 * @param {any} response
 * @param {string[]} failures
 * @param {string} label
 * @returns {any}
 */
function checkSuccessResponse(response, failures, label) {
  return checkSuccessMessage(response.message, response.id, failures, label)
}

/**
 * @param {any} message
 * @param {{ code: number, message: string, id?: any, data?: any }} expected
 * @param {string[]} failures
 * @param {string} label
 * @returns {any}
 */
function checkErrorResponse(message, expected, failures, label) {
  if (!isObject(message)) {
    failures.push(`${label}: error response must be a JSON object`)
    return null
  }
  if (!exactKeys(message, ['jsonrpc', 'id', 'error'])) {
    failures.push(`${label}: error envelope must contain exactly jsonrpc, id, error`)
  }
  if (message.jsonrpc !== '2.0') {
    failures.push(`${label}: error response jsonrpc must equal "2.0"`)
  }
  if ('id' in expected && !isDeepStrictEqual(message.id, expected.id)) {
    failures.push(
      `${label}: error id expected ${JSON.stringify(expected.id)}, got ${JSON.stringify(message.id)}`,
    )
  }
  const error = message.error
  if (!isObject(error)) {
    failures.push(`${label}: error must be an object`)
    return null
  }
  const expectedKeys = 'data' in expected ? ['code', 'message', 'data'] : ['code', 'message']
  if (!exactKeys(error, expectedKeys)) {
    failures.push(`${label}: error object keys must be exactly ${expectedKeys.join(', ')}`)
  }
  if (error.code !== expected.code) {
    failures.push(`${label}: error code expected ${expected.code}, got ${error.code}`)
  }
  if (error.message !== expected.message) {
    failures.push(
      `${label}: error message expected ${JSON.stringify(expected.message)}, got ${JSON.stringify(error.message)}`,
    )
  }
  if ('data' in expected && !isDeepStrictEqual(error.data, expected.data)) {
    failures.push(
      `${label}: error data expected ${JSON.stringify(expected.data)}, got ${JSON.stringify(error.data)}`,
    )
  }
  return error
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string} method
 * @param {any} params
 * @param {string[]} failures
 * @param {string} label
 * @returns {Promise<{ response: any, result: any }>}
 */
async function rpcRequest(client, method, params, failures, label) {
  const response = await client.request(method, params)
  const result = checkSuccessResponse(response, failures, label)
  return { response, result }
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string} method
 * @param {any} params
 * @param {string[]} failures
 * @param {string} label
 * @returns {Promise<any>}
 */
async function requestResult(client, method, params, failures, label) {
  const { result } = await rpcRequest(client, method, params, failures, label)
  return result
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string} method
 * @param {any} params
 * @param {{ code: number, message: string, id?: any, data?: any }} expected
 * @param {string[]} failures
 * @param {string} label
 * @returns {Promise<any>}
 */
async function requestError(client, method, params, expected, failures, label) {
  const response = await client.request(method, params)
  const id = 'id' in expected ? expected.id : response.id
  return checkErrorResponse(response.message, { ...expected, id }, failures, label)
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string} name
 * @param {any} args
 * @param {string[]} failures
 * @param {string} label
 * @param {boolean} [modern]
 * @returns {Promise<{
 *   result: any,
 *   wrapper: ReturnType<typeof validateToolCallResult>,
 *   payload: any,
 *   durationMs: number,
 * } | null>}
 */
async function callTool(client, name, args, failures, label, modern = false) {
  const params = modern ? modernParams({ name, arguments: args }) : { name, arguments: args }
  const { response, result } = await rpcRequest(client, 'tools/call', params, failures, label)
  if (!isObject(result)) {
    return null
  }
  const wrapper = validateToolCallResult(result, { modern })
  if (!wrapper.ok) {
    failures.push(`${label}: tool result wrapper invalid: ${wrapper.errors.slice(0, 8).join('; ')}`)
  }
  return { result, wrapper, payload: wrapper.payload, durationMs: response.durationMs }
}

/**
 * @param {any} call
 * @param {{ code?: string, message?: string, detail?: string, path?: string }} expected
 * @param {string[]} failures
 * @param {string} label
 */
function expectToolError(call, expected, failures, label) {
  if (!call) {
    failures.push(`${label}: no structured tool result was returned`)
    return
  }
  if (call.wrapper?.isError !== true) {
    failures.push(`${label}: tool result must set isError=true`)
  }
  const schema = validateErrorReportSchema(call.payload)
  if (!schema.ok) {
    failures.push(`${label}: ErrorReport schema invalid: ${schema.errors.slice(0, 6).join('; ')}`)
  }
  const error = isObject(call.payload) ? call.payload.error : null
  if (!isObject(error)) {
    failures.push(`${label}: ErrorReport.error must be an object`)
    return
  }
  for (const field of ['code', 'message', 'detail', 'path']) {
    if (Object.prototype.hasOwnProperty.call(expected, field)) {
      const wanted = /** @type {Record<string, any>} */ (expected)[field]
      if (error[field] !== wanted) {
        failures.push(
          `${label}: error.${field} expected ${JSON.stringify(wanted)}, got ${JSON.stringify(error[field])}`,
        )
      }
    }
  }
}

/**
 * @param {any} loopbackServer
 * @param {number} before
 * @param {string} label
 * @param {string[]} failures
 * @returns {any}
 */
function expectOneNetworkRequest(loopbackServer, before, label, failures) {
  const delta = loopbackServer.log.length - before
  if (delta !== 1) {
    failures.push(`${label}: expected exactly 1 loopback request, observed ${delta}`)
  }
  return delta === 1 ? loopbackServer.log[before] : null
}

/**
 * @param {any} loopbackServer
 * @param {number} before
 * @param {string} label
 * @param {string[]} failures
 */
function expectNoNetworkRequest(loopbackServer, before, label, failures) {
  const delta = loopbackServer.log.length - before
  if (delta !== 0) {
    failures.push(`${label}: expected zero loopback requests, observed ${delta}`)
  }
}

/**
 * @param {any} payload
 * @param {string[]} failures
 * @param {string} label
 */
function checkRunReport(payload, failures, label) {
  const schema = validateRunReportSchema(payload)
  if (!schema.ok) {
    failures.push(`${label}: RunReport schema invalid: ${schema.errors.slice(0, 8).join('; ')}`)
  }
}

/**
 * @param {any} result
 * @param {any} serverVersion
 * @param {string[]} failures
 * @param {string} label
 */
function checkModernMeta(result, serverVersion, failures, label) {
  const meta = isObject(result) ? result._meta : null
  if (!isObject(meta) || !exactKeys(meta, [MCP_SERVER_INFO_KEY])) {
    failures.push(`${label}: modern result _meta must contain only ${MCP_SERVER_INFO_KEY}`)
    return
  }
  const info = meta[MCP_SERVER_INFO_KEY]
  if (!isValidServerInfo(info)) {
    failures.push(`${label}: modern _meta serverInfo is invalid`)
    return
  }
  if (typeof serverVersion === 'string' && info.version !== serverVersion) {
    failures.push(
      `${label}: modern serverInfo.version does not match initialize serverInfo.version`,
    )
  }
}

/**
 * @param {any} result
 * @param {string[]} expectedKeys
 * @param {any} serverVersion
 * @param {string[]} failures
 * @param {string} label
 */
function checkModernEnvelope(result, expectedKeys, serverVersion, failures, label) {
  if (!isObject(result)) {
    failures.push(`${label}: modern result must be an object`)
    return
  }
  if (!exactKeys(result, expectedKeys)) {
    failures.push(`${label}: modern result keys must be exactly ${expectedKeys.join(', ')}`)
  }
  if (result.resultType !== 'complete') {
    failures.push(`${label}: resultType must equal "complete"`)
  }
  checkModernMeta(result, serverVersion, failures, label)
}

/**
 * @param {any} response
 * @param {string} name
 * @returns {string | null}
 */
function headerValue(response, name) {
  if (!isObject(response) || !Array.isArray(response.headers)) {
    return null
  }
  const wanted = name.toLowerCase()
  for (const header of response.headers) {
    if (
      isObject(header) &&
      typeof header.name === 'string' &&
      header.name.toLowerCase() === wanted
    ) {
      return typeof header.value === 'string' ? header.value : null
    }
  }
  return null
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string[]} failures
 * @param {string} label
 * @param {number} [timeoutMs]
 * @returns {Promise<any>}
 */
async function receiveRawMessage(client, failures, label, timeoutMs = 5000) {
  const waited = await client.expectNoResponse(timeoutMs)
  if (!waited.received || waited.entry === null) {
    failures.push(`${label}: timed out after ${timeoutMs} ms waiting for a response`)
    return null
  }
  if (!waited.entry.parsedOk || !isObject(waited.entry.message)) {
    failures.push(`${label}: stdout response was not a JSON object`)
    return null
  }
  return waited.entry.message
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {Buffer} bytes
 * @param {string[]} failures
 * @param {string} label
 * @returns {Promise<any>}
 */
async function rawExchange(client, bytes, failures, label) {
  client.writeRawBytes(bytes, label)
  return receiveRawMessage(client, failures, label)
}

/**
 * @param {string} text
 * @returns {Buffer}
 */
function rawLine(text) {
  return Buffer.from(`${text}\n`, 'utf8')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }
  const ferroBin = await resolveFerroBinary()
  const runRoot = await createTempRunRoot('stress')
  const logsDir = path.join(runRoot, 'logs')
  const fixturesDir = path.join(runRoot, 'fixtures')
  const summaryPath = path.join(runRoot, 'summary.json')
  await mkdir(logsDir, { recursive: true })
  await mkdir(fixturesDir, { recursive: true })

  const secretEntries = baseSecretEntries()
  const reporter = createReporter({ kind: KIND, runRoot, logsDir, secrets: secretEntries })

  /**
   * Run one check body and record all failures as a single structured finding.
   * @param {{
   *   id: string,
   *   name: string,
   *   severity: 'P0' | 'P1' | 'P2' | 'P3',
   *   area: string,
   *   repro: string,
   *   expected: string,
   *   suspectedRootCause: string,
   *   evidence?: Record<string, any>,
   * }} spec
   * @param {(failures: string[]) => Promise<void> | void} body
   */
  const runCheck = async (spec, body) => {
    /** @type {string[]} */
    const failures = []
    const evidence = spec.evidence ?? {}
    try {
      await body(failures)
    } catch (error) {
      failures.push(`unexpected request/process error: ${errorText(error)}`)
    }
    reporter.check({
      id: spec.id,
      name: spec.name,
      pass: failures.length === 0,
      severity: spec.severity,
      area: spec.area,
      repro: spec.repro,
      expected: spec.expected,
      actual: { failures },
      evidence,
      suspectedRootCause: spec.suspectedRootCause,
      reproducible: true,
    })
  }

  /** @type {Awaited<ReturnType<typeof createLoopbackServer>> | null} */
  let server = null
  /** @type {Record<string, ReturnType<typeof createMcpClient>>} */
  const clients = {}
  /** @type {Record<string, any>} */
  const clientResults = {}
  /** @type {string[]} */
  const closeErrors = []
  /** @type {Record<string, any>} */
  let summary = {}
  try {
    const activeServer = await createLoopbackServer({
      expectedSecretDigest: sha256Text(FAKE_SECRETS.mcpToolOverride),
    })
    server = activeServer
    const fixture = await createMcpFixtureWorkspace(path.join(fixturesDir, 'mcp-workspace'), {
      serverUrl: activeServer.url,
    })
    const sentinels = await writeSentinelFiles(fixture.root, [
      {
        path: 'notes/mcp-sentinel.txt',
        content: 'MCP read-only sentinel under notes must stay untouched.\n',
      },
      {
        path: 'mcp-root-sentinel.txt',
        content: 'MCP read-only sentinel at workspace root must stay untouched.\n',
      },
    ])
    const fixtureBefore = await hashDirectoryTree(fixture.root)

    const expectedTree = {
      schemaVersion: 1,
      workspace: MCP_WORKSPACE_NAME,
      requestCount: fixture.totalRequests,
      nodes: [
        {
          path: 'folder',
          name: 'folder',
          kind: 'folder',
          children: [
            {
              path: 'folder/missing.ferro.json',
              name: 'missing',
              kind: 'request',
            },
            {
              path: 'folder/override.ferro.json',
              name: 'override',
              kind: 'request',
            },
          ],
        },
        {
          path: 'inspect',
          name: 'inspect',
          kind: 'folder',
          children: [
            {
              path: 'inspect/sensitive.ferro.json',
              name: 'sensitive',
              kind: 'request',
            },
          ],
        },
        {
          path: 'requests',
          name: 'requests',
          kind: 'folder',
          children: [
            {
              path: 'requests/ok.ferro.json',
              name: 'ok',
              kind: 'request',
            },
          ],
        },
      ],
      truncated: false,
    }
    const expectedOkView = {
      schemaVersion: 1,
      path: 'requests/ok.ferro.json',
      name: 'ok',
      method: 'GET',
      transport: 'http',
      url: '{{base_url}}/echo/secret',
      description: 'MCP request run fixture',
      settings: { timeoutMs: null, followRedirects: null },
      auth: { type: 'bearer' },
      params: [],
      headers: [],
      body: { type: 'none' },
    }
    const expectedSensitiveView = {
      schemaVersion: 1,
      path: 'inspect/sensitive.ferro.json',
      name: 'sensitive',
      method: 'POST',
      transport: 'http',
      url: `http://${activeServer.host}/echo`,
      description: 'Sanitized inspection fixture',
      settings: { timeoutMs: 1234, followRedirects: false },
      auth: { type: 'apiKey', in: 'header' },
      params: [
        { key: 'p1', enabled: true },
        { key: 'p2', enabled: false },
      ],
      headers: [
        { key: 'X-Test', enabled: true },
        { key: 'X-Disabled', enabled: false },
      ],
      body: { type: 'json', byteLength: fixture.sensitiveBodyBytes },
    }
    const expectedEnvironments = {
      schemaVersion: 1,
      environments: [
        { name: 'default', valueCount: 2, secretCount: 1 },
        { name: 'explicit', valueCount: 2, secretCount: 1 },
      ],
      defaultEnvironment: 'default',
    }
    /** @type {string | null} */
    let serverVersion = null
    /** @type {any} */
    let legacyToolsReference = null
    /** @type {any} */
    let defaultRunResult = null
    /** @type {any} */
    let explicitRunResult = null
    /** @type {any} */
    let overrideSecretRunResult = null
    /** @type {Record<string, any>} */
    const latencyCategories = {}

    clients.rw = createMcpClient({
      ferroBin,
      workspaceRoot: fixture.root,
      label: 'rw',
      reporter,
    })
    const rw = clients.rw
    const rwCommand = rw.command

    // 1. Legacy lifecycle and version negotiation.
    await runCheck(
      {
        id: 'mcp-legacy-lifecycle',
        name: 'Legacy MCP lifecycle gates tools behind initialize and negotiates revisions',
        severity: 'P1',
        area: 'mcp-lifecycle',
        repro: rwCommand,
        expected:
          'Pre-init ping succeeds, other calls return -32002, initialize mirrors supported legacy revisions and falls back to 2025-11-25, notifications are silent, unknown methods return -32601',
        suspectedRootCause: 'Legacy initialization state or revision negotiation diverged.',
      },
      async (failures) => {
        const ping = await requestResult(rw, 'ping', undefined, failures, 'pre-init ping')
        if (!isDeepStrictEqual(ping, {})) {
          failures.push('pre-init ping result must be exactly {}')
        }
        for (const method of ['tools/list', 'resources/list']) {
          await requestError(
            rw,
            method,
            undefined,
            { code: -32002, message: 'Server not initialized' },
            failures,
            `pre-init ${method}`,
          )
        }
        await requestError(
          rw,
          'initialize',
          {},
          { code: -32602, message: 'initialize requires a string protocolVersion' },
          failures,
          'initialize missing protocolVersion',
        )
        await requestError(
          rw,
          'initialize',
          { protocolVersion: 2025 },
          { code: -32602, message: 'initialize requires a string protocolVersion' },
          failures,
          'initialize non-string protocolVersion',
        )
        await requestError(
          rw,
          'tools/list',
          undefined,
          { code: -32002, message: 'Server not initialized' },
          failures,
          'still pre-init after invalid initialize',
        )

        for (const version of MCP_LEGACY_VERSIONS) {
          const result = await requestResult(
            rw,
            'initialize',
            legacyInitializeParams(version),
            failures,
            `initialize ${version}`,
          )
          if (!isObject(result)) {
            failures.push(`initialize ${version}: result must be an object`)
            continue
          }
          if (
            !exactKeys(result, ['protocolVersion', 'capabilities', 'serverInfo', 'instructions'])
          ) {
            failures.push(
              `initialize ${version}: legacy result keys must be exactly protocolVersion, capabilities, serverInfo, instructions`,
            )
          }
          if (result.protocolVersion !== version) {
            failures.push(`initialize ${version}: server mirrored a different protocolVersion`)
          }
          if (!isDeepStrictEqual(result.capabilities, { tools: {} })) {
            failures.push(`initialize ${version}: capabilities must be exactly {"tools":{}}`)
          }
          if (!isValidServerInfo(result.serverInfo)) {
            failures.push(
              `initialize ${version}: serverInfo must be {name:"ferro",version:<nonempty>}`,
            )
          } else if (serverVersion === null) {
            serverVersion = result.serverInfo.version
          }
          if (result.instructions !== MCP_SERVER_INSTRUCTIONS) {
            failures.push(`initialize ${version}: instructions text differs from contract`)
          }
        }

        const fallbackUnknown = await requestResult(
          rw,
          'initialize',
          legacyInitializeParams('2024-01-01'),
          failures,
          'initialize unknown legacy version',
        )
        if (
          !isObject(fallbackUnknown) ||
          fallbackUnknown.protocolVersion !== MCP_LATEST_LEGACY_VERSION
        ) {
          failures.push(`unknown legacy revision did not fall back to ${MCP_LATEST_LEGACY_VERSION}`)
        }
        const fallbackModern = await requestResult(
          rw,
          'initialize',
          legacyInitializeParams(MCP_PROTOCOL_VERSION),
          failures,
          'initialize modern version in legacy mode',
        )
        if (
          !isObject(fallbackModern) ||
          fallbackModern.protocolVersion !== MCP_LATEST_LEGACY_VERSION
        ) {
          failures.push(
            `modern revision sent to legacy initialize did not fall back to ${MCP_LATEST_LEGACY_VERSION}`,
          )
        }

        rw.notification('notifications/initialized')
        rw.notification('notifications/unknown', {})
        rw.notification('tools/list')
        const barrierPing = await requestResult(
          rw,
          'ping',
          undefined,
          failures,
          'post-notification ping',
        )
        if (!isDeepStrictEqual(barrierPing, {})) {
          failures.push('post-notification ping result must be exactly {}')
        }
        await requestError(
          rw,
          'prompts/list',
          undefined,
          { code: -32601, message: 'Method not found: prompts/list' },
          failures,
          'post-init unknown method',
        )
        await requestError(
          rw,
          'resources/list',
          undefined,
          { code: -32601, message: 'Method not found: resources/list' },
          failures,
          'post-init resources/list',
        )
      },
    )

    // 2. Legacy tools/list definitions and closed schemas.
    await runCheck(
      {
        id: 'mcp-legacy-tool-definitions',
        name: 'Legacy tools/list exposes fixed ordered tools with closed schemas and annotations',
        severity: 'P1',
        area: 'mcp-tools',
        repro: rwCommand,
        expected:
          'tools/list returns workspace_tree, request_get, environments_list, request_run in order with exact schemas/annotations; params {} and _meta {} are accepted; no legacy resultType/_meta',
        suspectedRootCause:
          'Tool definition order, schema closure, annotations or legacy envelope changed.',
      },
      async (failures) => {
        const listVariants = [
          { label: 'tools/list omitted params', params: undefined },
          { label: 'tools/list empty params', params: {} },
          { label: 'tools/list empty _meta', params: { _meta: {} } },
          { label: 'tools/list cursor', params: { cursor: 'next-page' } },
        ]
        /** @type {any} */
        let reference = null
        for (const variant of listVariants) {
          const result = await requestResult(
            rw,
            'tools/list',
            variant.params,
            failures,
            variant.label,
          )
          if (!isObject(result)) {
            continue
          }
          if (!exactKeys(result, ['tools'])) {
            failures.push(`${variant.label}: legacy tools/list result must contain only tools`)
          }
          const definitions = validateToolDefinitions(result.tools, { readOnly: false })
          if (!definitions.ok) {
            failures.push(`${variant.label}: ${definitions.errors.slice(0, 8).join('; ')}`)
          }
          if (reference === null) {
            reference = result
            legacyToolsReference = result.tools
          } else if (!isDeepStrictEqual(result, reference)) {
            failures.push(`${variant.label}: repeated tools/list result differs`)
          }
        }
      },
    )

    // 3. Legacy RPC parameter and argument validation.
    await runCheck(
      {
        id: 'mcp-legacy-rpc-validation',
        name: 'Legacy tools/list and tools/call reject invalid params and arguments with exact RPC errors',
        severity: 'P1',
        area: 'mcp-tools',
        repro: rwCommand,
        expected:
          'Invalid params/arguments return -32602 with contract messages before execution and with zero network traffic',
        suspectedRootCause:
          'RPC parameter validation or tool argument parsing diverged from the protocol contract.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const cases = [
          {
            label: 'tools/list array params',
            method: 'tools/list',
            params: [],
            code: -32602,
            message: 'params must be an object',
          },
          {
            label: 'tools/list unexpected param',
            method: 'tools/list',
            params: { unknown: true },
            code: -32602,
            message: 'Unexpected parameter: unknown',
          },
          {
            label: 'tools/list non-object _meta',
            method: 'tools/list',
            params: { _meta: [] },
            code: -32602,
            message: '_meta must be an object',
          },
          {
            label: 'tools/list non-string cursor',
            method: 'tools/list',
            params: { cursor: 5 },
            code: -32602,
            message: 'cursor must be a string',
          },
          {
            label: 'tools/call missing params',
            method: 'tools/call',
            params: undefined,
            code: -32602,
            message: 'tools/call requires params',
          },
          {
            label: 'tools/call array params',
            method: 'tools/call',
            params: [],
            code: -32602,
            message: 'params must be an object',
          },
          {
            label: 'tools/call missing name',
            method: 'tools/call',
            params: {},
            code: -32602,
            message: 'tools/call requires a string name',
          },
          {
            label: 'tools/call non-string name',
            method: 'tools/call',
            params: { name: 5 },
            code: -32602,
            message: 'tools/call requires a string name',
          },
          {
            label: 'tools/call unexpected param',
            method: 'tools/call',
            params: { name: 'workspace_tree', extra: true },
            code: -32602,
            message: 'Unexpected parameter: extra',
          },
          {
            label: 'tools/call non-object _meta',
            method: 'tools/call',
            params: { name: 'workspace_tree', _meta: [] },
            code: -32602,
            message: '_meta must be an object',
          },
          {
            label: 'tools/call unknown tool',
            method: 'tools/call',
            params: { name: 'does_not_exist', arguments: {} },
            code: -32602,
            message: 'Unknown tool: does_not_exist',
          },
          {
            label: 'workspace_tree non-object arguments',
            method: 'tools/call',
            params: { name: 'workspace_tree', arguments: [] },
            code: -32602,
            message: 'Arguments for workspace_tree must be an object',
          },
          {
            label: 'workspace_tree extra argument',
            method: 'tools/call',
            params: { name: 'workspace_tree', arguments: { extra: true } },
            code: -32602,
            message: "Unexpected argument 'extra' for workspace_tree",
          },
          {
            label: 'request_get missing path',
            method: 'tools/call',
            params: { name: 'request_get', arguments: {} },
            code: -32602,
            message: "Missing required argument 'path' for request_get",
          },
          {
            label: 'request_get non-string path',
            method: 'tools/call',
            params: { name: 'request_get', arguments: { path: 5 } },
            code: -32602,
            message: "Argument 'path' for request_get must be a string",
          },
          {
            label: 'request_run non-string/null environment',
            method: 'tools/call',
            params: {
              name: 'request_run',
              arguments: { path: 'requests/ok.ferro.json', environment: 5 },
            },
            code: -32602,
            message: "Argument 'environment' for request_run must be a string or null",
          },
          {
            label: 'request_run non-object variables',
            method: 'tools/call',
            params: {
              name: 'request_run',
              arguments: { path: 'requests/ok.ferro.json', variables: [] },
            },
            code: -32602,
            message: "Argument 'variables' for request_run must be an object",
          },
          {
            label: 'request_run non-string variable value',
            method: 'tools/call',
            params: {
              name: 'request_run',
              arguments: { path: 'requests/ok.ferro.json', variables: { token: 5 } },
            },
            code: -32602,
            message: "Argument 'variables' for request_run must map strings to strings",
          },
        ]
        for (const entry of cases) {
          await requestError(
            rw,
            entry.method,
            entry.params,
            { code: entry.code, message: entry.message },
            failures,
            entry.label,
          )
        }
        expectNoNetworkRequest(activeServer, before, 'legacy RPC validation', failures)
      },
    )

    // 4. workspace_tree shape and determinism.
    await runCheck(
      {
        id: 'mcp-legacy-workspace-tree',
        name: 'workspace_tree returns the exact sorted, pruned, workspace-relative tree',
        severity: 'P1',
        area: 'mcp-inspection',
        repro: rwCommand,
        expected:
          'workspace_tree returns exact {schemaVersion,workspace,requestCount,nodes,truncated}, folders before requests sorted case-insensitively, request display names without .ferro.json and no absolute root',
        suspectedRootCause: 'Workspace tree traversal, ordering or node serialization changed.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const call = await callTool(rw, 'workspace_tree', {}, failures, 'workspace_tree')
        if (call) {
          if (call.wrapper.isError !== false) {
            failures.push('workspace_tree successful result must set isError=false')
          }
          if (!isDeepStrictEqual(call.payload, expectedTree)) {
            failures.push('workspace_tree structuredContent differs from the exact expected tree')
          }
          const text = JSON.stringify(call.result)
          if (text.includes(fixture.root) || text.includes(fixture.root.replace(/\\/g, '/'))) {
            failures.push('workspace_tree result exposed the absolute workspace root')
          }
        }
        expectNoNetworkRequest(activeServer, before, 'workspace_tree', failures)
      },
    )

    // 5. request_get sanitized views.
    await runCheck(
      {
        id: 'mcp-legacy-request-get-sanitization',
        name: 'request_get returns sanitized views without auth, header, body, userinfo or environment values',
        severity: 'P0',
        area: 'redaction',
        repro: rwCommand,
        expected:
          'request_get for safe and sensitive fixtures returns exact sanitized shapes, strips URL userinfo, and never returns literal or environment secrets/values',
        suspectedRootCause:
          'Inspection view serialization exposed a raw request value or missed URL userinfo sanitization.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const okCall = await callTool(
          rw,
          'request_get',
          { path: 'requests/ok.ferro.json' },
          failures,
          'request_get requests/ok.ferro.json',
        )
        if (okCall) {
          if (okCall.wrapper.isError !== false) {
            failures.push('request_get ok wrapper must set isError=false')
          }
          if (!isDeepStrictEqual(okCall.payload, expectedOkView)) {
            failures.push('request_get requests/ok.ferro.json differs from exact sanitized view')
          }
          const text = JSON.stringify(okCall.result)
          const scan = scanSecrets(text, reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `request_get ok result returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
          if (text.includes('api_token')) {
            failures.push('request_get ok result exposed the auth variable name/value reference')
          }
        }

        const sensitiveCall = await callTool(
          rw,
          'request_get',
          { path: fixture.sensitivePath },
          failures,
          'request_get inspect/sensitive.ferro.json',
        )
        if (sensitiveCall) {
          if (sensitiveCall.wrapper.isError !== false) {
            failures.push('request_get sensitive wrapper must set isError=false')
          }
          if (!isDeepStrictEqual(sensitiveCall.payload, expectedSensitiveView)) {
            failures.push('request_get sensitive view differs from exact sanitized view')
          }
          const text = JSON.stringify(sensitiveCall.result)
          const scan = scanSecrets(text, reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `request_get sensitive result returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
          if (text.includes('"inspect/sensitive.ferro.json"') === false) {
            failures.push('request_get sensitive result lost its workspace-relative path')
          }
        }
        expectNoNetworkRequest(activeServer, before, 'request_get inspection', failures)
      },
    )

    // 6. environments_list sanitization.
    await runCheck(
      {
        id: 'mcp-legacy-environments-sanitization',
        name: 'environments_list returns counts and tracked default without values or secrets',
        severity: 'P0',
        area: 'redaction',
        repro: rwCommand,
        expected:
          'environments_list returns exact schemaVersion, sorted environments with valueCount/secretCount and defaultEnvironment, and no environment values, keys or secrets',
        suspectedRootCause: 'Environment summary serialization returned raw environment entries.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const call = await callTool(rw, 'environments_list', {}, failures, 'environments_list')
        if (call) {
          if (call.wrapper.isError !== false) {
            failures.push('environments_list wrapper must set isError=false')
          }
          if (!isDeepStrictEqual(call.payload, expectedEnvironments)) {
            failures.push('environments_list payload differs from exact summary contract')
          }
          const text = JSON.stringify(call.result)
          const scan = scanSecrets(text, reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `environments_list returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
          for (const forbidden of [
            activeServer.url,
            FIXTURE_VALUES.mcpDefaultOverride,
            FIXTURE_VALUES.mcpExplicitOverride,
            FIXTURE_VALUES.mcpToolValue,
            'base_url',
            'override_value',
            'api_token',
          ]) {
            if (text.includes(forbidden)) {
              failures.push(`environments_list exposed forbidden environment content: ${forbidden}`)
            }
          }
        }
        expectNoNetworkRequest(activeServer, before, 'environments_list', failures)
      },
    )

    // 7. request_get tool errors remain structured and workspace-relative.
    await runCheck(
      {
        id: 'mcp-legacy-request-get-errors',
        name: 'request_get semantic errors are sanitized tool results with workspace-relative paths',
        severity: 'P1',
        area: 'mcp-inspection',
        repro: rwCommand,
        expected:
          'Missing, non-request, directory and absolute paths return isError=true ErrorReports with NOT_FOUND/PATH_NOT_ALLOWED, relative paths where applicable, and no absolute workspace root',
        suspectedRootCause:
          'Inspection error wrapping or path sanitization leaked absolute paths or bypassed tool-result semantics.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const missing = await callTool(
          rw,
          'request_get',
          { path: 'folder/nope.ferro.json' },
          failures,
          'request_get missing file',
        )
        expectToolError(
          missing,
          {
            code: 'NOT_FOUND',
            message: 'Workspace entry was not found',
            path: 'folder/nope.ferro.json',
          },
          failures,
          'request_get missing file',
        )
        const nonRequest = await callTool(
          rw,
          'request_get',
          { path: 'notes/mcp-note.txt' },
          failures,
          'request_get non-request file',
        )
        expectToolError(
          nonRequest,
          {
            code: 'PATH_NOT_ALLOWED',
            message: 'Only files ending in .ferro.json are request files',
            path: 'notes/mcp-note.txt',
          },
          failures,
          'request_get non-request file',
        )
        const directory = await callTool(
          rw,
          'request_get',
          { path: 'folder' },
          failures,
          'request_get directory',
        )
        expectToolError(
          directory,
          {
            code: 'PATH_NOT_ALLOWED',
            message: 'Request path must be a .ferro.json file',
            path: 'folder',
          },
          failures,
          'request_get directory',
        )
        const absolutePath = path.join(fixture.root, 'requests', 'ok.ferro.json')
        const absolute = await callTool(
          rw,
          'request_get',
          { path: absolutePath },
          failures,
          'request_get absolute path',
        )
        if (!absolute) {
          failures.push('request_get absolute path did not return a tool result')
        } else {
          if (absolute.wrapper.isError !== true) {
            failures.push('request_get absolute path must set isError=true')
          }
          if (!isObject(absolute.payload) || !isObject(absolute.payload.error)) {
            failures.push('request_get absolute path must return an ErrorReport')
          } else if (absolute.payload.error.code !== 'PATH_NOT_ALLOWED') {
            failures.push('request_get absolute path must return PATH_NOT_ALLOWED')
          }
          const text = JSON.stringify(absolute.result)
          if (
            text.includes(fixture.root) ||
            text.includes(fixture.root.replace(/\\/g, '/')) ||
            text.includes(absolutePath)
          ) {
            failures.push('request_get absolute-path error exposed the absolute workspace root')
          }
        }
        expectNoNetworkRequest(activeServer, before, 'request_get error cases', failures)
      },
    )

    // 8. request_run execution behavior, environments and variable overrides.
    await runCheck(
      {
        id: 'mcp-legacy-request-run-behavior',
        name: 'request_run executes guarded requests with default/explicit environments and variable overrides',
        severity: 'P1',
        area: 'mcp-request-run',
        repro: rwCommand,
        expected:
          'request_run returns schema-valid RunReports, uses default/explicit environments, applies variable overrides, logs missing-variable failures without network traffic and never runs ad-hoc targets',
        suspectedRootCause:
          'MCP request execution options, environment resolution or report wrapping diverged.',
      },
      async (failures) => {
        let before = activeServer.log.length
        const defaultCall = await callTool(
          rw,
          'request_run',
          { path: 'requests/ok.ferro.json' },
          failures,
          'request_run default environment',
        )
        if (defaultCall) {
          defaultRunResult = defaultCall.result
          checkRunReport(defaultCall.payload, failures, 'request_run default environment')
          if (defaultCall.wrapper.isError !== false) {
            failures.push('request_run default success must set isError=false')
          }
          if (
            !isObject(defaultCall.payload) ||
            defaultCall.payload.ok !== true ||
            defaultCall.payload.workspace !== MCP_WORKSPACE_NAME ||
            defaultCall.payload.environment !== 'default' ||
            !isDeepStrictEqual(defaultCall.payload.summary, {
              total: 1,
              succeeded: 1,
              failed: 0,
            })
          ) {
            failures.push('request_run default RunReport header/summary mismatch')
          }
          const item =
            isObject(defaultCall.payload) && Array.isArray(defaultCall.payload.results)
              ? defaultCall.payload.results[0]
              : null
          if (
            !isObject(item) ||
            item.path !== 'requests/ok.ferro.json' ||
            item.name !== 'ok' ||
            item.ok !== true ||
            !isObject(item.request) ||
            item.request.method !== 'GET' ||
            item.request.url !== `${activeServer.url}/echo/secret` ||
            !isObject(item.response) ||
            item.response.status !== 200
          ) {
            failures.push('request_run default result item or response status mismatch')
          }
          const entry = expectOneNetworkRequest(
            activeServer,
            before,
            'request_run default',
            failures,
          )
          if (entry) {
            if (
              entry.method !== 'GET' ||
              entry.path !== '/echo/secret' ||
              entry.authPresent !== true ||
              entry.authMatchesExpected !== false
            ) {
              failures.push('request_run default sent unexpected method/path/auth flags')
            }
          }
        }

        before = activeServer.log.length
        const explicitCall = await callTool(
          rw,
          'request_run',
          { path: 'requests/ok.ferro.json', environment: 'explicit' },
          failures,
          'request_run explicit environment',
        )
        if (explicitCall) {
          explicitRunResult = explicitCall.result
          checkRunReport(explicitCall.payload, failures, 'request_run explicit environment')
          if (explicitCall.wrapper.isError !== false) {
            failures.push('request_run explicit success must set isError=false')
          }
          if (
            !isObject(explicitCall.payload) ||
            explicitCall.payload.ok !== true ||
            explicitCall.payload.environment !== 'explicit'
          ) {
            failures.push('request_run explicit RunReport environment must equal explicit')
          }
          const entry = expectOneNetworkRequest(
            activeServer,
            before,
            'request_run explicit',
            failures,
          )
          if (
            entry &&
            (entry.method !== 'GET' ||
              entry.path !== '/echo/secret' ||
              entry.authPresent !== true ||
              entry.authMatchesExpected !== false)
          ) {
            failures.push('request_run explicit sent unexpected method/path/auth flags')
          }
        }

        const queryCases = [
          {
            label: 'request_run default query override',
            args: { path: 'folder/override.ferro.json' },
            environment: 'default',
            path: `/echo?value=${FIXTURE_VALUES.mcpDefaultOverride}`,
          },
          {
            label: 'request_run explicit query override',
            args: { path: 'folder/override.ferro.json', environment: 'explicit' },
            environment: 'explicit',
            path: `/echo?value=${FIXTURE_VALUES.mcpExplicitOverride}`,
          },
          {
            label: 'request_run variables query override',
            args: {
              path: 'folder/override.ferro.json',
              variables: { override_value: FIXTURE_VALUES.mcpToolValue },
            },
            environment: 'default',
            path: `/echo?value=${FIXTURE_VALUES.mcpToolValue}`,
          },
        ]
        for (const entry of queryCases) {
          before = activeServer.log.length
          const call = await callTool(rw, 'request_run', entry.args, failures, entry.label)
          if (call) {
            checkRunReport(call.payload, failures, entry.label)
            if (
              call.wrapper.isError !== false ||
              !isObject(call.payload) ||
              call.payload.ok !== true ||
              call.payload.environment !== entry.environment
            ) {
              failures.push(`${entry.label}: RunReport environment/success mismatch`)
            }
          }
          const request = expectOneNetworkRequest(activeServer, before, entry.label, failures)
          if (
            request &&
            (request.method !== 'GET' ||
              request.path !== entry.path ||
              request.authPresent !== false)
          ) {
            failures.push(
              `${entry.label}: request did not reach ${entry.path} with expected auth flags`,
            )
          }
        }

        before = activeServer.log.length
        const missingCall = await callTool(
          rw,
          'request_run',
          { path: 'folder/missing.ferro.json' },
          failures,
          'request_run missing variables',
        )
        if (missingCall) {
          checkRunReport(missingCall.payload, failures, 'request_run missing variables')
          if (missingCall.wrapper.isError !== true) {
            failures.push('request_run missing variables RunReport must set tool isError=true')
          }
          const item =
            isObject(missingCall.payload) && Array.isArray(missingCall.payload.results)
              ? missingCall.payload.results[0]
              : null
          const error = isObject(item) ? item.error : null
          if (
            !isObject(missingCall.payload) ||
            missingCall.payload.ok !== false ||
            !isDeepStrictEqual(missingCall.payload.summary, {
              total: 1,
              succeeded: 0,
              failed: 1,
            }) ||
            !isObject(item) ||
            item.path !== 'folder/missing.ferro.json' ||
            item.ok !== false ||
            !isObject(error) ||
            error.code !== 'INVALID_INPUT' ||
            error.message !== 'Missing environment variables' ||
            error.detail !== 'required_missing'
          ) {
            failures.push('request_run missing-variable failure RunReport shape mismatch')
          }
        }
        expectNoNetworkRequest(activeServer, before, 'request_run missing variables', failures)
      },
    )

    // 9. request_run guard, environment and semantic limit validation.
    await runCheck(
      {
        id: 'mcp-legacy-request-run-validation',
        name: 'request_run rejects invalid paths, environments and semantic variable limits without network',
        severity: 'P1',
        area: 'mcp-request-run',
        repro: rwCommand,
        expected:
          'Invalid request_run paths/environments/variables return isError ErrorReports with exact codes/messages/details and zero loopback traffic',
        suspectedRootCause:
          'request_run validation order or semantic limit enforcement is incomplete.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const missingPath = await callTool(
          rw,
          'request_run',
          { path: 'folder/nope.ferro.json' },
          failures,
          'request_run missing path',
        )
        expectToolError(
          missingPath,
          {
            code: 'NOT_FOUND',
            message: 'Workspace entry was not found',
            path: 'folder/nope.ferro.json',
          },
          failures,
          'request_run missing path',
        )
        const nonRequest = await callTool(
          rw,
          'request_run',
          { path: 'notes/mcp-note.txt' },
          failures,
          'request_run non-request path',
        )
        expectToolError(
          nonRequest,
          {
            code: 'PATH_NOT_ALLOWED',
            message: 'Only files ending in .ferro.json are request files',
            path: 'notes/mcp-note.txt',
          },
          failures,
          'request_run non-request path',
        )
        const missingEnvironment = await callTool(
          rw,
          'request_run',
          { path: 'requests/ok.ferro.json', environment: 'no-such-env' },
          failures,
          'request_run missing environment',
        )
        expectToolError(
          missingEnvironment,
          {
            code: 'NOT_FOUND',
            message: 'Environment was not found',
            path: `<workspace>${path.sep}.ferroapi${path.sep}environments${path.sep}no-such-env.json`,
          },
          failures,
          'request_run missing environment',
        )
        /** @type {Record<string, string>} */
        const manyVariables = {}
        for (let index = 0; index < 65; index += 1) {
          manyVariables[`v${index}`] = 'x'
        }
        const tooMany = await callTool(
          rw,
          'request_run',
          {
            path: 'requests/ok.ferro.json',
            variables: manyVariables,
          },
          failures,
          'request_run 65 variables',
        )
        expectToolError(
          tooMany,
          {
            code: 'INVALID_INPUT',
            message: 'At most 64 variable overrides are allowed',
          },
          failures,
          'request_run 65 variables',
        )
        const badName = await callTool(
          rw,
          'request_run',
          {
            path: 'requests/ok.ferro.json',
            variables: { '1bad': 'value' },
          },
          failures,
          'request_run invalid variable name',
        )
        expectToolError(
          badName,
          {
            code: 'INVALID_INPUT',
            message: 'Variable override names must match the template variable grammar',
            detail: '1bad',
          },
          failures,
          'request_run invalid variable name',
        )
        const oversized = await callTool(
          rw,
          'request_run',
          {
            path: 'requests/ok.ferro.json',
            variables: { token: 'x'.repeat(65_537) },
          },
          failures,
          'request_run oversized variable value',
        )
        expectToolError(
          oversized,
          {
            code: 'INVALID_INPUT',
            message: 'Variable override values must be 65536 bytes or smaller',
            detail: 'token',
          },
          failures,
          'request_run oversized variable value',
        )
        expectNoNetworkRequest(activeServer, before, 'request_run validation', failures)
      },
    )

    // 10. Secret override stays redacted in request_run output.
    await runCheck(
      {
        id: 'mcp-legacy-request-run-redaction',
        name: 'request_run redacts default, explicit and variable-overridden secrets in reports and echoed responses',
        severity: 'P0',
        area: 'redaction',
        repro: rwCommand,
        expected:
          'Every request_run report sets redacted=true, replaces echoed bearer tokens with [REDACTED], contains no fake secret value, including when variables override an existing secret',
        suspectedRootCause:
          'Headless response redaction omitted environment or overridden secret values before MCP serialization.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const overrideSecretCall = await callTool(
          rw,
          'request_run',
          {
            path: 'requests/ok.ferro.json',
            variables: { api_token: FAKE_SECRETS.mcpToolOverride },
          },
          failures,
          'request_run secret override',
        )
        if (overrideSecretCall) {
          overrideSecretRunResult = overrideSecretCall.result
          checkRunReport(overrideSecretCall.payload, failures, 'request_run secret override')
          if (
            overrideSecretCall.wrapper.isError !== false ||
            !isObject(overrideSecretCall.payload) ||
            overrideSecretCall.payload.ok !== true ||
            overrideSecretCall.payload.environment !== 'default'
          ) {
            failures.push(
              'request_run secret override RunReport must succeed in default environment',
            )
          }
        }
        const entry = expectOneNetworkRequest(
          activeServer,
          before,
          'request_run secret override',
          failures,
        )
        if (
          entry &&
          (entry.method !== 'GET' ||
            entry.path !== '/echo/secret' ||
            entry.authPresent !== true ||
            entry.authMatchesExpected !== true)
        ) {
          failures.push(
            'request_run secret override did not send the overridden secret to the server',
          )
        }

        const runs = [
          { label: 'default run', result: defaultRunResult },
          { label: 'explicit run', result: explicitRunResult },
          { label: 'secret override run', result: overrideSecretRunResult },
        ]
        for (const run of runs) {
          if (!run.result) {
            failures.push(`${run.label}: result unavailable for redaction validation`)
            continue
          }
          const payload = isObject(run.result) ? run.result.structuredContent : null
          const response =
            isObject(payload) && Array.isArray(payload.results) && isObject(payload.results[0])
              ? payload.results[0].response
              : null
          if (!isObject(response) || response.redacted !== true) {
            failures.push(`${run.label}: response.redacted must be true`)
          } else {
            if (headerValue(response, 'x-echo-secret') !== '[REDACTED]') {
              failures.push(`${run.label}: x-echo-secret header was not fully redacted`)
            }
            if (headerValue(response, 'x-echo-authorization') !== 'Bearer [REDACTED]') {
              failures.push(
                `${run.label}: x-echo-authorization header was not redacted to Bearer [REDACTED]`,
              )
            }
            if (
              !isObject(response.body) ||
              typeof response.body.preview !== 'string' ||
              !response.body.preview.includes('[REDACTED]')
            ) {
              failures.push(`${run.label}: echoed body preview does not contain [REDACTED]`)
            }
          }
          const text = JSON.stringify(run.result)
          const scan = scanSecrets(text, reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `${run.label}: result returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
        }
      },
    )

    // 11. Read-only mode hides and rejects request_run.
    clients.readonly = createMcpClient({
      ferroBin,
      workspaceRoot: fixture.root,
      label: 'readonly',
      reporter,
      readOnly: true,
    })
    const readonly = clients.readonly
    await runCheck(
      {
        id: 'mcp-readonly-tools',
        name: '--read-only hides request_run, rejects calling it and keeps inspection tools working',
        severity: 'P1',
        area: 'mcp-read-only',
        repro: readonly.command,
        expected:
          'Read-only legacy server lists workspace_tree, request_get, environments_list only; rejects request_run with -32602 Unknown tool and zero network; inspection payloads remain exact and sanitized',
        suspectedRootCause:
          'Read-only filtering did not remove request_run from definitions or the dispatcher.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const init = await requestResult(
          readonly,
          'initialize',
          legacyInitializeParams(MCP_LATEST_LEGACY_VERSION),
          failures,
          'readonly initialize',
        )
        if (!isObject(init) || init.protocolVersion !== MCP_LATEST_LEGACY_VERSION) {
          failures.push('readonly initialize did not negotiate the latest legacy revision')
        }
        readonly.notification('notifications/initialized')
        const list = await requestResult(
          readonly,
          'tools/list',
          {},
          failures,
          'readonly tools/list',
        )
        if (!isObject(list) || !exactKeys(list, ['tools'])) {
          failures.push('readonly tools/list result must contain only tools')
        } else {
          const definitions = validateToolDefinitions(list.tools, { readOnly: true })
          if (!definitions.ok) {
            failures.push(`readonly tools/list: ${definitions.errors.slice(0, 8).join('; ')}`)
          }
        }
        await requestError(
          readonly,
          'tools/call',
          { name: 'request_run', arguments: { path: 'requests/ok.ferro.json' } },
          { code: -32602, message: 'Unknown tool: request_run' },
          failures,
          'readonly request_run rejection',
        )

        const tree = await callTool(
          readonly,
          'workspace_tree',
          {},
          failures,
          'readonly workspace_tree',
        )
        if (!tree || !isDeepStrictEqual(tree.payload, expectedTree)) {
          failures.push('readonly workspace_tree payload differs from expected tree')
        }
        const get = await callTool(
          readonly,
          'request_get',
          { path: fixture.sensitivePath },
          failures,
          'readonly request_get sensitive',
        )
        if (!get || !isDeepStrictEqual(get.payload, expectedSensitiveView)) {
          failures.push('readonly request_get payload differs from expected sanitized view')
        } else {
          const scan = scanSecrets(JSON.stringify(get.result), reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `readonly request_get returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
        }
        const envs = await callTool(
          readonly,
          'environments_list',
          {},
          failures,
          'readonly environments_list',
        )
        if (!envs || !isDeepStrictEqual(envs.payload, expectedEnvironments)) {
          failures.push('readonly environments_list payload differs from expected summary')
        } else {
          const scan = scanSecrets(JSON.stringify(envs.result), reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `readonly environments_list returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
        }
        expectNoNetworkRequest(activeServer, before, 'read-only client', failures)
      },
    )

    // 12. Modern stateless discovery and metadata errors.
    clients.modern = createMcpClient({
      ferroBin,
      workspaceRoot: fixture.root,
      label: 'modern',
      reporter,
    })
    const modern = clients.modern
    await runCheck(
      {
        id: 'mcp-modern-discovery',
        name: 'Modern 2026-07-28 metadata selects stateless discovery/ping/tools-list complete results',
        severity: 'P1',
        area: 'mcp-modern',
        repro: modern.command,
        expected:
          'server/discover returns supportedVersions [2026-07-28], tools capability, instructions, resultType complete and serverInfo _meta; ping/tools/list are stateless; metadata errors and unsupported versions use exact codes/messages/data',
        suspectedRootCause:
          'Modern request detection, metadata validation or complete-result envelope construction changed.',
      },
      async (failures) => {
        await requestError(
          modern,
          'tools/list',
          undefined,
          { code: -32002, message: 'Server not initialized' },
          failures,
          'modern pre-init legacy tools/list',
        )
        const discover = await requestResult(
          modern,
          'server/discover',
          modernParams(),
          failures,
          'server/discover',
        )
        checkModernEnvelope(
          discover,
          ['supportedVersions', 'capabilities', 'instructions', 'resultType', '_meta'],
          serverVersion,
          failures,
          'server/discover',
        )
        if (isObject(discover)) {
          if (!isDeepStrictEqual(discover.supportedVersions, [MCP_PROTOCOL_VERSION])) {
            failures.push('server/discover supportedVersions must equal ["2026-07-28"]')
          }
          if (!isDeepStrictEqual(discover.capabilities, { tools: {} })) {
            failures.push('server/discover capabilities must equal {"tools":{}}')
          }
          if (discover.instructions !== MCP_SERVER_INSTRUCTIONS) {
            failures.push('server/discover instructions differ from contract')
          }
        }

        const ping = await requestResult(modern, 'ping', modernParams(), failures, 'modern ping')
        checkModernEnvelope(ping, ['resultType', '_meta'], serverVersion, failures, 'modern ping')

        const list = await requestResult(
          modern,
          'tools/list',
          modernParams(),
          failures,
          'modern tools/list',
        )
        checkModernEnvelope(
          list,
          ['tools', 'resultType', '_meta'],
          serverVersion,
          failures,
          'modern tools/list',
        )
        if (isObject(list)) {
          const definitions = validateToolDefinitions(list.tools, { readOnly: false })
          if (!definitions.ok) {
            failures.push(`modern tools/list: ${definitions.errors.slice(0, 8).join('; ')}`)
          }
          if (
            legacyToolsReference !== null &&
            !isDeepStrictEqual(list.tools, legacyToolsReference)
          ) {
            failures.push('modern tools/list definitions differ from legacy tools/list')
          }
        }

        await requestError(
          modern,
          'server/discover',
          { _meta: { [MCP_PROTOCOL_VERSION_KEY]: 20260728, [MCP_CLIENT_CAPABILITIES_KEY]: {} } },
          {
            code: -32602,
            message: `_meta field ${MCP_PROTOCOL_VERSION_KEY} must be a string`,
          },
          failures,
          'modern non-string protocolVersion',
        )
        await requestError(
          modern,
          'server/discover',
          { _meta: { [MCP_PROTOCOL_VERSION_KEY]: MCP_PROTOCOL_VERSION } },
          { code: -32602, message: `Missing _meta field: ${MCP_CLIENT_CAPABILITIES_KEY}` },
          failures,
          'modern missing clientCapabilities',
        )
        await requestError(
          modern,
          'server/discover',
          {
            _meta: {
              [MCP_PROTOCOL_VERSION_KEY]: MCP_PROTOCOL_VERSION,
              [MCP_CLIENT_CAPABILITIES_KEY]: [],
            },
          },
          {
            code: -32602,
            message: `_meta field ${MCP_CLIENT_CAPABILITIES_KEY} must be an object`,
          },
          failures,
          'modern non-object clientCapabilities',
        )
        await requestError(
          modern,
          'server/discover',
          {
            _meta: {
              [MCP_PROTOCOL_VERSION_KEY]: '1900-01-01',
              [MCP_CLIENT_CAPABILITIES_KEY]: {},
            },
          },
          {
            code: -32022,
            message: 'Unsupported protocol version',
            data: { supported: [MCP_PROTOCOL_VERSION], requested: '1900-01-01' },
          },
          failures,
          'modern unsupported protocolVersion',
        )
        await requestError(
          modern,
          'server/discover',
          modernParams({ extra: true }),
          { code: -32602, message: 'Unexpected parameter: extra' },
          failures,
          'modern server/discover extra param',
        )
        await requestError(
          modern,
          'tools/list',
          modernParams({ cursor: 5 }),
          { code: -32602, message: 'cursor must be a string' },
          failures,
          'modern tools/list non-string cursor',
        )
        await requestError(
          modern,
          'tools/call',
          modernParams({ arguments: {} }),
          { code: -32602, message: 'tools/call requires a string name' },
          failures,
          'modern tools/call missing name',
        )
        await requestError(
          modern,
          'tools/call',
          modernParams({ name: 'environments_list', arguments: {}, extra: true }),
          { code: -32602, message: 'Unexpected parameter: extra' },
          failures,
          'modern tools/call extra param',
        )
        await requestError(
          modern,
          'ping',
          [],
          { code: -32602, message: 'params must be an object' },
          failures,
          'modern ping non-object params',
        )
        await requestError(
          modern,
          'resources/list',
          modernParams(),
          { code: -32601, message: 'Method not found: resources/list' },
          failures,
          'modern unknown method',
        )
      },
    )

    // 13. Modern tool calls and semantic errors are complete result wrappers.
    await runCheck(
      {
        id: 'mcp-modern-tools',
        name: 'Modern tools/call wraps success and semantic errors in complete results and stays stateless',
        severity: 'P1',
        area: 'mcp-modern',
        repro: modern.command,
        expected:
          'Modern tools/call returns complete result wrappers with serverInfo _meta for success and ErrorReport results; sanitized environments payload matches; modern calls never initialize legacy state',
        suspectedRootCause: 'Modern tool result completion or stateless dispatch diverged.',
      },
      async (failures) => {
        const before = activeServer.log.length
        const envCall = await callTool(
          modern,
          'environments_list',
          {},
          failures,
          'modern environments_list',
          true,
        )
        if (envCall) {
          if (envCall.wrapper.isError !== false) {
            failures.push('modern environments_list must set isError=false')
          }
          if (envCall.result.resultType !== 'complete') {
            failures.push('modern environments_list resultType must equal complete')
          }
          checkModernMeta(envCall.result, serverVersion, failures, 'modern environments_list')
          if (!isDeepStrictEqual(envCall.payload, expectedEnvironments)) {
            failures.push('modern environments_list payload differs from exact summary')
          }
          const scan = scanSecrets(JSON.stringify(envCall.result), reporter.secrets)
          if (scan.leaked) {
            failures.push(
              `modern environments_list returned secret labels: ${scan.matchedSecretLabels.join(', ')}`,
            )
          }
        }

        const missing = await callTool(
          modern,
          'request_get',
          { path: 'folder/nope.ferro.json' },
          failures,
          'modern request_get missing file',
          true,
        )
        if (missing) {
          if (missing.result.resultType !== 'complete') {
            failures.push('modern request_get error resultType must equal complete')
          }
          checkModernMeta(missing.result, serverVersion, failures, 'modern request_get error')
        }
        expectToolError(
          missing,
          {
            code: 'NOT_FOUND',
            message: 'Workspace entry was not found',
            path: 'folder/nope.ferro.json',
          },
          failures,
          'modern request_get missing file',
        )

        await requestError(
          modern,
          'tools/list',
          undefined,
          { code: -32002, message: 'Server not initialized' },
          failures,
          'modern client stayed stateless (legacy tools/list still pre-init)',
        )
        expectNoNetworkRequest(activeServer, before, 'modern tools/call', failures)
      },
    )

    // 14. Latency samples across all required MCP methods/tools.
    const latencySpecs = [
      {
        key: 'tools_list',
        label: 'tools/list',
        id: 'mcp-latency-tools-list',
        sample: async () => {
          /** @type {string[]} */
          const errors = []
          const { response, result } = await rpcRequest(
            rw,
            'tools/list',
            {},
            errors,
            'latency tools/list',
          )
          if (isObject(result)) {
            const definitions = validateToolDefinitions(result.tools, { readOnly: false })
            if (!definitions.ok) {
              errors.push(...definitions.errors.slice(0, 4))
            }
          } else {
            errors.push('tools/list result missing')
          }
          return { durationMs: response.durationMs, errors }
        },
      },
      {
        key: 'workspace_tree',
        label: 'workspace_tree',
        id: 'mcp-latency-workspace-tree',
        sample: async () => {
          /** @type {string[]} */
          const errors = []
          const call = await callTool(rw, 'workspace_tree', {}, errors, 'latency workspace_tree')
          if (
            !call ||
            call.wrapper.isError !== false ||
            !isDeepStrictEqual(call.payload, expectedTree)
          ) {
            errors.push('workspace_tree latency call did not return expected payload')
          }
          return { durationMs: call?.durationMs ?? Number.NaN, errors }
        },
      },
      {
        key: 'request_get',
        label: 'request_get',
        id: 'mcp-latency-request-get',
        sample: async () => {
          /** @type {string[]} */
          const errors = []
          const call = await callTool(
            rw,
            'request_get',
            { path: 'requests/ok.ferro.json' },
            errors,
            'latency request_get',
          )
          if (
            !call ||
            call.wrapper.isError !== false ||
            !isDeepStrictEqual(call.payload, expectedOkView)
          ) {
            errors.push('request_get latency call did not return expected sanitized payload')
          }
          return { durationMs: call?.durationMs ?? Number.NaN, errors }
        },
      },
      {
        key: 'environments_list',
        label: 'environments_list',
        id: 'mcp-latency-environments-list',
        sample: async () => {
          /** @type {string[]} */
          const errors = []
          const call = await callTool(
            rw,
            'environments_list',
            {},
            errors,
            'latency environments_list',
          )
          if (
            !call ||
            call.wrapper.isError !== false ||
            !isDeepStrictEqual(call.payload, expectedEnvironments)
          ) {
            errors.push('environments_list latency call did not return expected payload')
          }
          return { durationMs: call?.durationMs ?? Number.NaN, errors }
        },
      },
      {
        key: 'request_run',
        label: 'request_run',
        id: 'mcp-latency-request-run',
        sample: async () => {
          /** @type {string[]} */
          const errors = []
          const call = await callTool(
            rw,
            'request_run',
            { path: 'requests/ok.ferro.json' },
            errors,
            'latency request_run',
          )
          if (call) {
            checkRunReport(call.payload, errors, 'latency request_run')
            if (
              call.wrapper.isError !== false ||
              !isObject(call.payload) ||
              call.payload.ok !== true ||
              call.payload.environment !== 'default'
            ) {
              errors.push('request_run latency call did not return a successful default RunReport')
            }
          }
          return { durationMs: call?.durationMs ?? Number.NaN, errors }
        },
      },
    ]
    for (const spec of latencySpecs) {
      await runCheck(
        {
          id: spec.id,
          name: `${spec.label} latency median is measured across ${options.runs} samples`,
          severity: 'P2',
          area: 'latency',
          repro: rwCommand,
          expected: `${options.runs} valid ${spec.label} JSON-RPC calls with finite durationMs values and a finite median`,
          suspectedRootCause: `${spec.label} did not complete validly for every latency sample.`,
        },
        async (failures) => {
          /** @type {Array<number | null>} */
          const samples = []
          for (let index = 0; index < options.runs; index += 1) {
            try {
              const sample = await spec.sample()
              samples.push(Number.isFinite(sample.durationMs) ? sample.durationMs : null)
              for (const error of sample.errors) {
                failures.push(`sample ${index + 1}: ${error}`)
              }
            } catch (error) {
              samples.push(null)
              failures.push(`sample ${index + 1}: ${errorText(error)}`)
            }
          }
          const latency = summarizeLatency(samples)
          latencyCategories[spec.key] = {
            label: spec.label,
            sampleCount: latency.sampleCount,
            finiteCount: latency.finiteCount,
            medianMs: latency.medianMs,
            minMs: latency.minMs,
            maxMs: latency.maxMs,
            samplesMs: latency.samplesMs,
            valid: failures.length === 0,
          }
          if (latency.sampleCount !== options.runs || latency.finiteCount !== options.runs) {
            failures.push(
              `expected ${options.runs} finite samples, got ${latency.finiteCount}/${latency.sampleCount}`,
            )
          }
          if (latency.sampleCount === 0 || latency.medianMs === null) {
            failures.push('latency median is not available')
          }
        },
      )
    }

    // 15. Formal stdio framing edge cases on a fresh process.
    clients.framing = createMcpClient({
      ferroBin,
      workspaceRoot: fixture.root,
      label: 'framing',
      reporter,
    })
    const framing = clients.framing
    await runCheck(
      {
        id: 'mcp-stdio-framing',
        name: 'MCP stdio framing tolerates blank lines/CRLF/notifications and rejects malformed or oversized lines while continuing',
        severity: 'P1',
        area: 'mcp-framing',
        repro: framing.command,
        expected:
          'Blank/whitespace lines ignored; CRLF line accepted; notifications silent; invalid JSON/UTF-8 -32700; invalid messages -32600 with contract messages; non-object params -32602; >1 MiB line discarded with -32600 then server continues; EOF exits 0',
        suspectedRootCause:
          'Line framing, UTF-8 decoding, JSON-RPC decoding or bounded line reader diverged.',
      },
      async (failures) => {
        const baseline = await requestResult(
          framing,
          'ping',
          undefined,
          failures,
          'framing baseline ping',
        )
        if (!isDeepStrictEqual(baseline, {})) {
          failures.push('framing baseline ping result must be exactly {}')
        }

        const crlfRequest = '{"jsonrpc":"2.0","id":"crlf-ping","method":"ping"}'
        const crlfMessage = await rawExchange(
          framing,
          Buffer.from(`${crlfRequest}\r\n`, 'utf8'),
          failures,
          'CRLF ping line',
        )
        const crlfResult = checkSuccessMessage(crlfMessage, 'crlf-ping', failures, 'CRLF ping line')
        if (!isDeepStrictEqual(crlfResult, {})) {
          failures.push('CRLF ping result must be exactly {}')
        }

        framing.writeRawBytes(
          Buffer.from('\n\r\n   \t\r\n', 'utf8'),
          'blank and whitespace-only lines',
        )
        const afterBlank = await requestResult(
          framing,
          'ping',
          {},
          failures,
          'ping after blank lines',
        )
        if (!isDeepStrictEqual(afterBlank, {})) {
          failures.push('ping after blank lines result must be exactly {}')
        }

        framing.notification('notifications/initialized', {})
        framing.notification('unknown/notification')
        const afterNotification = await requestResult(
          framing,
          'ping',
          {},
          failures,
          'ping after notifications',
        )
        if (!isDeepStrictEqual(afterNotification, {})) {
          failures.push('ping after notifications result must be exactly {}')
        }

        const invalidJson = await rawExchange(
          framing,
          rawLine('{broken'),
          failures,
          'invalid JSON line',
        )
        checkErrorResponse(
          invalidJson,
          { code: -32700, message: 'Invalid JSON', id: null },
          failures,
          'invalid JSON line',
        )

        const nonObject = await rawExchange(framing, rawLine('[]'), failures, 'array message')
        checkErrorResponse(
          nonObject,
          { code: -32600, message: 'Messages must be JSON objects', id: null },
          failures,
          'array message',
        )

        const badJsonrpc = await rawExchange(
          framing,
          rawLine(JSON.stringify({ jsonrpc: '1.0', id: 'bad-jsonrpc', method: 'ping' })),
          failures,
          'invalid jsonrpc version',
        )
        checkErrorResponse(
          badJsonrpc,
          {
            code: -32600,
            message: 'jsonrpc must be "2.0"',
            id: 'bad-jsonrpc',
          },
          failures,
          'invalid jsonrpc version',
        )

        const missingMethod = await rawExchange(
          framing,
          rawLine(JSON.stringify({ jsonrpc: '2.0', id: 'bad-method' })),
          failures,
          'missing method',
        )
        checkErrorResponse(
          missingMethod,
          {
            code: -32600,
            message: 'method must be a string',
            id: 'bad-method',
          },
          failures,
          'missing method',
        )

        const nonStringMethod = await rawExchange(
          framing,
          rawLine(JSON.stringify({ jsonrpc: '2.0', id: 'number-method', method: 5 })),
          failures,
          'non-string method',
        )
        checkErrorResponse(
          nonStringMethod,
          {
            code: -32600,
            message: 'method must be a string',
            id: 'number-method',
          },
          failures,
          'non-string method',
        )

        const invalidId = await rawExchange(
          framing,
          rawLine(JSON.stringify({ jsonrpc: '2.0', id: 1.5, method: 'ping' })),
          failures,
          'non-integer numeric id',
        )
        checkErrorResponse(
          invalidId,
          { code: -32600, message: 'id must be a string or integer', id: null },
          failures,
          'non-integer numeric id',
        )

        const arrayParams = await rawExchange(
          framing,
          rawLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 'bad-params',
              method: 'ping',
              params: [],
            }),
          ),
          failures,
          'array params',
        )
        checkErrorResponse(
          arrayParams,
          {
            code: -32602,
            message: 'params must be an object',
            id: 'bad-params',
          },
          failures,
          'array params',
        )

        const invalidUtf8 = await rawExchange(
          framing,
          Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]),
          failures,
          'invalid UTF-8 line',
        )
        checkErrorResponse(
          invalidUtf8,
          { code: -32700, message: 'Message is not valid UTF-8', id: null },
          failures,
          'invalid UTF-8 line',
        )

        const prefix = '{"jsonrpc":"2.0","id":99,"method":"ping","pad":"'
        const suffix = '"}'
        const filler =
          MCP_MAX_MESSAGE_BYTES + 1 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)
        if (filler <= 0) {
          failures.push('could not construct oversized framing line')
        } else {
          const oversized = Buffer.from(`${prefix}${'x'.repeat(filler)}${suffix}`, 'utf8')
          if (oversized.length !== MCP_MAX_MESSAGE_BYTES + 1) {
            failures.push('oversized framing line byte count is wrong')
          }
          const oversizedMessage = await rawExchange(
            framing,
            Buffer.concat([oversized, Buffer.from('\n', 'utf8')]),
            failures,
            'oversized line over 1 MiB',
          )
          checkErrorResponse(
            oversizedMessage,
            {
              code: -32600,
              message: 'Request exceeds the maximum message size',
              id: null,
            },
            failures,
            'oversized line over 1 MiB',
          )
          const afterOversize = await requestResult(
            framing,
            'ping',
            {},
            failures,
            'ping after oversized line',
          )
          if (!isDeepStrictEqual(afterOversize, {})) {
            failures.push('server did not continue cleanly after oversized line')
          }
        }
      },
    )

    // Close every child process cleanly and collect process/framing checks.
    for (const label of ['rw', 'modern', 'readonly', 'framing']) {
      const client = clients[label]
      if (!client) {
        closeErrors.push(`${label}: client was not created`)
        continue
      }
      try {
        clientResults[label] = await client.close()
      } catch (error) {
        closeErrors.push(`${label}: ${errorText(error)}`)
        try {
          await client.terminate()
        } catch {
          // The close failure is already recorded.
        }
      }
    }
    reporter.check({
      id: 'mcp-client-shutdown',
      name: 'All MCP client processes closed stdin and exited cleanly',
      pass: closeErrors.length === 0,
      severity: 'P1',
      area: 'mcp-lifecycle',
      repro: rwCommand,
      expected: 'rw, modern, readonly and framing processes all exit with code 0 after stdin EOF',
      actual: {
        closeErrors,
        exits: Object.fromEntries(
          Object.entries(clientResults).map(([label, result]) => [label, result.exit]),
        ),
      },
      evidence: { logs: Object.values(clientResults).map((result) => result.logPath) },
      suspectedRootCause: 'An MCP process failed to observe stdin EOF or exit cleanly.',
      reproducible: true,
    })

    // 16. Whole-workspace immutability and sentinels.
    const fixtureAfter = await hashDirectoryTree(fixture.root)
    const comparison = compareTreeHashes(fixtureBefore, fixtureAfter)
    const sentinelResult = await verifySentinelFiles(fixture.root, sentinels)
    await runCheck(
      {
        id: 'mcp-workspace-immutability',
        name: 'MCP inspection, read-only and request_run processes leave the entire workspace byte-identical',
        severity: 'P1',
        area: 'immutability',
        repro: rwCommand,
        expected:
          'Whole-tree SHA-256 and .ferroapi digest are identical before/after all MCP processes, .ferroapi exists unchanged, and both sentinel files remain unchanged',
        suspectedRootCause:
          'An MCP server process created or modified workspace files or .ferroapi metadata.',
      },
      async (failures) => {
        if (!comparison.unchanged) {
          failures.push('workspace tree SHA-256 changed across MCP runs')
        }
        if (!comparison.ferroapiUnchanged) {
          failures.push('.ferroapi digest/existence changed across MCP runs')
        }
        if (!fixtureBefore.ferroapiExists || !fixtureAfter.ferroapiExists) {
          failures.push('.ferroapi must exist before and after MCP runs')
        }
        if (!sentinelResult.ok) {
          failures.push('one or more sentinel files changed or disappeared')
        }
      },
    )

    // 17. Exact observed loopback request mix: validation/rejection never hits the network.
    /** @type {Record<string, number>} */
    const requestsByPath = {}
    for (const entry of activeServer.log) {
      requestsByPath[entry.path] = (requestsByPath[entry.path] || 0) + 1
    }
    const expectedSecretRequests = 3 + options.runs
    const expectedRequests = 6 + options.runs
    await runCheck(
      {
        id: 'mcp-network-contract',
        name: 'Loopback server observed only expected guarded request_run calls',
        severity: 'P1',
        area: 'mcp-request-run',
        repro: rwCommand,
        expected: `Exactly ${expectedRequests} GET requests: ${expectedSecretRequests} to /echo/secret (one carrying the matching overridden secret) and one each to the three variable override query URLs; no sensitive POST, missing-variable, invalid-environment, limit-error, read-only or modern tool traffic`,
        suspectedRootCause:
          'A rejected or read-only tool call reached the network, or a valid run used an unexpected target.',
      },
      async (failures) => {
        const expectedMix = {
          '/echo/secret': expectedSecretRequests,
          [`/echo?value=${FIXTURE_VALUES.mcpDefaultOverride}`]: 1,
          [`/echo?value=${FIXTURE_VALUES.mcpExplicitOverride}`]: 1,
          [`/echo?value=${FIXTURE_VALUES.mcpToolValue}`]: 1,
        }
        if (activeServer.log.length !== expectedRequests) {
          failures.push(
            `expected ${expectedRequests} total requests, observed ${activeServer.log.length}`,
          )
        }
        for (const [requestPath, count] of Object.entries(expectedMix)) {
          if (requestsByPath[requestPath] !== count) {
            failures.push(
              `expected ${count} request(s) to ${requestPath}, observed ${requestsByPath[requestPath] ?? 0}`,
            )
          }
        }
        for (const entry of activeServer.log) {
          if (entry.method !== 'GET') {
            failures.push(`unexpected ${entry.method} request to ${entry.path}`)
          }
          if (!Object.prototype.hasOwnProperty.call(expectedMix, entry.path)) {
            failures.push(`unexpected loopback request path: ${entry.path}`)
          }
          if (entry.path.startsWith('/echo?value=') && entry.authPresent !== false) {
            failures.push(`override query request unexpectedly carried auth: ${entry.path}`)
          }
        }
        const matching = activeServer.log.filter((entry) => entry.authMatchesExpected).length
        if (matching !== 1) {
          failures.push(
            `expected exactly 1 request carrying the overridden secret, observed ${matching}`,
          )
        }
      },
    )

    // 18. Final audit across all raw streams, protocol responses and masked logs.
    const auditsBeforeFinal = summarizeAudits(reporter.audits)
    reporter.check({
      id: 'mcp-all-secret-audits',
      name: 'All MCP stdout, stderr and persisted log audits are free of fake secrets',
      pass: auditsBeforeFinal.leakedAudits === 0,
      severity: 'P0',
      area: 'redaction',
      repro: rwCommand,
      expected:
        'Every raw stream/protocol response audit and persisted log audit reports leaked=false',
      actual: {
        totalAudits: auditsBeforeFinal.totalAudits,
        rawAudits: auditsBeforeFinal.rawAudits,
        logAudits: auditsBeforeFinal.logAudits,
        leakedAudits: auditsBeforeFinal.leakedAudits,
        leakedLabels: auditsBeforeFinal.leakedLabels,
        matchedSecretLabels: auditsBeforeFinal.matchedSecretLabels,
      },
      evidence: { logsDir, logs: reporter.logs },
      suspectedRootCause:
        'An MCP raw response or masked log exposed a configured fake secret value.',
      reproducible: true,
    })

    const finalAudits = summarizeAudits(reporter.audits)
    const ok = reporter.findings.length === 0 && !finalAudits.leaked
    const observedRequests = activeServer.log.length
    summary = {
      schemaVersion: 1,
      kind: KIND,
      ok,
      generatedAt: new Date().toISOString(),
      repoRoot,
      ferroBinary: ferroBin,
      runRoot,
      summaryPath,
      logsDir,
      samplesPerMethod: options.runs,
      counts: {
        checks: reporter.checks.length,
        passedChecks: reporter.checks.filter((entry) => entry.pass).length,
        failedChecks: reporter.checks.filter((entry) => !entry.pass).length,
        findings: reporter.findings.length,
        logs: reporter.logs.length,
        clients: Object.keys(clientResults).length,
      },
      server: {
        url: activeServer.url,
        host: activeServer.host,
        port: activeServer.port,
        loopbackOnly: true,
        requestLogEntries: observedRequests,
        expectedRequests,
        requestsByPath,
        authMatchesExpectedCount: activeServer.log.filter((entry) => entry.authMatchesExpected)
          .length,
        log: activeServer.log,
      },
      fixture: {
        workspaceRoot: fixture.root,
        workspaceName: MCP_WORKSPACE_NAME,
        totalRequests: fixture.totalRequests,
        requestPaths: fixture.requestPaths,
        sensitivePath: fixture.sensitivePath,
        sensitiveBodyBytes: fixture.sensitiveBodyBytes,
      },
      clients: clientResults,
      latency: {
        methodology:
          'wall-clock durationMs of one complete sequential JSON-RPC request/response exchange over MCP stdio, measured inside the client process',
        samplesPerMethod: options.runs,
        categories: latencyCategories,
      },
      immutability: {
        comparison,
        sentinelFiles: sentinelResult.files,
        ferroapiBefore: {
          exists: fixtureBefore.ferroapiExists,
          fileCount: fixtureBefore.ferroapiEntries.length,
          sha256: fixtureBefore.ferroapiSha256,
        },
        ferroapiAfter: {
          exists: fixtureAfter.ferroapiExists,
          fileCount: fixtureAfter.ferroapiEntries.length,
          sha256: fixtureAfter.ferroapiSha256,
        },
      },
      network: {
        observedRequests,
        expectedRequests,
        requestsByPath,
        authMatchesExpectedCount: activeServer.log.filter((entry) => entry.authMatchesExpected)
          .length,
      },
      redaction: {
        totalAudits: finalAudits.totalAudits,
        rawAudits: finalAudits.rawAudits,
        logAudits: finalAudits.logAudits,
        leakedAudits: finalAudits.leakedAudits,
        leakedLabels: finalAudits.leakedLabels,
        matchedSecretLabels: finalAudits.matchedSecretLabels,
        leaked: finalAudits.leaked,
        auditEntries: finalAudits.audits,
      },
      checks: reporter.checks,
      findings: reporter.findings,
      resultFiles: {
        summary: summaryPath,
        logs: reporter.logs.map((entry) => entry.path),
      },
      logs: reporter.logs,
      cleanup: {
        requested: options.cleanup,
        removed: false,
        runRoot,
      },
      limitations: [
        'Only loopback 127.0.0.1 fixtures and fake secrets are used; no external network calls are made by the harness.',
        'MCP request_run latency samples exercise the default environment against the local loopback echo endpoint.',
        'Framing coverage targets the documented line/UTF-8/oversized-line boundaries and doesn’t fuzz arbitrary byte streams.',
      ],
      errors: [],
    }
  } catch (error) {
    summary = {
      schemaVersion: 1,
      kind: KIND,
      ok: false,
      generatedAt: new Date().toISOString(),
      repoRoot,
      runRoot,
      summaryPath,
      logsDir,
      errors: [
        {
          message: errorText(error),
          stack: error instanceof Error ? maskSecrets(error.stack ?? '', secretEntries) : undefined,
        },
      ],
      redaction: {
        audits: reporter.audits,
      },
      checks: reporter.checks,
      findings: reporter.findings,
      logs: reporter.logs,
      cleanup: {
        requested: options.cleanup,
        removed: false,
        runRoot,
      },
    }
    process.stderr.write(`${errorText(error)}\n`)
    return 1
  } finally {
    for (const client of Object.values(clients)) {
      try {
        await client.terminate()
      } catch {
        // Best-effort cleanup must not hide the primary result/failure.
      }
    }
    if (server) {
      try {
        await server.close()
      } catch {
        // Closing a loopback fixture server must not hide the primary result/failure.
      }
    }
  }

  const hadErrors = Array.isArray(summary.errors) && summary.errors.length > 0
  /** @type {Record<string, any>} */
  const finalSummary = {
    ...summary,
    summaryPath,
    resultFiles: {
      summary: summaryPath,
      logs: reporter.logs.map((entry) => entry.path),
    },
    logs: reporter.logs,
    checks: reporter.checks,
    findings: reporter.findings,
    redaction: {
      ...summarizeAudits(reporter.audits),
      auditEntries: reporter.audits,
    },
    cleanup: {
      requested: options.cleanup,
      removed: false,
      runRoot,
    },
  }
  if (options.cleanup) {
    finalSummary.cleanup.removed = true
    await removeOwnedRunRoot(runRoot)
  } else {
    await writeFile(
      summaryPath,
      `${maskSecrets(JSON.stringify(finalSummary, null, 2), secretEntries)}\n`,
      'utf8',
    )
  }
  process.stdout.write(`${maskSecrets(JSON.stringify(finalSummary, null, 2), secretEntries)}\n`)
  if (options.cleanup) {
    process.stderr.write(`Removed harness-owned temp run root: ${runRoot}\n`)
  }
  return hadErrors || !finalSummary.ok ? 1 : 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    const text = errorText(error)
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: KIND,
          ok: false,
          error: {
            message: text,
            stack:
              error instanceof Error
                ? maskSecrets(error.stack ?? '', baseSecretEntries())
                : undefined,
          },
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = 1
  })
