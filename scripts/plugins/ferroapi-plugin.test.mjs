// @ts-check
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  validateManifest,
  validateMcpConfig,
  validatePlugin,
  validateSkillText,
} from './validate-ferroapi-plugin.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * @param {string} relative
 * @returns {Promise<any>}
 */
async function readJson(relative) {
  return JSON.parse(await readFile(path.join(REPO_ROOT, relative), 'utf8'))
}

describe('FerroAPI agent plugin package', () => {
  it('passes full manifest, MCP config, skill and documentation validation', async () => {
    const result = await validatePlugin(REPO_ROOT)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
  })

  it('matches the repository version and keeps read-only stdio defaults', async () => {
    const pkg = await readJson('package.json')
    const manifest = await readJson('plugins/ferroapi/plugin.json')
    expect(validateManifest(manifest, { packageVersion: pkg.version })).toEqual([])
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.defaults).toMatchObject({ readOnly: true, transport: 'stdio' })
    expect(manifest.mcpConfig).toBe('mcp.json')
    expect(manifest.skills).toContain('skills/ferroapi')
  })

  it('validates the MCP config as read-only stdio with no hardcoded workspace or secrets', async () => {
    const config = await readJson('plugins/ferroapi/mcp.json')
    expect(validateMcpConfig(config)).toEqual([])
    const server = config.mcpServers.ferroapi
    expect(server.transport).toBe('stdio')
    expect(server.command).toBe('ferro')
    expect(server.args).toEqual(['mcp', '--read-only', '--workspace', '${FERROAPI_WORKSPACE}'])
    expect(server.env).toEqual({})
    expect('url' in server).toBe(false)
    expect('headers' in server).toBe(false)
  })

  it('rejects non-read-only, network or hardcoded-secret MCP configuration changes', () => {
    const base = {
      schemaVersion: 1,
      mcpServers: {
        ferroapi: {
          transport: 'stdio',
          command: 'ferro',
          args: ['mcp', '--workspace', '${FERROAPI_WORKSPACE}'],
          env: {},
        },
      },
    }
    expect(validateMcpConfig(base).join('\n')).toMatch(/--read-only/)

    const network = structuredClone(base)
    network.mcpServers.ferroapi.transport = 'http'
    network.mcpServers.ferroapi.args.push('--read-only')
    network.mcpServers.ferroapi.url = 'http://127.0.0.1:9999/mcp'
    expect(validateMcpConfig(network).join('\n')).toMatch(/stdio|url or headers/)

    const hardcoded = structuredClone(base)
    hardcoded.mcpServers.ferroapi.args = ['mcp', '--read-only', '--workspace', 'C:\\Dev\\api']
    expect(validateMcpConfig(hardcoded).join('\n')).toMatch(/FERROAPI_WORKSPACE/)

    const secretEnv = structuredClone(base)
    secretEnv.mcpServers.ferroapi.args.push('--read-only')
    secretEnv.mcpServers.ferroapi.env = { API_TOKEN: 'hardcoded-value' }
    expect(validateMcpConfig(secretEnv).join('\n')).toMatch(/credential key|hardcoded value/)
  })

  it('validates SKILL.md frontmatter and required safety/streaming guidance', async () => {
    const skill = await readFile(
      path.join(REPO_ROOT, 'plugins', 'ferroapi', 'skills', 'ferroapi', 'SKILL.md'),
      'utf8',
    )
    const result = validateSkillText(skill)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.frontmatter.name).toBe('ferroapi')
    expect(result.frontmatter.description).toMatch(/read-only|redaction/i)
    expect(skill).toMatch(/workspace_tree/)
    expect(skill).toMatch(/request_run/)
    expect(skill).toMatch(/\[REDACTED\]/)
    expect(skill).toMatch(/GUI-only/)
    expect(skill).toMatch(/ferro schema --json/)
  })

  it('rejects a skill without read-only, redaction or streaming-limit guidance', () => {
    expect(validateSkillText('# no frontmatter').ok).toBe(false)
    const missingSafety = `---
name: ferroapi
description: A sufficiently long description for testing the FerroAPI skill validation.
---

Inspect workspace_tree and request_get only.
`
    const result = validateSkillText(missingSafety)
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/--read-only|request_run/)
    expect(result.errors.join('\n')).toMatch(/\[REDACTED\]/)
    expect(result.errors.join('\n')).toMatch(/WebSocket/)
  })

  it('keeps examples concise and aligned with automation-safe behavior', async () => {
    const readOnly = await readFile(
      path.join(REPO_ROOT, 'plugins', 'ferroapi', 'examples', 'read-only-workflow.md'),
      'utf8',
    )
    const safeRun = await readFile(
      path.join(REPO_ROOT, 'plugins', 'ferroapi', 'examples', 'safe-loopback-run.md'),
      'utf8',
    )
    expect(readOnly.length).toBeLessThan(4000)
    expect(readOnly).toMatch(/tools\/list/)
    expect(readOnly).toMatch(/workspace_tree/)
    expect(readOnly).toMatch(/request_run.*hidden/i)
    expect(safeRun.length).toBeLessThan(4000)
    expect(safeRun).toMatch(/loopback/i)
    expect(safeRun).toMatch(/fake credentials/i)
    expect(safeRun).toMatch(/WebSocket and SSE.*GUI only/i)
  })
})
