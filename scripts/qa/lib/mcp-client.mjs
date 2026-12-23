// @ts-check
// Minimal newline-delimited JSON-RPC 2.0 client for `ferro mcp` stdio.
// Keeps the raw line for each response so redaction tests can inspect bytes.

import { spawn } from 'node:child_process'

export const MCP_PROTOCOL_VERSION = '2025-11-25'

/**
 * @typedef {Object} McpResponse
 * @property {Record<string, any>} message
 * @property {string} raw
 */

/**
 * @param {string} exe
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 */
export async function spawnMcp(exe, args, options = {}) {
  const child = spawn(exe, args, {
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const timeoutMs = options.timeoutMs ?? 15_000

  /** @type {string[]} */
  const lines = []
  /** @type {Map<number, (response: McpResponse) => void>} */
  const waiting = new Map()
  /** @type {((error: Error) => void)[]} */
  const waiters = []
  let buffer = ''
  let stderr = ''
  let nextId = 1
  let exited = false
  let exitCode = null

  /**
   * @param {Error} error
   */
  function failAll(error) {
    for (const resolve of waiting.values()) {
      resolve({ message: { error: { message: error.message } }, raw: '' })
    }
    waiting.clear()
    for (const reject of waiters.splice(0)) {
      reject(error)
    }
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)
      if (line.length > 0) {
        lines.push(line)
        try {
          const message = JSON.parse(line)
          if (typeof message.id === 'number' && waiting.has(message.id)) {
            const resolve = waiting.get(message.id)
            waiting.delete(message.id)
            resolve?.({ message, raw: line })
          }
        } catch {
          // Malformed output is captured in lines for assertions.
        }
      }
      newline = buffer.indexOf('\n')
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  child.on('error', (error) => {
    exited = true
    failAll(error instanceof Error ? error : new Error(String(error)))
  })
  child.on('exit', (code) => {
    exited = true
    exitCode = code
    failAll(new Error(`ferro mcp exited with code ${code}; stderr: ${stderr}`))
  })

  /**
   * @param {string} method
   * @param {unknown} [params]
   * @returns {Promise<McpResponse>}
   */
  function request(method, params) {
    if (exited) {
      return Promise.reject(new Error(`ferro mcp is not running; stderr: ${stderr}`))
    }
    const id = nextId
    nextId += 1
    const payload = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error(`Timed out waiting for MCP response to ${method}`))
      }, timeoutMs)
      waiting.set(id, (response) => {
        clearTimeout(timer)
        resolve(response)
      })
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    })
  }

  /**
   * @param {string} method
   * @param {unknown} [params]
   */
  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  return {
    request,
    notify,
    lines,
    get stderr() {
      return stderr
    },
    get exitCode() {
      return exitCode
    },
    async initialize() {
      const response = await request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'ferroapi-qa', version: '1.0.0' },
      })
      notify('notifications/initialized')
      return response
    },
    async close() {
      try {
        child.stdin.end()
      } catch {
        // Already closed.
      }
      if (!exited) {
        child.kill()
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    },
  }
}
