// @ts-check
// Sequential MCP stdio client, protocol helpers and tool-definition checks
// used by the stress harness. Only built-in modules are imported.

import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'

/** Maximum accepted MCP input line, mirrored from the Rust protocol module. */
export const MCP_MAX_MESSAGE_BYTES = 1024 * 1024
/** The only modern stateless protocol revision supported by the server. */
export const MCP_PROTOCOL_VERSION = '2026-07-28'
/** Metadata key carrying the requested modern protocol revision. */
export const MCP_PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
/** Metadata key carrying modern client capabilities. */
export const MCP_CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities'
/** Metadata key carrying server information in modern results. */
export const MCP_SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo'
/** MCP server name exposed in legacy and modern server info. */
export const MCP_SERVER_NAME = 'ferro'
/** Instructions returned by initialize and server/discover. */
export const MCP_SERVER_INSTRUCTIONS =
  'Workspace paths are relative to the workspace root. Use the inspection tools before running a request; request_run sends real network traffic.'
/** Legacy initialization revisions in release order. */
export const MCP_LEGACY_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
/** Latest legacy revision returned as a fallback. */
export const MCP_LATEST_LEGACY_VERSION = '2025-11-25'
/** Full tool order for a read-write server. */
export const MCP_TOOL_NAMES = ['workspace_tree', 'request_get', 'environments_list', 'request_run']
/** Tool order exposed by `--read-only`. */
export const MCP_READ_ONLY_TOOL_NAMES = ['workspace_tree', 'request_get', 'environments_list']

/** Annotations shared by the three read-only tools. */
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}
/** Annotations for the network-executing tool. */
const RUN_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
}
/** Closed input schema shared by argument-free tools. */
const EMPTY_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}
/** Closed input schema for `request_get`. */
const REQUEST_GET_SCHEMA = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative path to a .ferro.json request file',
    },
  },
  required: ['path'],
  additionalProperties: false,
}
/** Closed input schema for `request_run`. */
const REQUEST_RUN_SCHEMA = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'Workspace-relative path to a .ferro.json request file',
    },
    environment: {
      type: ['string', 'null'],
      description: 'Environment name, or null/omitted to use the tracked default environment',
    },
    variables: {
      type: 'object',
      description:
        'Up to 64 variable overrides applied after environment values; each value is at most 64 KiB',
      maxProperties: 64,
      additionalProperties: { type: 'string' },
    },
  },
  required: ['path'],
  additionalProperties: false,
}

/** Expected tool definitions by name, in deterministic order. */
export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'workspace_tree',
    title: 'Workspace Tree',
    description:
      'List folders and request files in the workspace as a workspace-relative tree. Read-only.',
    inputSchema: EMPTY_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'request_get',
    title: 'Get Request',
    description:
      'Inspect one workspace request file in a sanitized form. Auth values, header values, body content and environment values are never returned.',
    inputSchema: REQUEST_GET_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'environments_list',
    title: 'List Environments',
    description:
      'List workspace environments with value counts and the tracked default environment. Environment values and secrets are never returned.',
    inputSchema: EMPTY_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'request_run',
    title: 'Run Request',
    description:
      'Run one workspace request file against its configured endpoint. Requests can perform external side effects and change remote state; host approval is expected before calling this tool. Arguments cannot define ad-hoc URLs or raw requests.',
    inputSchema: REQUEST_RUN_SCHEMA,
    annotations: RUN_ANNOTATIONS,
  },
]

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
function hasExactKeys(value, expected) {
  if (!isObject(value)) {
    return false
  }
  const actual = Object.keys(value).sort()
  const wanted = [...expected].sort()
  return actual.length === wanted.length && actual.every((entry, index) => entry === wanted[index])
}

/**
 * Build modern `_meta` fields, optionally overriding individual entries.
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any>}
 */
export function modernMeta(extra = {}) {
  return {
    [MCP_PROTOCOL_VERSION_KEY]: MCP_PROTOCOL_VERSION,
    [MCP_CLIENT_CAPABILITIES_KEY]: {},
    ...extra,
  }
}

/**
 * Build modern request params with valid `_meta` merged last.
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any>}
 */
export function modernParams(extra = {}) {
  return { ...extra, _meta: modernMeta() }
}

/**
 * Build the legacy initialize params used by the lifecycle checks.
 * @param {string} protocolVersion
 * @returns {Record<string, any>}
 */
export function legacyInitializeParams(protocolVersion) {
  return {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'ferro-stress-harness', version: '1.0.0' },
  }
}

