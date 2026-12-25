// @ts-check
// Validate the FerroAPI agent plugin manifest, MCP configuration, skill package and
// examples without starting any server or reading user workspaces.

import { access, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKILL_REQUIRED_TERMS = [
  '--read-only',
  'request_run',
  'workspace_tree',
  'request_get',
  'environments_list',
  'tools/list',
  'ferro schema --json',
  '[REDACTED]',
  'WebSocket',
  'SSE',
  'GUI-only',
  'loopback',
  '.ferroapi/workspace.json',
]
const SECRET_PATTERNS = [
  /ghp_[A-Za-z0-9]{20,}/,
  /sk-[A-Za-z0-9]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /Bearer [A-Za-z0-9._-]{24,}/,
]

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false
  }
  if (path.isAbsolute(value) || value.includes('\\')) {
    return false
  }
  const parts = value.split('/')
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..')
}

/**
 * @param {unknown} value
 * @param {{ packageVersion?: string }} [context]
 * @returns {string[]}
 */
export function validateManifest(value, context = {}) {
  /** @type {string[]} */
  const errors = []
  if (!isRecord(value)) {
    return ['manifest must be an object']
  }
  if (value.schemaVersion !== 1) errors.push('manifest.schemaVersion must be 1')
  if (typeof value.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(value.id)) {
    errors.push('manifest.id must be a lowercase identifier')
  }
  if (typeof value.name !== 'string' || value.name.trim().length < 3) {
    errors.push('manifest.name must be a non-empty name')
  }
  if (typeof value.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version)) {
    errors.push('manifest.version must be semver')
  } else if (context.packageVersion && value.version !== context.packageVersion) {
    errors.push(
      `manifest.version ${value.version} must match package.json version ${context.packageVersion}`,
    )
  }
  if (typeof value.description !== 'string' || value.description.trim().length < 20) {
    errors.push('manifest.description must describe the plugin')
  }
  if (!isSafeRelativePath(value.mcpConfig) || !String(value.mcpConfig).endsWith('.json')) {
    errors.push('manifest.mcpConfig must be a safe relative JSON path')
  }
  if (
    !Array.isArray(value.skills) ||
    value.skills.length === 0 ||
    !value.skills.every((entry) => isSafeRelativePath(entry))
  ) {
    errors.push('manifest.skills must list safe relative skill directories')
  }
  if (!isRecord(value.entrypoints)) {
    errors.push('manifest.entrypoints must be an object')
  } else {
    if (value.entrypoints.cli !== 'ferro') {
      errors.push('manifest.entrypoints.cli must be "ferro"')
    }
    if (typeof value.entrypoints.mcp !== 'string' || !value.entrypoints.mcp.includes('ferro mcp')) {
      errors.push('manifest.entrypoints.mcp must reference "ferro mcp"')
    }
  }
  if (!isRecord(value.defaults)) {
    errors.push('manifest.defaults must be an object')
  } else {
    if (value.defaults.readOnly !== true) errors.push('manifest.defaults.readOnly must be true')
    if (value.defaults.transport !== 'stdio') {
      errors.push('manifest.defaults.transport must be "stdio"')
    }
  }
  return errors
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
export function validateMcpConfig(value) {
  /** @type {string[]} */
  const errors = []
  if (!isRecord(value)) {
    return ['MCP config must be an object']
  }
  if (value.schemaVersion !== 1) errors.push('MCP config schemaVersion must be 1')
  if (!isRecord(value.mcpServers)) {
    return [...errors, 'MCP config must contain mcpServers']
  }
  const serverKeys = Object.keys(value.mcpServers)
  if (serverKeys.length !== 1 || serverKeys[0] !== 'ferroapi') {
    errors.push('MCP config must contain exactly one mcpServers entry named ferroapi')
  }
  const server = value.mcpServers.ferroapi
  if (!isRecord(server)) {
    return [...errors, 'mcpServers.ferroapi must be an object']
  }
  if (server.transport !== 'stdio') {
    errors.push('mcpServers.ferroapi.transport must be "stdio"')
  }
  if (server.command !== 'ferro') {
    errors.push('mcpServers.ferroapi.command must be "ferro" with no hardcoded absolute path')
  }
  if (!Array.isArray(server.args) || !server.args.every((arg) => typeof arg === 'string')) {
    errors.push('mcpServers.ferroapi.args must be an array of strings')
  } else {
    const args = /** @type {string[]} */ (server.args)
    if (args[0] !== 'mcp') errors.push('MCP args must start with "mcp"')
    if (!args.includes('--read-only')) {
      errors.push('MCP args must include --read-only so execution is hidden by default')
    }
    if (!args.includes('--workspace')) {
      errors.push('MCP args must include --workspace for an explicit workspace boundary')
    }
    if (!args.includes('${FERROAPI_WORKSPACE}')) {
      errors.push('MCP args must use the ${FERROAPI_WORKSPACE} placeholder, not a hardcoded path')
    }
    for (const forbidden of ['--allow-install', '--force', '--json']) {
      if (args.includes(forbidden)) errors.push(`MCP args must not include ${forbidden}`)
    }
  }
  if (!isRecord(server.env)) {
    errors.push('mcpServers.ferroapi.env must be an object')
  } else {
    for (const [key, envValue] of Object.entries(server.env)) {
      if (/(secret|token|password|api[_-]?key|auth)/i.test(key)) {
        errors.push(`MCP env must not declare credential key ${key}`)
      }
      if (typeof envValue !== 'string') {
        errors.push(`MCP env ${key} must be a string`)
      } else if (envValue.trim().length > 0 && !/^\$\{[A-Z][A-Z0-9_]*\}$/.test(envValue)) {
        errors.push(`MCP env ${key} must be empty or a placeholder, never a hardcoded value`)
      }
    }
  }
  if ('url' in server || 'headers' in server) {
    errors.push('MCP server must be stdio only, without url or headers')
  }
  return errors
}

