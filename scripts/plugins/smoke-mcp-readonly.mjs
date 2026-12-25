// @ts-check
// Real stdio smoke for the plugin's read-only MCP configuration. Starts the local
// ferro binary against a disposable temp workspace, sends legacy MCP JSON-RPC
// messages, and verifies request_run is hidden and rejected.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * @param {string} file
 * @returns {Promise<boolean>}
 */
async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

/**
 * @returns {Promise<string>}
 */
async function findFerroBinary() {
  const candidates = [
    process.env.FERRO_BIN,
    path.join(REPO_ROOT, 'src-tauri', 'target', 'debug', 'ferro.exe'),
    path.join(REPO_ROOT, 'src-tauri', 'target', 'release', 'ferro.exe'),
  ].filter((entry) => typeof entry === 'string' && entry.length > 0)
  for (const candidate of candidates) {
    if (await exists(candidate)) return path.resolve(candidate)
  }
  throw new Error(
    'ferro binary not found. Build it with: cargo build --manifest-path src-tauri/Cargo.toml --bin ferro',
  )
}

/**
 * @param {string} binary
 * @returns {Promise<string>}
 */
async function sha256File(binary) {
  const data = await readFile(binary)
  return createHash('sha256').update(data).digest('hex')
}

/**
 * @param {string} binary
 * @param {string} workspace
 * @returns {Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>}
 */
function runReadOnlyServer(binary, workspace) {
  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'ferroapi-plugin-smoke', version: '0.1.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'request_run', arguments: { path: 'smoke.ferro.json' } },
    },
  ]
  const input = `${requests.map((entry) => JSON.stringify(entry)).join('\n')}\n`
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['mcp', '--read-only', '--workspace', workspace], {
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 15000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.stdin.end(input)
  })
}

/**
 * @param {string} text
 * @returns {Map<number, any>}
 */
function parseResponses(text) {
  const responses = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const parsed = JSON.parse(line)
    if (typeof parsed.id === 'number') responses.set(parsed.id, parsed)
  }
  return responses
}

async function main() {
  const binary = await findFerroBinary()
  const hash = await sha256File(binary)
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'ferroapi-plugin-smoke-'))
  try {
    const workspace = path.join(tempRoot, 'workspace')
    await mkdir(path.join(workspace, '.ferroapi'), { recursive: true })
    await writeFile(
      path.join(workspace, '.ferroapi', 'workspace.json'),
      `${JSON.stringify({ version: 1, name: 'Plugin Smoke Workspace' }, null, 2)}\n`,
      'utf8',
    )

    const result = await runReadOnlyServer(binary, workspace)
    if (result.timedOut) throw new Error('ferro mcp smoke timed out')
    if (result.code !== 0) {
      throw new Error(`ferro mcp exited ${String(result.code)}: ${result.stderr.trim()}`)
    }
    if (result.stderr.trim().length > 0) {
      throw new Error(`ferro mcp wrote unexpected stderr: ${result.stderr.trim()}`)
    }
    const responses = parseResponses(result.stdout)
    const initialized = responses.get(1)
    if (initialized?.result?.serverInfo?.name !== 'ferro') {
      throw new Error('initialize did not return serverInfo name "ferro"')
    }
    if (initialized.result.protocolVersion !== '2025-11-25') {
      throw new Error('initialize did not mirror protocolVersion 2025-11-25')
    }
    const listed = responses.get(2)
    const tools = Array.isArray(listed?.result?.tools) ? listed.result.tools : []
    const names = tools.map((tool) => String(tool?.name))
    const expected = ['workspace_tree', 'request_get', 'environments_list']
    if (JSON.stringify(names) !== JSON.stringify(expected)) {
      throw new Error(`Unexpected read-only tools: ${JSON.stringify(names)}`)
    }
    for (const tool of tools) {
      if (tool?.annotations?.readOnlyHint !== true) {
        throw new Error(`Tool ${String(tool?.name)} is missing readOnlyHint=true`)
      }
    }
    const rejected = responses.get(3)
    if (
      rejected?.error?.code !== -32602 ||
      !String(rejected.error.message).includes('Unknown tool: request_run')
    ) {
      throw new Error(`request_run was not rejected as unknown: ${JSON.stringify(rejected)}`)
    }
    console.log(
      `FerroAPI MCP read-only smoke passed: tools=${expected.join(',')}; request_run rejected (-32602); binary=${binary}; sha256=${hash}`,
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(
    `FerroAPI MCP read-only smoke failed: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 1
})