/**
 * Check a serverInfo object as emitted by initialize and modern envelopes.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidServerInfo(value) {
  return (
    hasExactKeys(value, ['name', 'version']) &&
    /** @type {Record<string, any>} */ (value).name === MCP_SERVER_NAME &&
    typeof (/** @type {Record<string, any>} */ (value).version) === 'string' &&
    /** @type {Record<string, any>} */ (value).version.length > 0
  )
}

/**
 * Validate a `tools/list` payload's tool array and deterministic definitions.
 * @param {unknown} tools
 * @param {{ readOnly?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[], names: string[] }}
 */
export function validateToolDefinitions(tools, options = {}) {
  const readOnly = options.readOnly === true
  const expectedNames = readOnly ? MCP_READ_ONLY_TOOL_NAMES : MCP_TOOL_NAMES
  /** @type {string[]} */
  const errors = []
  /** @type {string[]} */
  const names = []
  if (!Array.isArray(tools)) {
    return { ok: false, errors: ['tools must be an array'], names }
  }
  if (tools.length !== expectedNames.length) {
    errors.push(`tools must contain ${expectedNames.length} entries, got ${tools.length}`)
  }
  tools.forEach((tool, index) => {
    if (!isObject(tool)) {
      errors.push(`tools[${index}] must be an object`)
      return
    }
    if (typeof tool.name === 'string') {
      names.push(tool.name)
    } else {
      errors.push(`tools[${index}].name must be a string`)
    }
    const expected = MCP_TOOL_DEFINITIONS.find((entry) => entry.name === tool.name)
    if (!expected) {
      errors.push(`tools[${index}] has unexpected tool name ${JSON.stringify(tool.name)}`)
      return
    }
    if (!hasExactKeys(tool, Object.keys(expected))) {
      errors.push(
        `tools[${index}] must have exactly name, title, description, inputSchema, annotations`,
      )
    }
    if (!isDeepStrictEqual(tool.title, expected.title)) {
      errors.push(`tools[${index}] title differs from contract`)
    }
    if (!isDeepStrictEqual(tool.description, expected.description)) {
      errors.push(`tools[${index}] description differs from contract`)
    }
    if (!isDeepStrictEqual(tool.inputSchema, expected.inputSchema)) {
      errors.push(`tools[${index}] inputSchema differs from closed contract`)
    }
    if (!isDeepStrictEqual(tool.annotations, expected.annotations)) {
      errors.push(`tools[${index}] annotations differ from contract`)
    }
  })
  if (!isDeepStrictEqual(names, expectedNames)) {
    errors.push(`tool order must be ${expectedNames.join(', ')}, got ${names.join(', ')}`)
  }
  return { ok: errors.length === 0, errors, names }
}

/**
 * Validate a `tools/call` result wrapper and its embedded JSON text.
 * @param {unknown} result
 * @param {{ modern?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[], payload: any, isError: boolean, text: string | null }}
 */