/**
 * @param {string} text
 * @returns {{ ok: boolean; errors: string[]; frontmatter: Record<string, string> }}
 */
export function validateSkillText(text) {
  /** @type {string[]} */
  const errors = []
  /** @type {Record<string, string>} */
  const frontmatter = {}
  if (typeof text !== 'string' || !text.startsWith('---\n')) {
    return { ok: false, errors: ['SKILL.md must start with a YAML frontmatter block'], frontmatter }
  }
  const closeIndex = text.indexOf('\n---\n', 4)
  if (closeIndex < 0) {
    return { ok: false, errors: ['SKILL.md frontmatter must be closed with ---'], frontmatter }
  }
  const header = text.slice(4, closeIndex)
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    frontmatter[key] = value
  }
  if (frontmatter.name !== 'ferroapi') {
    errors.push('SKILL.md frontmatter name must be ferroapi')
  }
  if (!frontmatter.description || frontmatter.description.length < 40) {
    errors.push('SKILL.md frontmatter description must explain when to use the skill')
  }
  if (frontmatter.description && frontmatter.description.length > 1024) {
    errors.push('SKILL.md frontmatter description must be at most 1024 characters')
  }
  if (text.length > 20000) {
    errors.push('SKILL.md must stay concise (at most 20000 characters)')
  }
  for (const term of SKILL_REQUIRED_TERMS) {
    if (!text.includes(term)) {
      errors.push(`SKILL.md must mention ${term}`)
    }
  }
  return { ok: errors.length === 0, errors, frontmatter }
}

/**
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function collectTextFiles(dir) {
  /** @type {string[]} */
  const found = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...(await collectTextFiles(fullPath)))
    } else if (/\.(?:json|md|txt|ya?ml|mjs|js)$/i.test(entry.name)) {
      found.push(fullPath)
    }
  }
  return found.sort((left, right) => left.localeCompare(right))
}

/**
 * @param {string} root
 * @returns {Promise<{ ok: boolean; errors: string[]; pluginDir: string }>}
 */
export async function validatePlugin(root = REPO_ROOT) {
  const pluginDir = path.join(root, 'plugins', 'ferroapi')
  /** @type {string[]} */
  const errors = []

  let packageVersion
  try {
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    packageVersion = typeof pkg.version === 'string' ? pkg.version : undefined
  } catch (error) {
    errors.push(
      `Could not read package.json: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let manifest = null
  try {
    manifest = JSON.parse(await readFile(path.join(pluginDir, 'plugin.json'), 'utf8'))
    errors.push(...validateManifest(manifest, { packageVersion }))
  } catch (error) {
    errors.push(
      `Could not read plugin.json: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let mcpConfig = null
  try {
    mcpConfig = JSON.parse(await readFile(path.join(pluginDir, 'mcp.json'), 'utf8'))
    errors.push(...validateMcpConfig(mcpConfig))
  } catch (error) {
    errors.push(
      `Could not read mcp.json: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const skillTextPath = path.join(pluginDir, 'skills', 'ferroapi', 'SKILL.md')
  try {
    const skillText = await readFile(skillTextPath, 'utf8')
    errors.push(...validateSkillText(skillText).errors)
  } catch (error) {
    errors.push(
      `Could not read SKILL.md: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (isRecord(manifest)) {
    for (const relative of [
      ...(Array.isArray(manifest.skills) ? manifest.skills : []),
      manifest.mcpConfig,
    ]) {
      if (!isSafeRelativePath(relative)) continue
      const target = path.resolve(pluginDir, String(relative))
      if (!target.startsWith(`${path.resolve(pluginDir)}${path.sep}`)) {
        errors.push(`Manifest path escapes plugin directory: ${String(relative)}`)
        continue
      }
      try {
        await access(target)
      } catch {
        errors.push(`Manifest path does not exist: ${String(relative)}`)
      }
    }
  }

  for (const relative of [
    'README.md',
    'examples/read-only-workflow.md',
    'examples/safe-loopback-run.md',
  ]) {
    try {
      await access(path.join(pluginDir, relative))
    } catch {
      errors.push(`Required plugin documentation is missing: ${relative}`)
    }
  }

  try {
    const files = await collectTextFiles(pluginDir)
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.test(text)) {
          errors.push(`Possible secret pattern in ${path.relative(root, file)}`)
        }
      }
    }
  } catch (error) {
    errors.push(
      `Could not scan plugin files: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return { ok: errors.length === 0, errors, pluginDir }
}

/**
 * @param {string[]} errors
 * @returns {string}
 */
function uniqueSorted(errors) {
  return [...new Set(errors)].sort().join('\n')
}

async function main() {
  const result = await validatePlugin(REPO_ROOT)
  if (!result.ok) {
    console.error(`FerroAPI plugin validation failed:\n${uniqueSorted(result.errors)}`)
    process.exitCode = 1
    return
  }
  console.log(
    `FerroAPI plugin validation passed: ${path.relative(REPO_ROOT, result.pluginDir)} (manifest, MCP config, SKILL.md, examples; read-only stdio default).`,
  )
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()

if (isDirectRun) {
  await main()
}