export function validateToolCallResult(result, options = {}) {
  const modern = options.modern === true
  /** @type {string[]} */
  const errors = []
  if (!isObject(result)) {
    return {
      ok: false,
      errors: ['result must be an object'],
      payload: null,
      isError: false,
      text: null,
    }
  }
  const expectedKeys = ['content', 'structuredContent', 'isError']
  if (modern) {
    expectedKeys.push('resultType', '_meta')
  }
  if (!hasExactKeys(result, expectedKeys)) {
    errors.push(
      `result keys must be exactly ${expectedKeys.join(', ')} for ${modern ? 'modern' : 'legacy'} results`,
    )
  }
  if (modern) {
    if (result.resultType !== 'complete') {
      errors.push('modern tool result must set resultType to "complete"')
    }
    if (
      !isObject(result._meta) ||
      !hasExactKeys(result._meta, [MCP_SERVER_INFO_KEY]) ||
      !isValidServerInfo(result._meta[MCP_SERVER_INFO_KEY])
    ) {
      errors.push('modern tool result must carry serverInfo in _meta')
    }
  }
  if (!Array.isArray(result.content) || result.content.length !== 1) {
    errors.push('result.content must contain exactly one text block')
  } else {
    const block = result.content[0]
    if (!hasExactKeys(block, ['type', 'text']) || block.type !== 'text') {
      errors.push('result.content[0] must be a text block with only type and text')
    }
    if (typeof block.text !== 'string') {
      errors.push('result.content[0].text must be a string')
      return { ok: false, errors, payload: null, isError: Boolean(result.isError), text: null }
    }
    if (typeof result.isError !== 'boolean') {
      errors.push('result.isError must be a boolean')
    }
    let parsed = null
    let parsedOk = false
    try {
      parsed = JSON.parse(block.text)
      parsedOk = true
    } catch {
      errors.push('result.content[0].text must contain one JSON document')
    }
    if (!('structuredContent' in result)) {
      errors.push('result must include structuredContent')
    } else if (parsedOk && !isDeepStrictEqual(parsed, result.structuredContent)) {
      errors.push('result.content[0].text must equal structuredContent')
    }
    return {
      ok: errors.length === 0,
      errors,
      payload: result.structuredContent,
      isError: result.isError === true,
      text: block.text,
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    payload: result.structuredContent,
    isError: result.isError === true,
    text: null,
  }
}

/**
 * @typedef {Object} McpLineRecord
 * @property {string} raw Raw line without the terminating LF.
 * @property {boolean} hasCR
 * @property {boolean} parsedOk
 * @property {any} parsed
 * @property {number} receivedAt
 */

/**
 * @typedef {Object} McpInboxEntry
 * @property {string} rawLine
 * @property {any} message
 * @property {boolean} parsedOk
 * @property {number} receivedAt
 */

/**
 * @typedef {Object} McpWaiter
 * @property {(entry: McpInboxEntry) => void} resolve
 * @property {(error: Error) => void} reject
 */

/**
 * @typedef {Object} McpRequestResult
 * @property {number | string} id
 * @property {string} method
 * @property {string} line
 * @property {McpInboxEntry} entry
 * @property {any} message
 * @property {number} durationMs
 */

/**
 * @typedef {Object} McpExitInfo
 * @property {number | null} code
 * @property {string | null} signal
 * @property {number} durationMs
 * @property {string | null} spawnError
 */

/**
 * Spawn a sequential MCP stdio process and expose promise-based helpers.
 * Every request must await its response before the next write.
 * @param {{
 *   ferroBin: string,
 *   workspaceRoot: string,
 *   label: string,
 *   reporter: ReturnType<typeof import('./report.mjs').createReporter>,
 *   readOnly?: boolean,
 *   cwd?: string,
 *   requestTimeoutMs?: number,
 *   exitTimeoutMs?: number,
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function createMcpClient(options) {
  const safeLabel = options.label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (safeLabel.length === 0) {
    throw new Error('MCP client label must contain a safe character')
  }
  const args = ['mcp', '--workspace', options.workspaceRoot]
  if (options.readOnly === true) {
    args.push('--read-only')
  }
  const command = ['ferro', ...args]
    .map((arg) => (/[\s"]/u.test(arg) ? JSON.stringify(arg) : arg))
    .join(' ')
  const requestTimeoutMs = options.requestTimeoutMs ?? 20_000
  const exitTimeoutMs = options.exitTimeoutMs ?? 10_000
  const startedAt = Date.now()

  const child = spawn(options.ferroBin, args, {
    cwd: options.cwd ?? options.workspaceRoot,
    env: { ...(options.env ?? process.env), NO_COLOR: '1' },
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  /** @type {McpLineRecord[]} */
  const lineRecords = []
  /** @type {McpInboxEntry[]} */
  const inbox = []
  /** @type {McpWaiter[]} */
  const waiters = []
  /** @type {string[]} */
  const transcript = []
  /** @type {Error[]} */
  const streamErrors = []
  let stdoutAll = ''
  let stdoutPending = ''
  let stderrAll = ''
  let stdoutBytes = 0
  let stderrBytes = 0
  let nextId = 1
  let sentLineCount = 0
  let receivedLineCount = 0
  let closed = false
  let exited = false
  let killedByHarness = false
  /** @type {McpExitInfo | null} */
  let exitInfo = null
  /** @type {Promise<McpExitInfo> | null} */
  let exitPromise = null
  /** @type {Promise<any> | null} */
  let closePromise = null
  /** @type {NodeJS.Timeout | null} */
  let exitTimeoutHandle = null

  /**
   * Push one parsed stdout line into the inbox or wake the first waiter.
   * @param {McpInboxEntry} entry
   */
  const pushEntry = (entry) => {
    const waiter = waiters.shift()
    if (waiter) {
      waiter.resolve(entry)
    } else {
      inbox.push(entry)
    }
  }

  /**
   * Handle one complete stdout line.
   * @param {string} rawLine
   */
  const handleLine = (rawLine) => {
    const receivedAt = Date.now()
    receivedLineCount += 1
    transcript.push(`<<< ${rawLine}`)
    /** @type {any} */
    let parsed = null
    let parsedOk = false
    try {
      parsed = JSON.parse(rawLine)
      parsedOk = true
    } catch {
      parsedOk = false
    }
    lineRecords.push({ raw: rawLine, hasCR: rawLine.includes('\r'), parsedOk, parsed, receivedAt })
    pushEntry({ rawLine, message: parsed, parsedOk, receivedAt })
  }

  /** @param {string} text */
  const consumeText = (text) => {
    stdoutPending += text
    while (true) {
      const newline = stdoutPending.indexOf('\n')
      if (newline < 0) {
        break
      }
      const rawLine = stdoutPending.slice(0, newline)
      stdoutPending = stdoutPending.slice(newline + 1)
      handleLine(rawLine)
    }
  }

  /** @param {{ code: number | null, signal: string | null, durationMs: number, spawnError: string | null }} info */
  const resolveExit = (info) => {
    if (exited) {
      return
    }
    exited = true
    exitInfo = info
    if (exitTimeoutHandle) {
      clearTimeout(exitTimeoutHandle)
      exitTimeoutHandle = null
    }
    const pendingWaiters = waiters.splice(0, waiters.length)
    for (const waiter of pendingWaiters) {
      waiter.reject(
        new Error(
          `MCP process ${safeLabel} exited (code ${info.code}, signal ${info.signal}) before responding`,
        ),
      )
    }
  }

  exitPromise = new Promise((resolve) => {
    let settled = false
    /**
     * @param {number | null} code
     * @param {string | null} signal
     * @param {string | null} spawnError
     */
    const finish = (code, signal, spawnError) => {
      if (settled) {
        return
      }
      settled = true
      const info = {
        code,
        signal,
        durationMs: Date.now() - startedAt,
        spawnError,
      }
      resolveExit(info)
      resolve(info)
    }
    child.on('error', (error) => {
      finish(null, null, error instanceof Error ? error.message : String(error))
    })
    child.on('close', (code, signal) => {
      finish(code, signal, null)
    })
  })

  child.stdout?.on('data', (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    stdoutBytes += buffer.length
    const text = buffer.toString('utf8')
    stdoutAll += text
    consumeText(text)
  })
  child.stdout?.on('error', (error) => {
    streamErrors.push(error instanceof Error ? error : new Error(String(error)))
  })
  child.stderr?.on('data', (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    stderrBytes += buffer.length
    stderrAll += buffer.toString('utf8')
  })
  child.stderr?.on('error', (error) => {
    streamErrors.push(error instanceof Error ? error : new Error(String(error)))
  })
  child.stdin?.on('error', (error) => {
    // Ignore EPIPE when the child exits before the harness closes stdin.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EPIPE') {
      streamErrors.push(error instanceof Error ? error : new Error(String(error)))
    }
  })

  /**
   * Wait for the next stdout message, rejecting on timeout.
   * @param {number} timeoutMs
   * @returns {Promise<McpInboxEntry>}
   */
  const nextEntry = (timeoutMs) => {
    if (inbox.length > 0) {
      return Promise.resolve(/** @type {McpInboxEntry} */ (inbox.shift()))
    }
    return new Promise((resolve, reject) => {
      /** @type {NodeJS.Timeout | null} */
      let timer = null
      /** @type {McpWaiter} */
      const waiter = {
        resolve: (entry) => {
          if (timer) {
            clearTimeout(timer)
          }
          resolve(entry)
        },
        reject: (error) => {
          if (timer) {
            clearTimeout(timer)
          }
          reject(error)
        },
      }
      timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) {
          waiters.splice(index, 1)
        }
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for MCP output (${safeLabel})`))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }

  /**
   * Write raw bytes to stdin without adding a newline.
   * @param {Buffer} bytes
   * @param {string} description
   */
  const writeRawBytes = (bytes, description) => {
    if (closed) {
      throw new Error(`MCP client ${safeLabel} is already closed`)
    }
    transcript.push(`>>> ${description} (${bytes.length} bytes)`)
    child.stdin?.write(bytes)
  }

  /**
   * Write one already-encoded line plus LF.
   * @param {string} text
   * @returns {string}
   */
  const writeRawLine = (text) => {
    if (closed) {
      throw new Error(`MCP client ${safeLabel} is already closed`)
    }
    const line = String(text)
    transcript.push(`>>> ${line}`)
    child.stdin?.write(`${line}\n`, 'utf8')
    sentLineCount += 1
    return line
  }

  /**
   * Send one JSON-RPC request and await its response.
   * @param {string} method
   * @param {any} [params]
   * @param {{ id?: number | string, timeoutMs?: number }} [requestOptions]
   * @returns {Promise<McpRequestResult>}
   */
  const request = async (method, params, requestOptions = {}) => {
    const id = requestOptions.id ?? nextId++
    /** @type {Record<string, any>} */
    const message = { jsonrpc: '2.0', id, method }
    if (params !== undefined) {
      message.params = params
    }
    const line = writeRawLine(JSON.stringify(message))
    const started = performance.now()
    const entry = await nextEntry(requestOptions.timeoutMs ?? requestTimeoutMs)
    const durationMs = performance.now() - started
    return { id, method, line, entry, message: entry.message, durationMs }
  }

  /**
   * Send one JSON-RPC notification (no id) and do not wait for output.
   * @param {string} method
   * @param {any} [params]
   * @returns {string}
   */
  const notification = (method, params) => {
    /** @type {Record<string, any>} */
    const message = { jsonrpc: '2.0', method }
    if (params !== undefined) {
      message.params = params
    }
    return writeRawLine(JSON.stringify(message))
  }

  /**
   * Wait briefly and report whether any output arrived for a notification.
   * @param {number} [waitMs]
   * @returns {Promise<{ received: boolean, entry: McpInboxEntry | null }>}
   */
  const expectNoResponse = async (waitMs = 200) => {
    try {
      const entry = await nextEntry(waitMs)
      return { received: true, entry }
    } catch {
      return { received: false, entry: null }
    }
  }

  /**
   * Close stdin and wait for the process to exit.
   * @param {number} [timeoutMs]
   * @returns {Promise<McpExitInfo>}
   */
  const waitForExit = async (timeoutMs = exitTimeoutMs) => {
    if (exitInfo) {
      return exitInfo
    }
    if (!exitPromise) {
      throw new Error(`MCP client ${safeLabel} has no exit promise`)
    }
    const exit = exitPromise
    const timeout = new Promise((resolve) => {
      exitTimeoutHandle = setTimeout(() => {
        resolve(null)
      }, timeoutMs)
    })
    const winner = await Promise.race([exit, timeout])
    if (winner === null) {
      killedByHarness = true
      if (!exited) {
        child.kill()
      }
      const afterKill = await Promise.race([
        exit,
        new Promise((resolve) => {
          setTimeout(() => resolve(null), 2000)
        }),
      ])
      if (afterKill !== null) {
        return /** @type {McpExitInfo} */ (afterKill)
      }
      throw new Error(`MCP process ${safeLabel} did not exit after stdin EOF`)
    }
    return /** @type {McpExitInfo} */ (winner)
  }

  /**
   * Close stdin, audit captured streams, persist the transcript log and record
   * the standard process, framing and secret checks.
   * @returns {Promise<Record<string, any>>}
   */
  const close = async () => {
    if (closePromise) {
      return closePromise
    }
    closePromise = (async () => {
      if (!closed) {
        closed = true
        child.stdin?.end()
      }
      const info = await waitForExit()
      // Allow close handlers to flush remaining stdout data.
      await new Promise((resolve) => setTimeout(resolve, 10))
      const framing = summarizeFraming()
      const stdoutAudit = options.reporter.auditText(`mcp-stdout:${safeLabel}`, stdoutAll)
      const stderrAudit = options.reporter.auditText(`mcp-stderr:${safeLabel}`, stderrAll)
      const logPath = await options.reporter.writeLog(`mcp-${safeLabel}`, buildTranscript(info))
      options.reporter.check({
        id: `mcp-${safeLabel}-exit`,
        name: `MCP process ${safeLabel} exits with code 0 after stdin EOF`,
        pass:
          info.code === 0 && info.signal === null && info.spawnError === null && !killedByHarness,
        severity: 'P1',
        area: 'mcp-lifecycle',
        repro: command,
        expected: 'MCP server exits cleanly with code 0 and no signal after stdin reaches EOF',
        actual: { ...info, killedByHarness, streamErrors: streamErrors.length },
        evidence: { logPath, stdoutBytes, stderrBytes, lineCount: framing.lineCount },
        suspectedRootCause: 'MCP stdio loop failed to treat EOF as a clean shutdown.',
        reproducible: true,
      })
      options.reporter.check({
        id: `mcp-${safeLabel}-output-secrets`,
        name: `MCP output for ${safeLabel} contains no fake secrets`,
        pass: !stdoutAudit.leaked && !stderrAudit.leaked,
        severity: 'P0',
        area: 'redaction',
        repro: command,
        expected: 'MCP stdout and stderr never expose configured fake secret values',
        actual: {
          stdoutLeaked: stdoutAudit.leaked,
          stderrLeaked: stderrAudit.leaked,
          matchedSecretLabels: [
            ...new Set([...stdoutAudit.matchedSecretLabels, ...stderrAudit.matchedSecretLabels]),
          ].sort(),
        },
        evidence: { logPath, stdoutBytes, stderrBytes },
        suspectedRootCause: 'An MCP inspection or execution result returned raw secret material.',
        reproducible: true,
      })
      options.reporter.check({
        id: `mcp-${safeLabel}-framing`,
        name: `MCP stdout framing for ${safeLabel} is compact LF-terminated JSON lines`,
        pass:
          framing.blankLines === 0 &&
          framing.crLines === 0 &&
          framing.compactMismatches === 0 &&
          framing.parseFailures === 0 &&
          framing.unterminatedTailBytes === 0 &&
          framing.trailingNewline,
        severity: 'P2',
        area: 'mcp-framing',
        repro: command,
        expected:
          'Every MCP stdout line is compact single-line JSON terminated by LF, with no blank lines, CR bytes or trailing bytes',
        actual: framing,
        evidence: { logPath, lineCount: framing.lineCount, stdoutBytes },
        suspectedRootCause: 'MCP encoder emitted a non-compact or non-LF framed message.',
        reproducible: true,
      })
      options.reporter.check({
        id: `mcp-${safeLabel}-unexpected-output`,
        name: `MCP client ${safeLabel} consumed every server output`,
        pass: inbox.length === 0 && waiters.length === 0,
        severity: 'P1',
        area: 'mcp-framing',
        repro: command,
        expected: 'Notifications produce no output and every request receives exactly one response',
        actual: { leftoverInbox: inbox.length, pendingWaiters: waiters.length },
        evidence: { logPath, lineCount: framing.lineCount },
        suspectedRootCause: 'A notification was answered or a request produced extra output.',
        reproducible: true,
      })
      return {
        label: safeLabel,
        command,
        args,
        exit: info,
        framing,
        stdoutBytes,
        stderrBytes,
        stdoutLeaked: stdoutAudit.leaked,
        stderrLeaked: stderrAudit.leaked,
        logPath,
        sentLineCount,
        receivedLineCount,
      }
    })()
    return closePromise
  }

  /**
   * Build the transcript written to the masked log.
   * @param {McpExitInfo} info
   * @returns {string}
   */
  const buildTranscript = (info) => {
    const lines = [
      `$ ${command}`,
      `exitCode: ${info.code}`,
      `signal: ${info.signal}`,
      `durationMs: ${info.durationMs}`,
      `spawnError: ${info.spawnError ?? ''}`,
      `------ protocol ------`,
      ...transcript,
      `------ stderr ------`,
      stderrAll,
      '',
    ]
    return lines.join('\n')
  }

  /** @returns {Record<string, any>} */
  const summarizeFraming = () => {
    const blankLines = lineRecords.filter((entry) => entry.raw.trim().length === 0).length
    const crLines = lineRecords.filter((entry) => entry.hasCR).length
    const parseFailures = lineRecords.filter((entry) => !entry.parsedOk).length
    const compactMismatches = lineRecords.filter(
      (entry) => entry.parsedOk && entry.raw !== JSON.stringify(entry.parsed),
    ).length
    const unterminatedTailBytes = Buffer.byteLength(stdoutPending, 'utf8')
    const trailingNewline = stdoutBytes === 0 || stdoutAll.endsWith('\n')
    return {
      lineCount: lineRecords.length,
      blankLines,
      crLines,
      parseFailures,
      compactMismatches,
      unterminatedTailBytes,
      trailingNewline,
      stdoutBytes,
      stderrBytes,
    }
  }

  /**
   * Force-kill the process if a harness bug left it running.
   * @returns {Promise<void>}
   */
  const terminate = async () => {
    if (!exitInfo) {
      killedByHarness = true
      child.kill()
      await exitPromise
    }
  }

  return {
    label: safeLabel,
    command,
    args,
    writeRawBytes,
    writeRawLine,
    request,
    notification,
    expectNoResponse,
    close,
    terminate,
    get nextId() {
      return nextId
    },
    allocateId() {
      return nextId++
    },
  }
}
