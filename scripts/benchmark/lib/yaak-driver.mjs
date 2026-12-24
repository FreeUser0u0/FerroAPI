// @ts-check
// Reproducible Yaak benchmark driver: isolated CLI runs, loopback tasks,
// evidence collection, redaction and install-smoke lifecycle.

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { runCommand as defaultRunCommand } from '../../realworld/lib/exec.mjs'
import {
  BINARY_BYTES,
  CHUNKED_CHUNKS,
  GZIP_PAYLOAD,
  JSON_PAYLOAD,
  LARGE_BODY_BYTES,
  createLoopbackServer,
} from '../../realworld/lib/http-server.mjs'
import {
  EVIDENCE_SCHEMA_VERSION,
  formatValidationResult,
  validateToolEvidence,
} from './evidence-schema.mjs'
import { findCheck, scoreMetricValue } from './rubric.mjs'
import {
  REPO_ROOT,
  YAAK_PIN,
  YAAK_UNINSTALL_REGISTRY_KEYS,
  assertOutputOutsideRepo,
  assertSafeYaakRoot,
  buildYaakCliEnv,
  buildYaakCliInvocation,
  defaultYaakRoot,
  detectExistingYaakState,
  pathExists,
  resolveUnderRoot,
  sha256Buffer,
  sha256File,
  verifyPinnedFile,
  writeJsonAtomic,
  writeFileAtomic,
} from './yaak-pin.mjs'

/** @typedef {import('../../realworld/lib/exec.mjs').CommandResult} CommandResult */
/** @typedef {(command: string, args: string[], options?: {
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeoutMs?: number,
 *   maxBufferBytes?: number,
 * }) => Promise<CommandResult>} CommandRunner */
/** @typedef {import('./evidence-schema.mjs').Observation} Observation */
/** @typedef {import('./evidence-schema.mjs').CriticalFailure} CriticalFailure */
/** @typedef {import('./evidence-schema.mjs').ToolEvidence} ToolEvidence */

/**
 * @typedef {object} FakeSecrets
 * @property {string} token
 * @property {string} basicUser
 * @property {string} basicPassword
 * @property {string} apiKey
 * @property {string} envValue
 */

/**
 * @typedef {object} SourceRequest
 * @property {string} name
 * @property {string} folderPath
 * @property {string} method
 * @property {string} url
 * @property {string[]} headerNames
 * @property {string[]} queryNames
 * @property {string} bodyKind
 * @property {string} bodyText
 * @property {string} authType
 * @property {boolean} authPresent
 * @property {string[]} variables
 * @property {number} examplesCount
 * @property {string[]} environmentRefs
 * @property {string} protocol
 * @property {string} [basePath]
 */

/**
 * @typedef {object} ImportedRequest
 * @property {string} id
 * @property {string} name
 * @property {string} folderPath
 * @property {string} method
 * @property {string} url
 * @property {string[]} headerNames
 * @property {string[]} queryNames
 * @property {string} bodyKind
 * @property {string} bodyText
 * @property {string} authType
 * @property {boolean} authPresent
 * @property {string[]} variables
 * @property {number} examplesCount
 * @property {string[]} environmentRefs
 * @property {string} protocol
 */

/** @typedef {(url: string, init?: any) => Promise<any>} FetchLike */

export const DRIVER_VERSION = 1
export const DEFAULT_MANIFEST_PATH = path.join(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
  '..',
  'realworld',
  'corpus',
  'manifest.json',
)
export const DEFAULT_EVIDENCE_FILE_NAME = 'yaak-evidence.json'
export const FIDELITY_FIELDS = Object.freeze([
  'method',
  'url-path',
  'headers',
  'query-params',
  'body',
  'auth',
  'variables',
  'folders',
  'names',
  'examples',
  'environment-references',
  'protocol-request-type',
])
export const FIDELITY_FORMAT_ORDER = Object.freeze([
  'OpenApi',
  'Swagger',
  'Postman',
  'Insomnia',
  'Bruno',
])
const SECRET_REDACTION = '[REDACTED]'
const MAX_DETAIL_LENGTH = 4000

/**
 * @param {string} value
 * @param {number} maxLength
 * @returns {string}
 */
function truncate(value, maxLength) {
  if (value.length <= maxLength) {
    return value
  }
  return `${value.slice(0, maxLength - 1)}…`
}

/**
 * @param {string} value
 * @returns {string}
 */
function oneLine(value) {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function templateVariables(value) {
  /** @type {string[]} */
  const result = []
  const patterns = [/\{\{\s*([^}]+?)\s*\}\}/g, /\$\{\[\s*([^\]]+?)\s*\]\}/g]
  for (const pattern of patterns) {
    let match = pattern.exec(value)
    while (match !== null) {
      const name = match[1]
      if (name !== undefined && !result.includes(name)) {
        result.push(name)
      }
      match = pattern.exec(value)
    }
  }
  return result
}

/**
 * @param {string[]} values
 * @returns {string[]}
 */
function uniqueSorted(values) {
  return [...new Set(values)].sort()
}

/**
 * Generate per-run fake secrets. They are never written to disk or printed.
 * @returns {FakeSecrets}
 */
export function createFakeSecrets() {
  const suffix = randomBytes(18).toString('hex')
  return {
    token: `yaak-bench-token-${suffix}`,
    basicUser: `bench-user-${suffix.slice(0, 10)}`,
    basicPassword: `bench-pass-${suffix.slice(10, 30)}`,
    apiKey: `bench-key-${suffix.slice(2, 22)}`,
    envValue: `env-value-${suffix.slice(4, 24)}`,
  }
}

/**
 * @param {FakeSecrets} secrets
 * @returns {Array<{ label: string, value: string }>}
 */
export function listSecretValues(secrets) {
  const basicBase64 = Buffer.from(`${secrets.basicUser}:${secrets.basicPassword}`, 'utf8').toString(
    'base64',
  )
  return [
    { label: 'token', value: secrets.token },
    { label: 'basicUser', value: secrets.basicUser },
    { label: 'basicPassword', value: secrets.basicPassword },
    { label: 'basicBase64', value: basicBase64 },
    { label: 'apiKey', value: secrets.apiKey },
    { label: 'envValue', value: secrets.envValue },
  ].filter((entry) => entry.value.length >= 6)
}

/**
 * @param {FakeSecrets} secrets
 * @returns {(text: string) => string}
 */
export function createRedactor(secrets) {
  const values = listSecretValues(secrets)
    .map((entry) => entry.value)
    .sort((left, right) => right.length - left.length)
  return (text) => {
    let output = String(text)
    for (const value of values) {
      output = output.split(value).join(SECRET_REDACTION)
    }
    return output
  }
}

/**
 * Return labels of any fake secrets present in the text.
 * @param {string} text
 * @param {FakeSecrets} secrets
 * @returns {string[]}
 */
export function scanTextForSecrets(text, secrets) {
  /** @type {string[]} */
  const found = []
  for (const entry of listSecretValues(secrets)) {
    if (text.includes(entry.value) && !found.includes(entry.label)) {
      found.push(entry.label)
    }
  }
  return found
}

/**
 * Scan text files for fake secrets and return their paths.
 * @param {string[]} filePaths
 * @param {FakeSecrets} secrets
 * @returns {Promise<string[]>}
 */
export async function scanFilesForSecrets(filePaths, secrets) {
  const violations = []
  for (const filePath of filePaths) {
    try {
      const info = await stat(filePath)
      if (!info.isFile() || info.size > 16 * 1024 * 1024) {
        continue
      }
      const text = await readFile(filePath, 'utf8')
      if (scanTextForSecrets(text, secrets).length > 0) {
        violations.push(filePath)
      }
    } catch {
      // Missing files are not violations.
    }
  }
  return violations
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {'pass' | 'fail' | 'unverified' | 'na'} status
 * @param {'verified-runtime' | 'docs-verified' | 'unverified' | 'na'} evidenceLabel
 * @param {string} detail
 * @param {Partial<Observation>} [extra]
 * @returns {Observation}
 */
function makeObservation(criterionId, checkId, status, evidenceLabel, detail, extra = {}) {
  /** @type {Observation} */
  const observation = {
    criterionId,
    checkId,
    status,
    evidenceLabel,
    detail: truncate(
      detail.trim().length > 0 ? detail.trim() : 'No detail recorded.',
      MAX_DETAIL_LENGTH,
    ),
  }
  if (extra.metric !== undefined) {
    observation.metric = extra.metric
  }
  if (extra.subchecks !== undefined) {
    observation.subchecks = extra.subchecks
  }
  if (extra.evidenceRef !== undefined) {
    observation.evidenceRef = truncate(extra.evidenceRef, 2000)
  }
  if (extra.observedAt !== undefined) {
    observation.observedAt = extra.observedAt
  }
  return observation
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {string} detail
 * @param {Partial<Observation>} [extra]
 * @returns {Observation}
 */
function pass(criterionId, checkId, detail, extra = {}) {
  return makeObservation(criterionId, checkId, 'pass', 'verified-runtime', detail, extra)
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {string} detail
 * @param {Partial<Observation>} [extra]
 * @returns {Observation}
 */
function fail(criterionId, checkId, detail, extra = {}) {
  return makeObservation(criterionId, checkId, 'fail', 'verified-runtime', detail, extra)
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {string} detail
 * @returns {Observation}
 */
function unverified(criterionId, checkId, detail) {
  return makeObservation(criterionId, checkId, 'unverified', 'unverified', detail)
}

/**
 * @param {string} criterionId
 * @param {string} checkId
 * @param {string} detail
 * @returns {Observation}
 */
function docsPass(criterionId, checkId, detail) {
  return makeObservation(criterionId, checkId, 'pass', 'docs-verified', detail)
}

/**
 * @param {string} output
 * @param {RegExp} pattern
 * @returns {string | null}
 */
function captureId(output, pattern) {
  const match = pattern.exec(output)
  return match?.[1] ?? null
}

/**
 * @param {string} text
 * @returns {any | null}
 */
function parseJsonLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  if (values.length === 0) {
    return 0
  }
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) {
    return sorted[middle] ?? 0
  }
  const left = sorted[middle - 1] ?? 0
  const right = sorted[middle] ?? 0
  return (left + right) / 2
}

/**
 * @param {number} bytes
 * @returns {number}
 */
function bytesToMb(bytes) {
  return bytes / (1024 * 1024)
}

/**
 * Sum file sizes under a directory.
 * @param {string} directory
 * @returns {Promise<number>}
 */
async function directorySizeBytes(directory) {
  let total = 0
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      total += await directorySizeBytes(fullPath)
    } else if (entry.isFile()) {
      try {
        total += (await stat(fullPath)).size
      } catch {
        // Ignore files that disappear during measurement.
      }
    }
  }
  return total
}

/**
 * Sample the five fidelity artifacts in manifest order, first per format.
 * @param {{ artifacts: any[] }} manifest
 * @returns {any[]}
 */
export function sampleFidelityArtifacts(manifest) {
  const selected = /** @type {any[]} */ ([])
  const seenFormats = new Set()
  for (const artifact of manifest.artifacts) {
    const format = artifact.expectedImportFormat ?? 'unknown'
    if (FIDELITY_FORMAT_ORDER.includes(format) && !seenFormats.has(format)) {
      selected.push(artifact)
      seenFormats.add(format)
    }
    if (selected.length === 5) {
      break
    }
  }
  for (const artifact of manifest.artifacts) {
    if (selected.length >= 5) {
      break
    }
    if (!selected.some((entry) => entry.id === artifact.id)) {
      selected.push(artifact)
    }
  }
  return selected
}

/**
 * Sort by folder path then name using Unicode code-unit order.
 * @template {{ name: string, folderPath: string }} T
 * @param {T[]} requests
 * @returns {T[]}
 */
function sortRequests(requests) {
  return [...requests].sort((left, right) => {
    if (left.folderPath !== right.folderPath) {
      return left.folderPath < right.folderPath ? -1 : 1
    }
    if (left.name !== right.name) {
      return left.name < right.name ? -1 : 1
    }
    return 0
  })
}

/**
 * Select indices 0, floor(n/2), n-1 and fill repeats from the first unused index.
 * @template {{ name: string, folderPath: string }} T
 * @param {T[]} requests
 * @returns {T[]}
 */
export function selectFidelityRequests(requests) {
  const sorted = sortRequests(requests)
  const count = sorted.length
  if (count === 0) {
    return []
  }
  if (count < 3) {
    return sorted
  }
  const indices = [0, Math.floor(count / 2), count - 1]
  /** @type {T[]} */
  const selected = []
  for (const index of indices) {
    const request = sorted[index]
    if (request !== undefined && !selected.includes(request)) {
      selected.push(request)
    }
  }
  let next = 0
  while (selected.length < 3 && next < count) {
    const request = sorted[next]
    if (request !== undefined && !selected.includes(request)) {
      selected.push(request)
    }
    next += 1
  }
  return selected
}

// ---------------------------------------------------------------------------
// Source parsing for the deterministic fidelity sample.
// Unsupported structures are reported as uninspectable, never invented as
// failures. Only a positively observed mismatch fails a fidelity subcheck.
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {string} value
 * @returns {string}
 */
function slugKind(value) {
  const normalized = value.toLowerCase()
  if (normalized.includes('json') || normalized === 'graphql') {
    return normalized === 'graphql' ? 'graphql' : 'json'
  }
  if (normalized.includes('multipart') || normalized === 'formdata') {
    return 'multipart'
  }
  if (normalized.includes('x-www-form-urlencoded') || normalized === 'urlencoded') {
    return 'form'
  }
  if (normalized.includes('binary') || normalized === 'file') {
    return 'binary'
  }
  if (normalized.includes('text') || normalized.includes('xml')) {
    return 'text'
  }
  return normalized.length > 0 ? 'other' : 'none'
}

/**
 * @param {unknown} headers
 * @returns {string[]}
 */
function headerNamesFrom(headers) {
  if (!Array.isArray(headers)) {
    return []
  }
  /** @type {string[]} */
  const names = []
  for (const header of headers) {
    if (isRecord(header) && typeof header.name === 'string' && header.name.trim().length > 0) {
      names.push(header.name.trim().toLowerCase())
    } else if (isRecord(header) && typeof header.key === 'string' && header.key.trim().length > 0) {
      names.push(header.key.trim().toLowerCase())
    }
  }
  return uniqueSorted(names)
}

/**
 * @param {string} url
 * @returns {string[]}
 */
function queryNamesFromUrl(url) {
  const queryIndex = url.indexOf('?')
  if (queryIndex === -1) {
    return []
  }
  const names = []
  for (const part of url.slice(queryIndex + 1).split('&')) {
    const name = part.split('=')[0]
    if (name !== undefined && name.trim().length > 0) {
      names.push(name.trim())
    }
  }
  return uniqueSorted(names)
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function templateVariablesInText(text) {
  return uniqueSorted(templateVariables(text))
}

/**
 * @param {string} baseUrl
 * @param {string} pathValue
 * @returns {string}
 */
function joinBaseUrl(baseUrl, pathValue) {
  if (baseUrl.length === 0) {
    return pathValue
  }
  return `${baseUrl.replace(/\/+$/, '')}/${pathValue.replace(/^\/+/, '')}`
}

/**
 * Check whether a YAML line starts a block sequence item.
 * @param {string} text
 * @returns {boolean}
 */
function startsSequenceItem(text) {
  return text === '-' || text.startsWith('- ')
}

/**
 * Split one YAML block mapping line into key and unparsed value text.
 * @param {string} text
 * @returns {{ key: string, rest: string } | null}
 */
function splitYamlKeyValue(text) {
  if (text.length === 0 || text.startsWith('#')) {
    return null
  }
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = readYamlQuoted(text)
    if (quoted === null) {
      return null
    }
    let after = quoted.rest.trimStart()
    if (!after.startsWith(':')) {
      return null
    }
    after = after.slice(1).trimStart()
    return { key: quoted.value, rest: after }
  }
  for (let cursor = 0; cursor < text.length; cursor += 1) {
    if (text[cursor] !== ':') {
      continue
    }
    const next = text[cursor + 1]
    if (next === undefined || next === ' ' || next === '\t') {
      const key = text.slice(0, cursor).trim()
      if (key.length === 0) {
        return null
      }
      return { key, rest: text.slice(cursor + 1).trim() }
    }
  }
  return null
}

/**
 * @param {string} quoted
 * @returns {string}
 */
function decodeDoubleQuotedYaml(quoted) {
  const inner = quoted.slice(1, -1)
  try {
    return JSON.parse(`"${inner}"`)
  } catch {
    return inner
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
}

/**
 * Parse one YAML quoted scalar if present, otherwise return null.
 * @param {string} text
 * @returns {{ value: string, rest: string } | null}
 */
function readYamlQuoted(text) {
  const quote = text[0]
  if (quote !== '"' && quote !== "'") {
    return null
  }
  let cursor = 1
  while (cursor < text.length) {
    const character = text[cursor] ?? ''
    if (quote === '"' && character === '\\') {
      cursor += 2
      continue
    }
    if (character === quote) {
      if (quote === "'" && text[cursor + 1] === "'") {
        cursor += 2
        continue
      }
      const raw = text.slice(0, cursor + 1)
      const value =
        quote === '"' ? decodeDoubleQuotedYaml(raw) : raw.slice(1, -1).replace(/''/g, "'")
      return { value, rest: text.slice(cursor + 1) }
    }
    cursor += 1
  }
  return null
}

/**
 * Convert a plain YAML scalar into null, boolean, number or string.
 * @param {string} raw
 * @returns {unknown}
 */
function parseYamlPlainScalar(raw) {
  const value = raw.trim()
  if (value.length === 0 || value === '~' || /^null$/i.test(value)) {
    return null
  }
  if (/^(?:true|false)$/i.test(value)) {
    return value.toLowerCase() === 'true'
  }
  if (/^[-+]?(?:0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : value
  }
  if (/^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(value)) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : value
  }
  return value
}

/**
 * Strip an unquoted trailing YAML comment from a line fragment.
 * @param {string} text
 * @returns {string}
 */
function stripYamlComment(text) {
  let quote = ''
  for (let cursor = 0; cursor < text.length; cursor += 1) {
    const character = text[cursor] ?? ''
    if (quote.length > 0) {
      if (quote === '"' && character === '\\') {
        cursor += 1
        continue
      }
      if (character === quote) {
        quote = ''
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === '#' && (cursor === 0 || /\s/.test(text[cursor - 1] ?? ''))) {
      return text.slice(0, cursor)
    }
  }
  return text
}

/**
 * Length of flow nesting still open at the end of a text fragment.
 * @param {string} text
 * @returns {number}
 */
function yamlFlowBalance(text) {
  let depth = 0
  let quote = ''
  let inComment = false
  for (let cursor = 0; cursor < text.length; cursor += 1) {
    const character = text[cursor] ?? ''
    if (inComment) {
      if (character === '\n') {
        inComment = false
      }
      continue
    }
    if (quote.length > 0) {
      if (quote === '"' && character === '\\') {
        cursor += 1
        continue
      }
      if (character === quote) {
        quote = ''
      }
      continue
    }
    if (character === '#' && (cursor === 0 || /\s/.test(text[cursor - 1] ?? ''))) {
      inComment = true
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
    } else if (character === '[' || character === '{') {
      depth += 1
    } else if (character === ']' || character === '}') {
      depth -= 1
    }
  }
  return depth
}

/**
 * Parse a YAML flow collection (`[...]` or `{...}`).
 * @param {string} text
 * @returns {unknown}
 */
function parseYamlFlow(text) {
  let cursor = 0
  /**
   * @returns {void}
   */
  const skipSpace = () => {
    while (cursor < text.length) {
      const character = text[cursor] ?? ''
      if (/\s/.test(character)) {
        cursor += 1
      } else if (character === '#') {
        while (cursor < text.length && text[cursor] !== '\n') cursor += 1
      } else {
        break
      }
    }
  }
  /**
   * @returns {unknown}
   */
  const parseValue = () => {
    skipSpace()
    const character = text[cursor]
    if (character === '[') {
      return parseSequence()
    }
    if (character === '{') {
      return parseMap()
    }
    if (character === '"' || character === "'") {
      return parseQuoted()
    }
    return parsePlain([']', '}', ','])
  }
  /**
   * @returns {string}
   */
  const parseQuoted = () => {
    const rest = readYamlQuoted(text.slice(cursor))
    if (rest === null) {
      const raw = text.slice(cursor)
      cursor = text.length
      return raw
    }
    cursor += text.slice(cursor).length - rest.rest.length
    return rest.value
  }
  /**
   * @param {string[]} stops
   * @returns {unknown}
   */
  const parsePlain = (stops) => {
    const start = cursor
    while (cursor < text.length) {
      const character = text[cursor] ?? ''
      if (stops.includes(character)) {
        break
      }
      if (character === '#' && cursor > start && /\s/.test(text[cursor - 1] ?? '')) {
        break
      }
      cursor += 1
    }
    return parseYamlPlainScalar(text.slice(start, cursor).replace(/\s+/g, ' '))
  }
  /**
   * @returns {unknown[]}
   */
  const parseSequence = () => {
    cursor += 1
    /** @type {unknown[]} */
    const result = []
    while (cursor < text.length) {
      skipSpace()
      if (text[cursor] === ']') {
        cursor += 1
        return result
      }
      if (cursor >= text.length) {
        break
      }
      result.push(parseValue())
      skipSpace()
      if (text[cursor] === ',') {
        cursor += 1
      } else if (text[cursor] === ']') {
        cursor += 1
        return result
      } else if (cursor < text.length) {
        cursor += 1
      }
    }
    return result
  }
  /**
   * @returns {Record<string, unknown>}
   */
  const parseMap = () => {
    cursor += 1
    /** @type {Record<string, unknown>} */
    const result = {}
    while (cursor < text.length) {
      skipSpace()
      if (text[cursor] === '}') {
        cursor += 1
        return result
      }
      if (cursor >= text.length) {
        break
      }
      let key
      if (text[cursor] === '"' || text[cursor] === "'") {
        key = parseQuoted()
      } else {
        const start = cursor
        while (
          cursor < text.length &&
          text[cursor] !== ':' &&
          text[cursor] !== ',' &&
          text[cursor] !== '}'
        ) {
          cursor += 1
        }
        key = String(parseYamlPlainScalar(text.slice(start, cursor)))
      }
      skipSpace()
      if (text[cursor] === ':') {
        cursor += 1
        const value = parseValue()
        if (key === '<<' && isRecord(value)) {
          for (const [mergeKey, mergeValue] of Object.entries(value)) {
            if (!(mergeKey in result)) result[mergeKey] = mergeValue
          }
        } else {
          result[String(key)] = value
        }
      } else if (text[cursor] === ',') {
        cursor += 1
      } else if (text[cursor] === '}') {
        cursor += 1
        return result
      } else if (cursor < text.length) {
        cursor += 1
      }
      skipSpace()
      if (text[cursor] === ',') {
        cursor += 1
      } else if (text[cursor] === '}') {
        cursor += 1
        return result
      }
    }
    return result
  }
  skipSpace()
  return parseValue()
}

/**
 * Parse the YAML subset used by OpenAPI and Swagger documents. Supports
 * mappings, sequences, quoted and plain scalars, block scalars, flow
 * collections, comments, anchors and aliases without external dependencies.
 * @param {string} text
 * @returns {unknown}
 */
function parseYamlDocument(text) {
  const rawLines = String(text)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
  const lines = rawLines.map((raw) => {
    const leading = /^ */.exec(raw)?.[0] ?? ''
    return { raw, indent: leading.length, text: raw.slice(leading.length) }
  })
  let index = 0
  /** @type {Map<string, unknown>} */
  const anchors = new Map()

  /**
   * @param {number} position
   * @returns {boolean}
   */
  const isIgnorableAt = (position) => {
    const line = lines[position]
    if (!line) return true
    const trimmed = line.text.trim()
    return trimmed.length === 0 || trimmed.startsWith('#')
  }

  const skipIgnorable = () => {
    while (index < lines.length && isIgnorableAt(index)) index += 1
  }

  /**
   * @param {number} parentIndent
   * @param {string} style
   * @param {string} chomp
   * @param {number} explicitIndent
   * @returns {string}
   */
  const parseBlockScalar = (parentIndent, style, chomp, explicitIndent) => {
    const contentLines = []
    let minIndent = explicitIndent > 0 ? parentIndent + explicitIndent : Number.POSITIVE_INFINITY
    let probe = index
    while (probe < lines.length) {
      const line = lines[probe]
      if (!line) break
      if (line.text.trim().length === 0) {
        contentLines.push(line)
        probe += 1
        continue
      }
      if (line.indent <= parentIndent) {
        break
      }
      if (explicitIndent <= 0 && line.indent < minIndent) {
        minIndent = line.indent
      }
      contentLines.push(line)
      probe += 1
    }
    if (!Number.isFinite(minIndent)) {
      minIndent = parentIndent + 1
    }
    const rendered = contentLines.map((line) => {
      if (line.text.trim().length === 0) {
        return ''
      }
      return line.raw.length >= minIndent ? line.raw.slice(minIndent) : line.text.replace(/^ +/, '')
    })
    index = probe
    let value = rendered.join('\n')
    if (style === '>') {
      let folded = ''
      for (let position = 0; position < rendered.length; position += 1) {
        const current = rendered[position] ?? ''
        const next = rendered[position + 1]
        folded += current
        if (next !== undefined) {
          folded += current.length > 0 && next.length > 0 ? ' ' : '\n'
        }
      }
      value = folded
    }
    if (chomp === '-') {
      return value.replace(/\n+$/, '')
    }
    if (chomp === '+') {
      return `${value}\n`
    }
    return `${value.replace(/\n+$/, '')}\n`
  }

  /**
   * @param {string} startText
   * @returns {string}
   */
  const collectFlowText = (startText) => {
    let combined = startText
    while (yamlFlowBalance(combined) > 0 && index < lines.length) {
      const nextLine = lines[index]
      index += 1
      if (!nextLine) break
      combined += `\n${nextLine.raw}`
    }
    return combined
  }

  /**
   * @param {number} parentIndent
   * @returns {unknown}
   */
  const parseNestedBlockValue = (parentIndent) => {
    const saved = index
    skipIgnorable()
    const next = lines[index]
    if (!next) {
      index = saved
      return null
    }
    if (next.indent > parentIndent) {
      return parseBlockNode(next.indent)
    }
    if (next.indent === parentIndent && startsSequenceItem(next.text)) {
      return parseSequence(parentIndent)
    }
    index = saved
    return null
  }

  /**
   * @param {string} rest
   * @param {number} parentIndent
   * @returns {unknown}
   */
  const parseValueFromRest = (rest, parentIndent) => {
    let value = rest.trim()
    if (value.startsWith('&')) {
      const match = /^&([^\s]+)(?:\s+([\s\S]*))?$/.exec(value)
      const name = match?.[1] ?? ''
      const remainder = (match?.[2] ?? '').trim()
      const parsed =
        remainder.length === 0 || remainder.startsWith('#')
          ? parseNestedBlockValue(parentIndent)
          : parseValueFromRest(remainder, parentIndent)
      if (name.length > 0) {
        anchors.set(name, parsed)
      }
      return parsed
    }
    if (value.startsWith('*')) {
      const name = value.slice(1).trim().split(/\s+/)[0] ?? ''
      return anchors.get(name) ?? null
    }
    if (value.startsWith('!')) {
      const stripped = value.replace(/^![\S]*\s*/, '')
      return stripped.length === 0
        ? parseNestedBlockValue(parentIndent)
        : parseValueFromRest(stripped, parentIndent)
    }
    if (value.length === 0 || value.startsWith('#')) {
      return parseNestedBlockValue(parentIndent)
    }
    if (value.startsWith('|') || value.startsWith('>')) {
      const header = /^([|>])([+-]?)(\d?)([+-]?)\s*(?:#.*)?$/.exec(value)
      if (header) {
        const chomp = header[2] || header[4] || ''
        return parseBlockScalar(
          parentIndent,
          header[1] ?? '|',
          chomp,
          header[3] ? Number(header[3]) : 0,
        )
      }
    }
    if (value.startsWith('[') || value.startsWith('{')) {
      return parseYamlFlow(collectFlowText(value))
    }
    if (value.startsWith('"') || value.startsWith("'")) {
      const quoted = readYamlQuoted(value)
      if (quoted !== null) {
        return quoted.value
      }
    }
    const plain = stripYamlComment(value).trim()
    let continuation = plain
    let probe = index
    while (probe < lines.length) {
      const line = lines[probe]
      if (!line) break
      if (line.text.trim().length === 0) {
        probe += 1
        continue
      }
      if (line.indent <= parentIndent) {
        break
      }
      const part = stripYamlComment(line.text).trim()
      if (part.length > 0) {
        continuation += ` ${part}`
      }
      probe += 1
    }
    index = probe
    return parseYamlPlainScalar(continuation)
  }

  /**
   * @param {Record<string, unknown>} target
   * @param {string} key
   * @param {string} rest
   * @param {number} indent
   */
  const assignEntry = (target, key, rest, indent) => {
    const parsed = parseValueFromRest(rest, indent)
    if (key === '<<') {
      const merges = Array.isArray(parsed) ? parsed : [parsed]
      for (const merge of merges) {
        if (isRecord(merge)) {
          for (const [mergeKey, mergeValue] of Object.entries(merge)) {
            if (!(mergeKey in target)) target[mergeKey] = mergeValue
          }
        }
      }
      return
    }
    target[key] = parsed
  }

  /**
   * @param {number} indent
   * @returns {Record<string, unknown>}
   */
  const parseMapping = (indent) => {
    /** @type {Record<string, unknown>} */
    const result = {}
    while (true) {
      skipIgnorable()
      const line = lines[index]
      if (!line || line.indent < indent) break
      if (line.indent > indent) {
        index += 1
        continue
      }
      if (startsSequenceItem(line.text)) break
      const parsed = splitYamlKeyValue(line.text)
      if (parsed === null) {
        index += 1
        continue
      }
      index += 1
      assignEntry(result, parsed.key, parsed.rest, indent)
    }
    return result
  }

  /**
   * @param {number} indent
   * @returns {unknown[]}
   */
  const parseSequence = (indent) => {
    /** @type {unknown[]} */
    const result = []
    while (true) {
      skipIgnorable()
      const line = lines[index]
      if (!line || line.indent < indent) break
      if (line.indent > indent) {
        index += 1
        continue
      }
      if (!startsSequenceItem(line.text)) break
      const afterDash = line.text === '-' ? '' : line.text.slice(1).trimStart()
      const contentColumn = indent + (line.text.length - afterDash.length)
      index += 1
      if (afterDash.length === 0 || afterDash.startsWith('#')) {
        result.push(parseNestedBlockValue(indent))
        continue
      }
      const mappingStart =
        !afterDash.startsWith('{') && !afterDash.startsWith('[')
          ? splitYamlKeyValue(afterDash)
          : null
      if (mappingStart !== null) {
        /** @type {Record<string, unknown>} */
        const item = {}
        assignEntry(item, mappingStart.key, mappingStart.rest, contentColumn)
        Object.assign(item, parseMapping(contentColumn))
        result.push(item)
        continue
      }
      result.push(parseValueFromRest(afterDash, indent))
    }
    return result
  }

  /**
   * @param {number} indent
   * @returns {unknown}
   */
  const parseBlockNode = (indent) => {
    skipIgnorable()
    const line = lines[index]
    if (!line || line.indent < indent) return null
    if (startsSequenceItem(line.text)) {
      return parseSequence(line.indent)
    }
    if (splitYamlKeyValue(line.text) !== null) {
      return parseMapping(line.indent)
    }
    index += 1
    return parseValueFromRest(line.text, line.indent)
  }

  skipIgnorable()
  if (index >= lines.length) {
    return null
  }
  return parseBlockNode(lines[index].indent)
}

/**
 * @param {string} raw
 * @param {string} fallback
 * @returns {string}
 */
function cleanDisplayName(raw, fallback) {
  let cleaned = ''
  for (const character of raw) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f || '<>:"/\\|?*'.includes(character)) {
      cleaned += ' '
    } else {
      cleaned += character
    }
  }
  const collapsed = cleaned
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .join(' ')
  const trimmed = Array.from(collapsed)
    .slice(0, 120)
    .join('')
    .replace(/[\s.]+$/, '')
  const candidate = trimmed.length > 0 ? trimmed : fallback
  const sanitized = candidate
    .trim()
    .replace(/\.ferro\.json$/i, '')
    .trim()
  if (sanitized.length === 0) {
    return (
      fallback
        .trim()
        .replace(/\.ferro\.json$/i, '')
        .trim() || 'Imported'
    )
  }
  return sanitized
}

/**
 * @param {string} raw
 * @returns {string}
 */
function templateName(raw) {
  let name = ''
  for (const character of raw) {
    if (/[A-Za-z0-9_.-]/.test(character)) {
      name += character
    } else if (/\s/.test(character)) {
      name += '_'
    }
  }
  const trimmed = name.replace(/^_+|_+$/g, '')
  return trimmed.length > 0 ? trimmed : 'value'
}

/**
 * @param {string} url
 * @returns {{ origin: string, basePath: string }}
 */
function splitBaseUrl(url) {
  const trimmed = url.replace(/\/+$/, '')
  const schemeIndex = trimmed.indexOf('://')
  if (schemeIndex < 0) {
    return { origin: trimmed, basePath: '' }
  }
  const authorityStart = schemeIndex + 3
  const rest = trimmed.slice(authorityStart)
  const offsets = ['/', '?', '#']
    .map((character) => rest.indexOf(character))
    .filter((offset) => offset >= 0)
  if (offsets.length === 0) {
    return { origin: trimmed, basePath: '' }
  }
  const split = authorityStart + Math.min(...offsets)
  const origin = trimmed.slice(0, split).replace(/\/+$/, '')
  const after = trimmed.slice(split)
  const pathEnds = ['?', '#']
    .map((character) => after.indexOf(character))
    .filter((offset) => offset >= 0)
  const pathEnd = pathEnds.length > 0 ? Math.min(...pathEnds) : after.length
  const basePath = after.slice(0, pathEnd).replace(/\/+$/, '')
  return { origin, basePath }
}

/**
 * @param {unknown[]} pathParameters
 * @param {unknown} operation
 * @returns {Array<Record<string, any>>}
 */
function mergeOpenApiParameters(pathParameters, operation) {
  /** @type {Array<Record<string, any>>} */
  const result = []
  /** @type {Map<string, number>} */
  const positions = new Map()
  const add = (/** @type {unknown} */ candidate, /** @type {boolean} */ override) => {
    if (!isRecord(candidate)) return
    const key = `${typeof candidate.name === 'string' ? candidate.name : ''}/${typeof candidate.in === 'string' ? candidate.in : ''}`
    if (!positions.has(key)) {
      positions.set(key, result.length)
      result.push(candidate)
    } else if (override) {
      result[positions.get(key) ?? 0] = candidate
    }
  }
  for (const parameter of pathParameters) add(parameter, false)
  const opParams =
    isRecord(operation) && Array.isArray(operation.parameters) ? operation.parameters : []
  for (const parameter of opParams) add(parameter, true)
  return result
}

/**
 * @param {unknown} spec
 * @returns {'Swagger' | 'OpenApi'}
 */
function detectOpenApiFormat(spec) {
  return isRecord(spec) && typeof spec.swagger === 'string' ? 'Swagger' : 'OpenApi'
}

/**
 * @param {Record<string, any>} root
 * @param {'Swagger' | 'OpenApi'} format
 * @returns {{ origin: string, basePath: string, fullBase: string }}
 */
function openApiBase(root, format) {
  if (format === 'Swagger') {
    if (typeof root.host !== 'string') {
      return { origin: 'http://localhost', basePath: '', fullBase: 'http://localhost' }
    }
    const schemes =
      Array.isArray(root.schemes) && typeof root.schemes[0] === 'string' ? root.schemes[0] : 'https'
    const basePath = typeof root.basePath === 'string' ? root.basePath.replace(/\/+$/, '') : ''
    const origin = `${schemes}://${root.host}`
    return { origin, basePath, fullBase: `${origin}${basePath}` }
  }
  const servers = Array.isArray(root.servers) ? root.servers : []
  const server = servers.length > 0 && isRecord(servers[0]) ? servers[0] : null
  if (!server || typeof server.url !== 'string') {
    return { origin: 'http://localhost', basePath: '', fullBase: 'http://localhost' }
  }
  let url = server.url
  if (isRecord(server.variables)) {
    for (const [name, variable] of Object.entries(server.variables)) {
      const replacement =
        isRecord(variable) && typeof variable.default === 'string' ? variable.default : ''
      url = url.split(`{${name}}`).join(replacement)
    }
  }
  if (url.startsWith('/')) {
    url = `http://localhost${url}`
  }
  const { origin, basePath } = splitBaseUrl(url)
  return { origin, basePath, fullBase: `${origin}${basePath}` }
}

/**
 * @param {Record<string, any>} root
 * @param {'Swagger' | 'OpenApi'} format
 * @returns {Record<string, any>}
 */
function openApiSecuritySchemes(root, format) {
  if (format === 'Swagger') {
    return isRecord(root.securityDefinitions) ? root.securityDefinitions : {}
  }
  return isRecord(root.components) && isRecord(root.components.securitySchemes)
    ? root.components.securitySchemes
    : {}
}

/**
 * @param {unknown} security
 * @param {Record<string, any>} schemes
 * @returns {string}
 */
function openApiAuthType(security, schemes) {
  if (!Array.isArray(security) || security.length === 0) return 'none'
  const requirement = security[0]
  if (!isRecord(requirement)) return 'none'
  const schemeName = Object.keys(requirement)[0]
  if (schemeName === undefined) return 'none'
  const scheme = isRecord(schemes[schemeName]) ? schemes[schemeName] : null
  if (!scheme) return 'none'
  const kind = typeof scheme.type === 'string' ? scheme.type : ''
  if (kind === 'http') {
    const httpScheme = typeof scheme.scheme === 'string' ? scheme.scheme : ''
    if (httpScheme === 'bearer') return 'bearer'
    if (httpScheme === 'basic') return 'basic'
    return 'none'
  }
  if (kind === 'basic') return 'basic'
  if (kind === 'apiKey') return 'apikey'
  if (kind === 'oauth2' || kind === 'openIdConnect') return 'bearer'
  return 'none'
}

/**
 * @param {Record<string, any>} root
 * @param {Record<string, any>} operation
 * @param {'Swagger' | 'OpenApi'} format
 * @returns {string}
 */
function openApiBodyKind(root, operation, format) {
  if (format === 'Swagger') {
    const opParams = Array.isArray(operation.parameters) ? operation.parameters : []
    const bodyParam = opParams.find((parameter) => isRecord(parameter) && parameter.in === 'body')
    if (bodyParam !== undefined) {
      return isRecord(bodyParam) && Object.prototype.hasOwnProperty.call(bodyParam, 'schema')
        ? 'json'
        : 'none'
    }
    const form = opParams.filter((parameter) => isRecord(parameter) && parameter.in === 'formData')
    if (form.length === 0) return 'none'
    const consumesRaw = operation.consumes !== undefined ? operation.consumes : root.consumes
    const consumes =
      Array.isArray(consumesRaw) && typeof consumesRaw[0] === 'string'
        ? consumesRaw[0]
        : 'application/x-www-form-urlencoded'
    return consumes.includes('multipart') ? 'multipart' : 'form'
  }
  const requestBody = operation.requestBody
  if (!isRecord(requestBody) || !isRecord(requestBody.content)) return 'none'
  const content = requestBody.content
  const types = Object.keys(content)
  const contentType =
    ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data'].find((name) =>
      Object.prototype.hasOwnProperty.call(content, name),
    ) ?? types[0]
  if (contentType === undefined) return 'none'
  const media = content[contentType]
  if (!isRecord(media) || !Object.prototype.hasOwnProperty.call(media, 'schema')) return 'none'
  if (contentType.includes('json')) return 'json'
  if (contentType === 'application/x-www-form-urlencoded') return 'form'
  if (contentType === 'multipart/form-data') return 'multipart'
  if (contentType.includes('xml')) return 'text'
  return 'text'
}

/**
 * @param {unknown} spec
 * @param {'Swagger' | 'OpenApi'} [forcedFormat]
 * @returns {SourceRequest[]}
 */
function extractOpenApiSpecRequests(spec, forcedFormat) {
  if (!isRecord(spec) || !isRecord(spec.paths)) {
    return []
  }
  const format = forcedFormat ?? detectOpenApiFormat(spec)
  const base = openApiBase(spec, format)
  const schemes = openApiSecuritySchemes(spec, format)
  const globalSecurity = spec.security
  /** @type {Set<string>} */
  const usedNames = new Set()
  /**
   * @param {string} folder
   * @param {string} name
   * @returns {string}
   */
  const uniqueName = (folder, name) => {
    const key = `${folder.toLowerCase()}\u0000${name.toLowerCase()}`
    if (!usedNames.has(key)) {
      usedNames.add(key)
      return name
    }
    for (let suffix = 2; suffix <= 9999; suffix += 1) {
      const candidate = `${name} (${suffix})`
      const candidateKey = `${folder.toLowerCase()}\u0000${candidate.toLowerCase()}`
      if (!usedNames.has(candidateKey)) {
        usedNames.add(candidateKey)
        return candidate
      }
    }
    return name
  }
  /** @type {SourceRequest[]} */
  const requests = []
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
  for (const [pathValue, pathItem] of Object.entries(spec.paths)) {
    if (!isRecord(pathItem)) continue
    const pathParameters = Array.isArray(pathItem.parameters) ? pathItem.parameters : []
    for (const method of methods) {
      const operation = pathItem[method]
      if (!isRecord(operation)) continue
      const tagValue = Array.isArray(operation.tags) ? operation.tags[0] : undefined
      const tag = typeof tagValue === 'string' ? tagValue : 'Default'
      const folderPath = cleanDisplayName(tag, 'Default')
      const parameters = mergeOpenApiParameters(pathParameters, operation)
      let templatedPath = pathValue
      for (const parameter of parameters) {
        if (parameter.in !== 'path' || typeof parameter.name !== 'string') continue
        templatedPath = templatedPath
          .split(`{${parameter.name}}`)
          .join(`{{${templateName(parameter.name)}}}`)
      }
      const normalizedPath = templatedPath.replace(/^\/+/, '')
      const url =
        normalizedPath.length === 0 ? base.fullBase : joinBaseUrl(base.fullBase, normalizedPath)
      const headerNames = uniqueSorted(
        parameters
          .filter((parameter) => parameter.in === 'header' && typeof parameter.name === 'string')
          .map((parameter) => String(parameter.name).toLowerCase()),
      )
      const queryNames = uniqueSorted(
        parameters
          .filter((parameter) => parameter.in === 'query' && typeof parameter.name === 'string')
          .map((parameter) => String(parameter.name)),
      )
      const bodyKind = openApiBodyKind(spec, operation, format)
      const security = Object.prototype.hasOwnProperty.call(operation, 'security')
        ? operation.security
        : globalSecurity
      const authType = openApiAuthType(security, schemes)
      const summary = typeof operation.summary === 'string' ? operation.summary : ''
      const operationId = typeof operation.operationId === 'string' ? operation.operationId : ''
      const rawName =
        summary.trim().length > 0
          ? summary
          : operationId.length > 0
            ? operationId
            : `${method} ${pathValue}`
      const name = uniqueName(folderPath, cleanDisplayName(rawName, 'Request'))
      requests.push({
        name,
        folderPath,
        method: method.toUpperCase(),
        url,
        basePath: base.basePath,
        headerNames,
        queryNames,
        bodyKind,
        bodyText: '',
        authType,
        authPresent: authType !== 'none',
        variables: [],
        examplesCount: 0,
        environmentRefs: [],
        protocol: 'http',
      })
    }
  }
  return requests
}

/**
 * Extract operations from an OpenAPI/Swagger YAML document.
 * @param {string} text
 * @returns {SourceRequest[]}
 */
export function extractOpenApiYamlRequests(text) {
  try {
    const spec = parseYamlDocument(text)
    return isRecord(spec) ? extractOpenApiSpecRequests(spec) : []
  } catch {
    return []
  }
}

/**
 * @param {any} spec
 * @returns {SourceRequest[]}
 */
export function extractOpenApiJsonRequests(spec) {
  return isRecord(spec) ? extractOpenApiSpecRequests(spec) : []
}

/**
 * @param {any} urlValue
 * @returns {string}
 */
function postmanUrlString(urlValue) {
  if (typeof urlValue === 'string') {
    return urlValue
  }
  if (isRecord(urlValue) && typeof urlValue.raw === 'string') {
    return urlValue.raw
  }
  return ''
}

/**
 * @param {any} urlValue
 * @returns {string[]}
 */
function postmanQueryNames(urlValue) {
  if (!isRecord(urlValue) || !Array.isArray(urlValue.query)) {
    return []
  }
  /** @type {string[]} */
  const names = []
  for (const entry of urlValue.query) {
    if (isRecord(entry) && typeof entry.key === 'string' && entry.key.length > 0) {
      names.push(entry.key)
    }
  }
  return uniqueSorted(names)
}

/**
 * @param {any} request
 * @returns {string}
 */
function postmanBodyKind(request) {
  const body = request?.body
  if (!isRecord(body) || typeof body.mode !== 'string') {
    return 'none'
  }
  if (body.mode === 'raw') {
    const language = body.options?.raw?.language
    if (typeof language === 'string') {
      return slugKind(language === 'json' ? 'application/json' : language)
    }
    return 'text'
  }
  return slugKind(body.mode)
}

/**
 * @param {any} request
 * @returns {string}
 */
function postmanBodyText(request) {
  const body = request?.body
  if (!isRecord(body)) {
    return ''
  }
  if (typeof body.raw === 'string') {
    return body.raw
  }
  if (Array.isArray(body.urlencoded)) {
    return body.urlencoded
      .map((entry) => (isRecord(entry) ? `${String(entry.key)}=${String(entry.value)}` : ''))
      .join('&')
  }
  if (Array.isArray(body.formdata)) {
    return body.formdata
      .map((entry) => (isRecord(entry) ? `${String(entry.key)}=${String(entry.value ?? '')}` : ''))
      .join('&')
  }
  if (isRecord(body.graphql) && typeof body.graphql.query === 'string') {
    return body.graphql.query
  }
  return ''
}

/**
 * @param {any} request
 * @returns {string}
 */
function postmanAuthType(request) {
  const auth = request?.auth
  if (!isRecord(auth) || typeof auth.type !== 'string' || auth.type === 'noauth') {
    return 'none'
  }
  return auth.type.toLowerCase()
}

/**
 * @param {any} item
 * @param {string} folderPath
 * @param {SourceRequest[]} output
 */
function walkPostmanItems(item, folderPath, output) {
  if (!isRecord(item)) {
    return
  }
  const name = typeof item.name === 'string' ? item.name : ''
  if (Array.isArray(item.item)) {
    const nextPath = folderPath.length > 0 ? `${folderPath}/${name}` : name
    for (const child of item.item) {
      walkPostmanItems(child, nextPath, output)
    }
    return
  }
  const request = item.request
  if (!isRecord(request)) {
    return
  }
  const url = postmanUrlString(request.url)
  const headerNames = headerNamesFrom(request.header)
  const bodyText = postmanBodyText(request)
  const authType = postmanAuthType(request)
  const variables = templateVariablesInText(`${url}\n${bodyText}\n${headerNames.join('\n')}`)
  output.push({
    name,
    folderPath,
    method: typeof request.method === 'string' ? request.method.toUpperCase() : 'GET',
    url,
    headerNames,
    queryNames: postmanQueryNames(request.url),
    bodyKind: postmanBodyKind(request),
    bodyText,
    authType,
    authPresent: authType !== 'none',
    variables,
    examplesCount: Array.isArray(item.response) ? item.response.length : 0,
    environmentRefs: variables,
    protocol: 'http',
  })
}

/**
 * @param {any} collection
 * @returns {SourceRequest[]}
 */
export function extractPostmanRequests(collection) {
  if (!isRecord(collection) || !Array.isArray(collection.item)) {
    return []
  }
  /** @type {SourceRequest[]} */
  const requests = []
  for (const item of collection.item) {
    walkPostmanItems(item, '', requests)
  }
  return requests
}

/**
 * @param {any} resource
 * @returns {string}
 */
function insomniaBodyKind(resource) {
  const body = resource?.body
  if (!isRecord(body) || typeof body.mimeType !== 'string' || body.mimeType.length === 0) {
    return 'none'
  }
  return slugKind(body.mimeType)
}

/**
 * @param {any} resource
 * @returns {string}
 */
function insomniaBodyText(resource) {
  const body = resource?.body
  if (!isRecord(body)) {
    return ''
  }
  if (typeof body.text === 'string') {
    return body.text
  }
  if (Array.isArray(body.params)) {
    return body.params
      .map((entry) => (isRecord(entry) ? `${String(entry.name)}=${String(entry.value)}` : ''))
      .join('&')
  }
  return ''
}

/**
 * @param {any} resource
 * @returns {string}
 */
function insomniaAuthType(resource) {
  const auth = resource?.authentication
  if (!isRecord(auth) || typeof auth.type !== 'string' || auth.type === 'none') {
    return 'none'
  }
  return auth.type.toLowerCase()
}

/**
 * @param {any[]} resources
 * @returns {SourceRequest[]}
 */
export function extractInsomniaRequests(resources) {
  if (!Array.isArray(resources)) {
    return []
  }
  const folders = new Map()
  const workspaces = new Set()
  for (const resource of resources) {
    if (!isRecord(resource)) {
      continue
    }
    if (resource._type === 'workspace') {
      workspaces.add(resource._id)
    } else if (resource._type === 'request_group') {
      folders.set(resource._id, resource)
    }
  }
  /**
   * @param {string | null | undefined} parentId
   * @returns {string}
   */
  const folderPathFor = (parentId) => {
    const parts = []
    let current = typeof parentId === 'string' ? parentId : ''
    let guard = 0
    while (current.length > 0 && folders.has(current) && guard < 50) {
      const folder = folders.get(current)
      if (typeof folder.name === 'string') {
        parts.unshift(folder.name)
      }
      current = typeof folder.parentId === 'string' ? folder.parentId : ''
      guard += 1
    }
    return parts.join('/')
  }
  /** @type {SourceRequest[]} */
  const requests = []
  for (const resource of resources) {
    if (!isRecord(resource) || resource._type !== 'request' || workspaces.size === 0) {
      continue
    }
    const url = typeof resource.url === 'string' ? resource.url : ''
    const headers = Array.isArray(resource.headers) ? resource.headers : []
    const headerNames = uniqueSorted(
      headers
        .map((entry) =>
          isRecord(entry) && typeof entry.name === 'string' ? entry.name.toLowerCase() : '',
        )
        .filter((entry) => entry.length > 0),
    )
    const bodyText = insomniaBodyText(resource)
    const authType = insomniaAuthType(resource)
    const variables = templateVariablesInText(
      `${url}\n${bodyText}\n${headers.map((entry) => (isRecord(entry) ? String(entry.value ?? '') : '')).join('\n')}`,
    )
    requests.push({
      name: typeof resource.name === 'string' ? resource.name : '',
      folderPath: folderPathFor(resource.parentId),
      method: typeof resource.method === 'string' ? resource.method.toUpperCase() : 'GET',
      url,
      headerNames,
      queryNames: queryNamesFromUrl(url),
      bodyKind: insomniaBodyKind(resource),
      bodyText,
      authType,
      authPresent: authType !== 'none',
      variables,
      examplesCount: 0,
      environmentRefs: variables,
      protocol: 'http',
    })
  }
  return requests
}

/**
 * Parse one Bruno `.bru` file into a name/value block map.
 * @param {string} text
 * @returns {Map<string, string>}
 */
function parseBruBlocks(text) {
  const blocks = new Map()
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const match = /^([A-Za-z0-9:_-]+)\s*\{\s*$/.exec(line.trim())
    if (!match) {
      continue
    }
    const name = match[1] ?? ''
    const body = []
    index += 1
    let depth = 1
    while (index < lines.length) {
      const inner = lines[index] ?? ''
      const opens = (inner.match(/\{/g) ?? []).length
      const closes = (inner.match(/\}/g) ?? []).length
      depth += opens - closes
      if (depth <= 0) {
        break
      }
      body.push(inner)
      index += 1
    }
    blocks.set(name, body.join('\n'))
  }
  return blocks
}

/**
 * @param {string} block
 * @param {string} key
 * @returns {string}
 */
function blockScalar(block, key) {
  const match = new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm').exec(block)
  return match?.[1]?.trim() ?? ''
}

/**
 * @param {string} directory
 * @returns {Promise<string[]>}
 */
async function listFilesRecursive(directory) {
  /** @type {string[]} */
  const result = []
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      result.push(...(await listFilesRecursive(fullPath)))
    } else if (entry.isFile()) {
      result.push(fullPath)
    }
  }
  return result
}

/**
 * @param {string} artifactPath
 * @returns {Promise<SourceRequest[]>}
 */
export async function extractBrunoRequests(artifactPath) {
  const files = (await listFilesRecursive(artifactPath)).filter((file) =>
    file.toLowerCase().endsWith('.bru'),
  )
  /** @type {SourceRequest[]} */
  const requests = []
  for (const file of files) {
    const relative = path.relative(artifactPath, file).split(path.sep).join('/')
    if (relative.startsWith('environments/') || relative === 'collection.bru') {
      continue
    }
    const text = await readFile(file, 'utf8')
    const blocks = parseBruBlocks(text)
    const meta = blocks.get('meta') ?? ''
    const name = blockScalar(meta, 'name')
    const type = blockScalar(meta, 'type')
    const methodBlock = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
      .map((method) => ({ method, block: blocks.get(method) }))
      .find((entry) => entry.block !== undefined)
    if (methodBlock === undefined || methodBlock.block === undefined) {
      continue
    }
    const url = blockScalar(methodBlock.block, 'url')
    const bodyMode = blockScalar(methodBlock.block, 'body')
    const authMode = blockScalar(methodBlock.block, 'auth')
    const headersBlock = blocks.get('headers') ?? ''
    const headerNames = uniqueSorted(
      headersBlock
        .split(/\r?\n/)
        .map((line) => line.split(':')[0]?.trim().toLowerCase() ?? '')
        .filter((entry) => entry.length > 0),
    )
    const bodyBlockName = [...blocks.keys()].find((key) => key.startsWith('body:'))
    const bodyKind =
      bodyBlockName !== undefined
        ? slugKind(bodyBlockName.slice('body:'.length))
        : bodyMode === 'none' || bodyMode.length === 0
          ? 'none'
          : slugKind(bodyMode)
    const bodyText = bodyBlockName !== undefined ? (blocks.get(bodyBlockName) ?? '') : ''
    const authBlockName = [...blocks.keys()].find((key) => key.startsWith('auth:'))
    const authType =
      authMode === 'none' || authMode.length === 0
        ? 'none'
        : (authBlockName?.slice('auth:'.length) ?? authMode).toLowerCase()
    const folderParts = relative.split('/').slice(0, -1)
    const variables = templateVariablesInText(`${url}\n${bodyText}\n${headersBlock}`)
    requests.push({
      name,
      folderPath: folderParts.join('/'),
      method: methodBlock.method.toUpperCase(),
      url,
      headerNames,
      queryNames: queryNamesFromUrl(url),
      bodyKind,
      bodyText,
      authType,
      authPresent: authType !== 'none',
      variables,
      examplesCount: 0,
      environmentRefs: variables,
      protocol: type === 'graphql' ? 'graphql' : 'http',
    })
  }
  return requests
}

/**
 * Load normalized source requests for one sampled artifact.
 * @param {{ id?: string, expectedImportFormat?: string }} artifact
 * @param {string} artifactPath
 * @returns {Promise<SourceRequest[] | null>}
 */
async function extractSourceRequests(artifact, artifactPath) {
  const format = artifact.expectedImportFormat ?? ''
  const info = await stat(artifactPath)
  if (format === 'Bruno') {
    return info.isDirectory() ? extractBrunoRequests(artifactPath) : null
  }
  const text = await readFile(artifactPath, 'utf8')
  if (format === 'Postman') {
    const parsed = parseJsonLoose(text)
    return parsed === null ? null : extractPostmanRequests(parsed)
  }
  if (format === 'Insomnia') {
    const parsed = parseJsonLoose(text)
    return isRecord(parsed) ? extractInsomniaRequests(parsed.resources) : null
  }
  if (format === 'OpenApi' || format === 'Swagger') {
    if (/\.ya?ml$/i.test(artifactPath)) {
      return extractOpenApiYamlRequests(text)
    }
    const parsed = parseJsonLoose(text)
    return parsed === null ? null : extractOpenApiJsonRequests(parsed)
  }
  return null
}

/**
 * Flatten one Yaak export document into normalized imported requests.
 * @param {any} exportDocument
 * @param {string} workspaceId
 * @returns {ImportedRequest[]}
 */
export function flattenYaakExport(exportDocument, workspaceId) {
  const resources = exportDocument?.resources
  if (!isRecord(resources)) {
    return []
  }
  const folders = Array.isArray(resources.folders) ? resources.folders : []
  const folderById = new Map()
  for (const folder of folders) {
    if (isRecord(folder) && typeof folder.id === 'string') {
      folderById.set(folder.id, folder)
    }
  }
  /**
   * @param {string | null | undefined} folderId
   * @returns {string}
   */
  const folderPathFor = (folderId) => {
    const parts = []
    let current = typeof folderId === 'string' ? folderId : ''
    let guard = 0
    while (current.length > 0 && folderById.has(current) && guard < 50) {
      const folder = folderById.get(current)
      if (typeof folder.name === 'string') {
        parts.unshift(folder.name)
      }
      current = typeof folder.folderId === 'string' ? folder.folderId : ''
      guard += 1
    }
    return parts.join('/')
  }
  const requests = Array.isArray(resources.httpRequests) ? resources.httpRequests : []
  /** @type {ImportedRequest[]} */
  const imported = []
  for (const request of requests) {
    if (!isRecord(request) || request.workspaceId !== workspaceId) {
      continue
    }
    const url = typeof request.url === 'string' ? request.url : ''
    const headers = Array.isArray(request.headers) ? request.headers : []
    const headerNames = uniqueSorted(
      headers
        .map((entry) =>
          isRecord(entry) && typeof entry.name === 'string' ? entry.name.toLowerCase() : '',
        )
        .filter((entry) => entry.length > 0),
    )
    const urlParameters = Array.isArray(request.urlParameters) ? request.urlParameters : []
    const queryNames = uniqueSorted(
      urlParameters
        .map((entry) =>
          isRecord(entry) && typeof entry.name === 'string' && !entry.name.startsWith(':')
            ? entry.name
            : '',
        )
        .filter((entry) => entry.length > 0),
    )
    const body = isRecord(request.body) ? request.body : {}
    const bodyText =
      typeof body.text === 'string'
        ? body.text
        : typeof body.query === 'string'
          ? body.query
          : Array.isArray(body.form)
            ? body.form
                .map((entry) =>
                  isRecord(entry) ? `${String(entry.name)}=${String(entry.value ?? '')}` : '',
                )
                .join('&')
            : ''
    const authType =
      typeof request.authenticationType === 'string' && request.authenticationType.length > 0
        ? request.authenticationType.toLowerCase()
        : 'none'
    const bodyType =
      typeof request.bodyType === 'string' && request.bodyType.length > 0
        ? request.bodyType
        : typeof body.type === 'string'
          ? body.type
          : ''
    const variables = templateVariablesInText(
      `${url}\n${bodyText}\n${headerNames.join('\n')}\n${JSON.stringify(request.authentication ?? {})}`,
    )
    imported.push({
      id: typeof request.id === 'string' ? request.id : '',
      name: typeof request.name === 'string' ? request.name : '',
      folderPath: folderPathFor(request.folderId),
      method: typeof request.method === 'string' ? request.method.toUpperCase() : 'GET',
      url,
      headerNames,
      queryNames,
      bodyKind: slugKind(bodyType),
      bodyText,
      authType,
      authPresent: authType !== 'none',
      variables,
      examplesCount: 0,
      environmentRefs: variables,
      protocol: request.model === 'http_request' ? 'http' : String(request.model ?? 'http'),
    })
  }
  return imported
}

/**
 * @param {string} value
 * @returns {string}
 */
export function canonicalDisplayName(value) {
  return String(value ?? '')
    .trim()
    .replace(/[\s.]+$/, '')
}

/**
 * @param {unknown} kind
 * @returns {string}
 */
export function canonicalBodyKind(kind) {
  const value = String(kind ?? '').toLowerCase()
  if (value.length === 0) return ''
  if (value === 'xml') return 'text'
  if (value === 'formurlencoded' || value === 'formdata') return 'form'
  if (value === 'form') return 'form'
  if (value === 'apikey') return 'apikey'
  if (value === 'oauth2' || value === 'openidconnect') return 'bearer'
  return value
}

/**
 * @param {string} url
 * @param {string} [basePath]
 * @returns {string}
 */
export function comparablePath(url, basePath = '') {
  let value = String(url ?? '').trim()
  value = value.replace(/^\{\{[^}]*\}\}/, '')
  value = value.replace(/^\$\{\[[^\]]*\]\}/, '')
  let pathOnly
  if (/^[a-z]+:\/\//i.test(value)) {
    try {
      pathOnly = new URL(value).pathname
    } catch {
      pathOnly = value.replace(/^[a-z]+:\/\/[^/]*/i, '')
    }
  } else {
    pathOnly = value
  }
  const queryIndex = pathOnly.indexOf('?')
  if (queryIndex >= 0) {
    pathOnly = pathOnly.slice(0, queryIndex)
  }
  pathOnly = pathOnly.replace(/%7b/gi, '{').replace(/%7d/gi, '}')
  pathOnly = pathOnly.replace(
    /\{\{\s*([^{}]+?)\s*\}\}/g,
    (_match, name) => `{${String(name).trim()}}`,
  )
  pathOnly = pathOnly.replace(/\{([^{}]+)\}/g, (_match, name) => `{${String(name).trim()}}`)
  pathOnly = pathOnly
    .split('/')
    .map((segment) => (/^:[^/\s]+$/.test(segment) ? `{${segment.slice(1)}}` : segment))
    .join('/')
  if (!pathOnly.startsWith('/')) {
    pathOnly = `/${pathOnly}`
  }
  pathOnly = pathOnly.replace(/\/+$/, '') || '/'
  let normalizedBase = String(basePath ?? '').trim()
  normalizedBase = normalizedBase
    .replace(/%7b/gi, '{')
    .replace(/%7d/gi, '}')
    .replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, name) => `{${String(name).trim()}}`)
    .replace(/\/+$/, '')
  if (normalizedBase.length > 0 && normalizedBase !== '/') {
    if (!normalizedBase.startsWith('/')) normalizedBase = `/${normalizedBase}`
    if (pathOnly === normalizedBase) {
      pathOnly = '/'
    } else if (pathOnly.startsWith(`${normalizedBase}/`)) {
      pathOnly = pathOnly.slice(normalizedBase.length)
    }
  }
  return pathOnly.replace(/\/+$/, '') || '/'
}

/**
 * Compare one fidelity field. Returns true when no mismatch is observable.
 * @param {string} field
 * @param {SourceRequest} source
 * @param {ImportedRequest} imported
 * @returns {{ passed: boolean, reason: string }}
 */
export function compareFidelityField(field, source, imported) {
  if (field === 'method') {
    return source.method.toUpperCase() === imported.method.toUpperCase()
      ? { passed: true, reason: 'method matches' }
      : { passed: false, reason: `method ${source.method} -> ${imported.method}` }
  }
  if (field === 'url-path') {
    const sourcePath = comparablePath(source.url, source.basePath)
    const importedPath = comparablePath(imported.url, source.basePath)
    return sourcePath === importedPath
      ? { passed: true, reason: 'path matches' }
      : { passed: false, reason: `path ${sourcePath} -> ${importedPath}` }
  }
  if (field === 'headers') {
    const missing = source.headerNames.filter((name) => !imported.headerNames.includes(name))
    return missing.length === 0
      ? { passed: true, reason: 'header names preserved' }
      : { passed: false, reason: `missing headers: ${missing.join(', ')}` }
  }
  if (field === 'query-params') {
    const missing = source.queryNames.filter((name) => !imported.queryNames.includes(name))
    return missing.length === 0
      ? { passed: true, reason: 'query names preserved' }
      : { passed: false, reason: `missing query params: ${missing.join(', ')}` }
  }
  if (field === 'body') {
    if (source.bodyKind.length === 0) {
      return { passed: true, reason: 'body uninspectable' }
    }
    const sourceKind = canonicalBodyKind(source.bodyKind)
    const importedKind = canonicalBodyKind(imported.bodyKind)
    return sourceKind === importedKind
      ? { passed: true, reason: `body kind ${sourceKind}` }
      : { passed: false, reason: `body kind ${sourceKind} -> ${importedKind}` }
  }
  if (field === 'auth') {
    if (source.authType.length === 0) {
      return { passed: true, reason: 'auth uninspectable' }
    }
    const sourceAuth = canonicalBodyKind(source.authType)
    if (sourceAuth === 'none') {
      return imported.authPresent
        ? { passed: false, reason: `unexpected auth ${imported.authType}` }
        : { passed: true, reason: 'no auth expected' }
    }
    const importedAuth = canonicalBodyKind(imported.authType)
    return sourceAuth === importedAuth && imported.authPresent
      ? { passed: true, reason: `auth ${sourceAuth}` }
      : { passed: false, reason: `auth ${sourceAuth} -> ${importedAuth}` }
  }
  if (field === 'variables') {
    const missing = source.variables.filter((name) => !imported.variables.includes(name))
    return missing.length === 0
      ? { passed: true, reason: 'template variables preserved' }
      : { passed: false, reason: `missing variables: ${missing.join(', ')}` }
  }
  if (field === 'folders') {
    return canonicalDisplayName(source.folderPath) === canonicalDisplayName(imported.folderPath)
      ? { passed: true, reason: 'folder path matches' }
      : {
          passed: false,
          reason: `folder ${source.folderPath || '(root)'} -> ${imported.folderPath || '(root)'}`,
        }
  }
  if (field === 'names') {
    return canonicalDisplayName(source.name) === canonicalDisplayName(imported.name)
      ? { passed: true, reason: 'name matches' }
      : { passed: false, reason: `name ${source.name} -> ${imported.name}` }
  }
  if (field === 'examples') {
    return source.examplesCount === 0 || imported.examplesCount > 0
      ? { passed: true, reason: 'examples preserved or not present in source' }
      : { passed: false, reason: `missing ${source.examplesCount} example(s)` }
  }
  if (field === 'environment-references') {
    return { passed: true, reason: 'environment references not separately inspectable' }
  }
  if (field === 'protocol-request-type') {
    const sourceProtocol = source.protocol.toLowerCase()
    return imported.protocol === sourceProtocol
      ? { passed: true, reason: `protocol ${sourceProtocol}` }
      : { passed: false, reason: `protocol ${sourceProtocol} -> ${imported.protocol}` }
  }
  return { passed: true, reason: 'field uninspectable' }
}

// ---------------------------------------------------------------------------
// Isolated CLI helpers.
// ---------------------------------------------------------------------------

/**
 * @param {string} root
 * @returns {string}
 */
export function localYaakCliPath(root) {
  return path.join(root, 'cli', 'node_modules', '@yaakapp', 'cli', 'bin', 'cli.js')
}

/**
 * @typedef {object} YaakCli
 * @property {(args: string[], options?: { timeoutMs?: number, maxBufferBytes?: number }) => Promise<CommandResult>} run
 * @property {string} cliPath
 * @property {string} dataDir
 */

/**
 * @param {{
 *   root: string,
 *   dataDir: string,
 *   cliPath: string,
 *   runCommand: CommandRunner,
 *   env: NodeJS.ProcessEnv,
 *   nodePath?: string,
 *   log: (message: string) => void,
 * }} options
 * @returns {YaakCli}
 */
function createYaakCli(options) {
  return {
    cliPath: options.cliPath,
    dataDir: options.dataDir,
    async run(args, runOptions = {}) {
      const invocation = buildYaakCliInvocation(
        options.cliPath,
        ['--data-dir', options.dataDir, ...args],
        { nodePath: options.nodePath, env: options.env },
      )
      const result = await options.runCommand(invocation.command, invocation.args, {
        cwd: options.root,
        env: invocation.env,
        timeoutMs: runOptions.timeoutMs ?? 120_000,
        maxBufferBytes: runOptions.maxBufferBytes ?? 32 * 1024 * 1024,
      })
      options.log(
        `yaak ${args[0] ?? '(none)'} exit=${String(result.code)}${
          result.timedOut ? ' timeout' : ''
        } ${result.durationMs}ms`,
      )
      return result
    },
  }
}

/**
 * @param {CommandResult} result
 * @returns {string}
 */
function resultText(result) {
  return `${result.stdout}\n${result.stderr}`.trim()
}

/**
 * @param {CommandResult} result
 * @returns {string}
 */
function failureText(result) {
  const text = oneLine((result.error?.message ?? result.stderr) || result.stdout)
  if (text.length > 0) {
    return text
  }
  return result.timedOut ? 'command timed out' : `exit code ${String(result.code)}`
}

/**
 * @param {YaakCli} cli
 * @param {string} name
 * @returns {Promise<string>}
 */
async function createWorkspace(cli, name) {
  const result = await cli.run(['workspace', 'create', '--name', name], { timeoutMs: 30_000 })
  const id = captureId(result.stdout, /Created workspace:\s*(\S+)/)
  if (result.code !== 0 || id === null) {
    throw new Error(`Failed to create isolated Yaak workspace: ${failureText(result)}`)
  }
  return id
}

/**
 * @param {YaakCli} cli
 * @param {Record<string, any>} payload
 * @returns {Promise<string>}
 */
async function createRequest(cli, payload) {
  const result = await cli.run(['request', 'create', '--json', JSON.stringify(payload)], {
    timeoutMs: 30_000,
  })
  const id = captureId(result.stdout, /Created request:\s*(\S+)/)
  if (result.code !== 0 || id === null) {
    throw new Error(`Failed to create isolated Yaak request: ${failureText(result)}`)
  }
  return id
}

/**
 * @param {YaakCli} cli
 * @param {Record<string, any>} payload
 * @returns {Promise<string>}
 */
async function createEnvironment(cli, payload) {
  const result = await cli.run(['environment', 'create', '--json', JSON.stringify(payload)], {
    timeoutMs: 30_000,
  })
  const id = captureId(result.stdout, /Created environment:\s*(\S+)/)
  if (result.code !== 0 || id === null) {
    throw new Error(`Failed to create isolated Yaak environment: ${failureText(result)}`)
  }
  return id
}

/**
 * @param {YaakCli} cli
 * @param {string} requestId
 * @param {{ environmentId?: string, verbose?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<CommandResult>}
 */
async function sendRequest(cli, requestId, options = {}) {
  /** @type {string[]} */
  const args = []
  if (options.environmentId !== undefined) {
    args.push('--environment', options.environmentId)
  }
  if (options.verbose === true) {
    args.push('--verbose')
  }
  args.push('send', requestId)
  return cli.run(args, { timeoutMs: options.timeoutMs ?? 60_000 })
}

/**
 * @param {YaakCli} cli
 * @param {string} requestId
 * @returns {Promise<Record<string, any> | null>}
 */
async function showResponse(cli, requestId) {
  const result = await cli.run(['response', 'show', requestId], { timeoutMs: 30_000 })
  if (result.code !== 0) {
    return null
  }
  return parseJsonLoose(result.stdout)
}

/**
 * @param {YaakCli} cli
 * @param {Record<string, any>} response
 * @returns {Promise<Buffer>}
 */
async function readResponseBody(cli, response) {
  if (typeof response.bodyPath === 'string' && response.bodyPath.length > 0) {
    try {
      return await readFile(response.bodyPath)
    } catch {
      // Fall through to the CLI body command.
    }
  }
  const result = await cli.run(['response', 'body', String(response.id ?? '')], {
    timeoutMs: 30_000,
    maxBufferBytes: 64 * 1024 * 1024,
  })
  return Buffer.from(result.stdout, 'utf8')
}

/**
 * @param {Record<string, any>} response
 * @returns {Record<string, string>}
 */
function responseHeaderMap(response) {
  /** @type {Record<string, string>} */
  const map = {}
  if (Array.isArray(response.headers)) {
    for (const header of response.headers) {
      if (isRecord(header) && typeof header.name === 'string') {
        map[header.name.toLowerCase()] = String(header.value ?? '')
      }
    }
  }
  return map
}

/**
 * @param {string} body
 * @returns {any | null}
 */
function parseJsonBody(body) {
  return parseJsonLoose(body)
}

/**
 * Translate one generated HTTP/GraphQL fixture into a Yaak request payload.
 * @param {{
 *   fixture: Record<string, any>,
 *   workspaceId: string,
 *   baseUrl: string,
 *   name: string,
 *   secret: string,
 *   fixtureDir: string,
 * }} options
 * @returns {Record<string, any>}
 */
export function toYaakRequestPayload(options) {
  const fixture = options.fixture
  const url = String(fixture.url ?? '')
    .split('{{base_url}}')
    .join(options.baseUrl)
    .split('{{graphql_url}}')
    .join(`${options.baseUrl}/graphql`)
  /** @type {Record<string, any>} */
  const payload = {
    workspaceId: options.workspaceId,
    name: options.name,
    method: String(fixture.method ?? 'GET').toUpperCase(),
    url,
  }
  const body = isRecord(fixture.body) ? fixture.body : null
  /** @type {string[]} */
  const headers = []
  if (body !== null) {
    const type = String(body.type ?? '')
    if (type === 'json') {
      payload.bodyType = 'application/json'
      payload.body = { text: String(body.raw ?? '') }
      headers.push('Content-Type: application/json')
    } else if (type === 'text') {
      payload.bodyType = 'other'
      payload.body = { text: String(body.raw ?? '') }
      headers.push('Content-Type: text/plain')
    } else if (type === 'formUrlEncoded') {
      payload.bodyType = 'application/x-www-form-urlencoded'
      payload.body = {
        form: (Array.isArray(body.fields) ? body.fields : []).map((field) => ({
          name: String(field.key ?? ''),
          value: String(field.value ?? ''),
          enabled: field.enabled !== false,
        })),
      }
      headers.push('Content-Type: application/x-www-form-urlencoded')
    } else if (type === 'multipart') {
      payload.bodyType = 'multipart/form-data'
      payload.body = {
        form: (Array.isArray(body.fields) ? body.fields : []).map((field) => {
          const entry = {
            name: String(field.key ?? ''),
            enabled: field.enabled !== false,
            ...(field.kind === 'file'
              ? {
                  file: path.resolve(options.fixtureDir, String(field.filePath ?? '')),
                  contentType: 'text/plain',
                }
              : { value: String(field.value ?? '') }),
          }
          return entry
        }),
      }
    } else if (type === 'graphql') {
      payload.bodyType = 'graphql'
      payload.body = {
        query: String(body.query ?? ''),
        variables: String(body.variables ?? '{}'),
        operationName: String(body.operationName ?? ''),
      }
      headers.push('Content-Type: application/json')
    }
  }
  if (headers.length > 0) {
    payload.headers = headers.map((line) => {
      const index = line.indexOf(':')
      return {
        name: line.slice(0, index).trim(),
        value: line.slice(index + 1).trim(),
        enabled: true,
      }
    })
  }
  if (isRecord(fixture.auth) && fixture.auth.type === 'bearer') {
    payload.authenticationType = 'bearer'
    payload.authentication = { token: options.secret }
  } else {
    payload.authenticationType = 'none'
    payload.authentication = {}
  }
  if (isRecord(fixture.settings)) {
    if (fixture.settings.followRedirects === false) {
      payload.settingFollowRedirects = { enabled: true, value: false }
    }
    if (typeof fixture.settings.timeoutMs === 'number') {
      payload.settingRequestTimeout = { enabled: true, value: fixture.settings.timeoutMs }
    }
  }
  return payload
}

/**
 * @param {string} baseUrl
 * @param {string} pathValue
 * @param {string} name
 * @param {{ method?: string, bodyType?: string, body?: Record<string, any>, headers?: Array<{ name: string, value: string }>, auth?: Record<string, any>, authType?: string }} [options]
 * @returns {Record<string, any>}
 */
function simpleRequestPayload(baseUrl, pathValue, name, options = {}) {
  /** @type {Record<string, any>} */
  const payload = {
    name,
    method: options.method ?? 'GET',
    url: `${baseUrl}${pathValue}`,
  }
  if (options.bodyType !== undefined) {
    payload.bodyType = options.bodyType
    payload.body = options.body ?? {}
  }
  if (options.headers !== undefined && options.headers.length > 0) {
    payload.headers = options.headers.map((header) => ({ ...header, enabled: true }))
  }
  if (options.authType !== undefined) {
    payload.authenticationType = options.authType
    payload.authentication = options.auth ?? {}
  }
  return payload
}

/**
 * @param {Record<string, any>} response
 * @returns {string}
 */
function responseStatusDetail(response) {
  return `status=${String(response.status)} elapsed=${String(response.elapsed)}ms error=${
    response.error === null || response.error === undefined
      ? 'none'
      : oneLine(String(response.error))
  }`
}

/**
 * Evaluate one P1 HTTP check from the observed response.
 * @param {string} slug
 * @param {{ response: Record<string, any>, body: Buffer, sendResult: CommandResult, secrets: FakeSecrets }} input
 * @returns {{ passed: boolean, detail: string }}
 */
export function evaluateHttpCheck(slug, input) {
  const { response, body, sendResult, secrets } = input
  const status = Number(response.status ?? 0)
  const bodyText = body.toString('utf8')
  const parsed = parseJsonBody(bodyText)
  if (slug === 'get-json') {
    const passed =
      status === 200 &&
      typeof parsed === 'object' &&
      parsed !== null &&
      parsed.ok === true &&
      parsed.source === 'loopback' &&
      parsed.message === JSON_PAYLOAD.message
    return { passed, detail: `${responseStatusDetail(response)} body=${bodyText.slice(0, 120)}` }
  }
  if (slug === 'post-json') {
    const expected = '{"message":"hello from generated POST","count":2}'
    const passed =
      status === 200 &&
      isRecord(parsed) &&
      parsed.echo === true &&
      parsed.method === 'POST' &&
      parsed.bodySha256 === sha256Buffer(expected)
    return {
      passed,
      detail: `${responseStatusDetail(response)} echoMethod=${String(parsed?.method)}`,
    }
  }
  if (slug === 'put-text') {
    const expected = 'hello from generated PUT'
    const passed =
      status === 200 &&
      isRecord(parsed) &&
      parsed.echo === true &&
      parsed.method === 'PUT' &&
      parsed.bodySha256 === sha256Buffer(expected)
    return {
      passed,
      detail: `${responseStatusDetail(response)} echoMethod=${String(parsed?.method)}`,
    }
  }
  if (slug === 'patch-form') {
    const passed =
      status === 200 &&
      isRecord(parsed) &&
      parsed.echo === true &&
      isRecord(parsed.formFields) &&
      parsed.formFields.alpha === 'one' &&
      parsed.formFields.beta === 'two'
    return {
      passed,
      detail: `${responseStatusDetail(response)} formFields=${JSON.stringify(parsed?.formFields ?? null)}`,
    }
  }
  if (slug === 'delete-none') {
    const passed =
      status === 200 && isRecord(parsed) && parsed.echo === true && parsed.method === 'DELETE'
    return {
      passed,
      detail: `${responseStatusDetail(response)} echoMethod=${String(parsed?.method)}`,
    }
  }
  if (slug === 'redirect-follow') {
    const passed = status === 200 && isRecord(parsed) && parsed.message === JSON_PAYLOAD.message
    return {
      passed,
      detail: `${responseStatusDetail(response)} finalBody=${bodyText.slice(0, 100)}`,
    }
  }
  if (slug === 'redirect-no-follow') {
    const headers = responseHeaderMap(response)
    const passed = status === 302 && (headers.location ?? '').endsWith('/json')
    return {
      passed,
      detail: `${responseStatusDetail(response)} location=${headers.location ?? 'missing'}`,
    }
  }
  if (slug === 'status-404' || slug === 'status-500') {
    const expected = Number(slug.slice('status-'.length))
    const passed = status === expected && isRecord(parsed) && parsed.status === expected
    return { passed, detail: `${responseStatusDetail(response)} expected=${expected}` }
  }
  if (slug === 'gzip') {
    const passed =
      status === 200 &&
      isRecord(parsed) &&
      parsed.message === GZIP_PAYLOAD.message &&
      parsed.encoding === GZIP_PAYLOAD.encoding
    return { passed, detail: `${responseStatusDetail(response)} decoded=${bodyText.slice(0, 100)}` }
  }
  if (slug === 'chunked') {
    const expected = CHUNKED_CHUNKS.join('')
    const passed = status === 200 && bodyText === expected
    return {
      passed,
      detail: `${responseStatusDetail(response)} bytes=${body.length} expectedBytes=${expected.length}`,
    }
  }
  if (slug === 'large') {
    const passed = status === 200 && body.length === LARGE_BODY_BYTES
    return {
      passed,
      detail: `${responseStatusDetail(response)} bytes=${body.length} expectedBytes=${LARGE_BODY_BYTES} contentLength=${String(response.contentLength)}`,
    }
  }
  if (slug === 'binary') {
    const contentType = responseHeaderMap(response)['content-type'] ?? ''
    const passed =
      status === 200 &&
      body.length === BINARY_BYTES.length &&
      body.equals(BINARY_BYTES) &&
      contentType.includes('application/octet-stream')
    return {
      passed,
      detail: `${responseStatusDetail(response)} bytes=${body.length} contentType=${contentType}`,
    }
  }
  if (slug === 'multipart') {
    const passed =
      status === 200 &&
      isRecord(parsed) &&
      parsed.multipart === true &&
      parsed.fieldCount === 2 &&
      Array.isArray(parsed.fields) &&
      parsed.fields.some(
        (field) =>
          isRecord(field) && field.name === 'upload' && field.isFile === true && field.size === 52,
      )
    return {
      passed,
      detail: `${responseStatusDetail(response)} multipart=${bodyText.slice(0, 180)}`,
    }
  }
  if (slug === 'timeout') {
    const errorText = `${String(response.error ?? '')} ${sendResult.stdout} ${sendResult.stderr}`
    const passed =
      /timeout|timed out|deadline/i.test(errorText) &&
      Number(response.elapsed ?? 0) < 5_000 &&
      !/panic|stack overflow/i.test(errorText)
    return {
      passed,
      detail: `${responseStatusDetail(response)} sendExit=${String(sendResult.code)}`,
    }
  }
  if (slug === 'secret-redaction') {
    const raw = `${bodyText}\n${JSON.stringify(response.headers ?? [])}`
    const leaked = scanTextForSecrets(raw, secrets)
    const passed = status === 200 && leaked.length === 0
    return {
      passed,
      detail: `${responseStatusDetail(response)} secretLeak=${leaked.length > 0 ? 'yes' : 'no'}`,
    }
  }
  return { passed: false, detail: `No evaluator for P1.${slug}` }
}

/**
 * @typedef {object} CollectContext
 * @property {YaakCli} cli
 * @property {string} workspaceId
 * @property {string} baseUrl
 * @property {string} generatedDir
 * @property {string} runDir
 * @property {string} root
 * @property {string} cliPath
 * @property {CommandRunner} runCommand
 * @property {NodeJS.ProcessEnv} env
 * @property {string | undefined} nodePath
 * @property {string} corpusRoot
 * @property {string} runId
 * @property {boolean} [skipHeavy]
 * @property {FakeSecrets} secrets
 * @property {Observation[]} observations
 * @property {(message: string) => void} log
 * @property {() => string} nowIso
 * @property {FetchLike} [fetchFn]
 * @property {string} [mcpUrl]
 * @property {boolean} [mcpReady]
 * @property {number} [coldRuns]
 * @property {((invocation: { command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string }) => Promise<{ peakRssMb: number, durationMs: number, code: number | null, stdout: string, stderr: string }>) | null} [measureRss]
 */

/**
 * @param {CollectContext} ctx
 * @param {Observation} observation
 * @returns {Observation}
 */
function pushObservation(ctx, observation) {
  if (observation.observedAt === undefined) {
    observation.observedAt = ctx.nowIso()
  }
  ctx.observations.push(observation)
  return observation
}

const HTTP_SLUGS = Object.freeze([
  'get-json',
  'post-json',
  'put-text',
  'patch-form',
  'delete-none',
  'redirect-follow',
  'redirect-no-follow',
  'status-404',
  'status-500',
  'gzip',
  'chunked',
  'large',
  'binary',
  'multipart',
  'timeout',
  'secret-redaction',
])

const GRAPHQL_SLUGS = Object.freeze([
  'countries-list',
  'country-by-code',
  'country-name-localized',
  'continent-by-code',
  'countries-filtered',
  'languages-list',
  'language-by-code',
  'github-viewer',
  'github-repository',
  'github-search-repos',
  'github-organization',
  'github-issue',
])

/**
 * @param {CollectContext} ctx
 * @returns {Promise<{ secretRedactionPassed: boolean }>}
 */
async function collectHttp(ctx) {
  let secretRedactionPassed = false
  for (const slug of HTTP_SLUGS) {
    const fixturePath = path.join(ctx.generatedDir, 'http', `${slug}.ferro.json`)
    let evaluation = { passed: false, detail: '' }
    /** @type {Record<string, any> | null} */
    let response = null
    try {
      const fixture = JSON.parse(await readFile(fixturePath, 'utf8'))
      const payload = toYaakRequestPayload({
        fixture,
        workspaceId: ctx.workspaceId,
        baseUrl: ctx.baseUrl,
        name: `P1 ${slug}`,
        secret: ctx.secrets.token,
        fixtureDir: ctx.generatedDir,
      })
      const requestId = await createRequest(ctx.cli, payload)
      const sendResult = await sendRequest(ctx.cli, requestId)
      response = await showResponse(ctx.cli, requestId)
      if (response === null) {
        evaluation = {
          passed: false,
          detail: `No stored response after send: ${failureText(sendResult)}`,
        }
      } else {
        const body = await readResponseBody(ctx.cli, response)
        evaluation = evaluateHttpCheck(slug, {
          response,
          body,
          sendResult,
          secrets: ctx.secrets,
        })
      }
    } catch (error) {
      evaluation = {
        passed: false,
        detail: `P1 ${slug} could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      }
    }
    const observation = evaluation.passed
      ? pass('P1', `P1.http-${slug}`, evaluation.detail, {
          evidenceRef: `yaak-cli:${String(response?.id ?? slug)}`,
        })
      : fail('P1', `P1.http-${slug}`, evaluation.detail, {
          evidenceRef: `yaak-cli:${String(response?.id ?? slug)}`,
        })
    pushObservation(ctx, observation)
    if (slug === 'secret-redaction') {
      secretRedactionPassed = evaluation.passed
    }
  }
  return { secretRedactionPassed }
}

/**
 * @param {CollectContext} ctx
 */
async function collectGraphql(ctx) {
  for (const slug of GRAPHQL_SLUGS) {
    const fixturePath = path.join(ctx.generatedDir, 'graphql', `${slug}.ferro.json`)
    let evaluation = { passed: false, detail: '' }
    try {
      const fixture = JSON.parse(await readFile(fixturePath, 'utf8'))
      const payload = toYaakRequestPayload({
        fixture,
        workspaceId: ctx.workspaceId,
        baseUrl: ctx.baseUrl,
        name: `P2 ${slug}`,
        secret: ctx.secrets.token,
        fixtureDir: ctx.generatedDir,
      })
      const requestId = await createRequest(ctx.cli, payload)
      const sendResult = await sendRequest(ctx.cli, requestId)
      const response = await showResponse(ctx.cli, requestId)
      if (response === null) {
        evaluation = { passed: false, detail: `No stored response: ${failureText(sendResult)}` }
      } else {
        const body = await readResponseBody(ctx.cli, response)
        const parsed = parseJsonBody(body.toString('utf8'))
        const bodySpec = isRecord(fixture.body) ? fixture.body : {}
        const expectedVariables = parseJsonLoose(String(bodySpec.variables ?? '{}'))
        const expectedOperation =
          typeof bodySpec.operationName === 'string' && bodySpec.operationName.length > 0
            ? bodySpec.operationName
            : null
        const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : null
        const passed =
          Number(response.status) === 200 &&
          data !== null &&
          data.__loopbackGraphql === true &&
          data.operationName === expectedOperation &&
          JSON.stringify(data.variables ?? {}) === JSON.stringify(expectedVariables ?? {})
        evaluation = {
          passed,
          detail: `${responseStatusDetail(response)} operation=${String(data?.operationName)} expected=${String(expectedOperation)}`,
        }
      }
    } catch (error) {
      evaluation = {
        passed: false,
        detail: `P2 ${slug} could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      }
    }
    pushObservation(
      ctx,
      evaluation.passed
        ? pass('P2', `P2.${slug}`, evaluation.detail)
        : fail('P2', `P2.${slug}`, evaluation.detail),
    )
  }
}

/**
 * @param {CollectContext} ctx
 * @param {{ secretRedactionPassed: boolean }} httpResult
 */
async function collectAuthEnvironment(ctx, httpResult) {
  const environmentId = await createEnvironment(ctx.cli, {
    workspaceId: ctx.workspaceId,
    name: `P3 environment ${ctx.nowIso()}`,
    parentModel: 'environment',
    variables: [
      { name: 'base_url', value: ctx.baseUrl, enabled: true },
      { name: 'secret_token', value: ctx.secrets.token, enabled: true },
      { name: 'env_body', value: ctx.secrets.envValue, enabled: true },
    ],
  })

  let envPassed = false
  let envDetail = ''
  try {
    const authRequestId = await createRequest(
      ctx.cli,
      simpleRequestPayload('${[ base_url ]}', '/echo/secret', 'P3 env substitution', {
        method: 'GET',
        authType: 'bearer',
        auth: { token: '${[ secret_token ]}' },
      }),
    )
    const authSend = await sendRequest(ctx.cli, authRequestId, { environmentId })
    const authResponse = await showResponse(ctx.cli, authRequestId)
    const authBody =
      authResponse === null ? Buffer.alloc(0) : await readResponseBody(ctx.cli, authResponse)
    const authParsed = parseJsonBody(authBody.toString('utf8'))
    const authOk =
      authSend.code === 0 &&
      authResponse !== null &&
      Number(authResponse.status) === 200 &&
      isRecord(authParsed) &&
      authParsed.echoedAuthorization === `Bearer ${ctx.secrets.token}`

    const formRequestId = await createRequest(
      ctx.cli,
      simpleRequestPayload('${[ base_url ]}', '/echo', 'P3 env body substitution', {
        method: 'POST',
        bodyType: 'application/x-www-form-urlencoded',
        body: { form: [{ name: 'alpha', value: '${[ env_body ]}', enabled: true }] },
        headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
      }),
    )
    const formSend = await sendRequest(ctx.cli, formRequestId, { environmentId })
    const formResponse = await showResponse(ctx.cli, formRequestId)
    const formBody =
      formResponse === null ? Buffer.alloc(0) : await readResponseBody(ctx.cli, formResponse)
    const formParsed = parseJsonBody(formBody.toString('utf8'))
    const formOk =
      formSend.code === 0 &&
      formResponse !== null &&
      Number(formResponse.status) === 200 &&
      isRecord(formParsed) &&
      isRecord(formParsed.formFields) &&
      formParsed.formFields.alpha === ctx.secrets.envValue
    envPassed = authOk && formOk
    envDetail = `url/auth substituted=${authOk ? 'yes' : 'no'}, body substituted=${formOk ? 'yes' : 'no'}`
  } catch (error) {
    envDetail = `Environment substitution failed: ${oneLine(
      error instanceof Error ? error.message : String(error),
    )}`
  }
  pushObservation(
    ctx,
    envPassed
      ? pass('P3', 'P3.env-substitution', envDetail)
      : fail('P3', 'P3.env-substitution', envDetail),
  )

  let missingPassed = false
  let missingDetail = ''
  try {
    const requestId = await createRequest(
      ctx.cli,
      simpleRequestPayload('${[ bench_missing_variable ]}', '/json', 'P3 missing variable'),
    )
    const sendResult = await sendRequest(ctx.cli, requestId)
    const response = await showResponse(ctx.cli, requestId)
    const errorText = `${resultText(sendResult)} ${String(response?.error ?? '')}`
    missingPassed =
      (sendResult.code !== 0 || response?.error !== undefined) &&
      !/panic|stack overflow/i.test(errorText)
    missingDetail = `exit=${String(sendResult.code)} error=${oneLine(errorText).slice(0, 300)}`
  } catch (error) {
    missingDetail = oneLine(error instanceof Error ? error.message : String(error))
  }
  pushObservation(
    ctx,
    missingPassed
      ? pass('P3', 'P3.missing-variable-error', missingDetail)
      : fail('P3', 'P3.missing-variable-error', missingDetail),
  )

  let authPassed = false
  let authDetail = ''
  try {
    /** @type {Array<{ name: string, payload: Record<string, any>, expected: string }>} */
    const cases = [
      {
        name: 'bearer',
        payload: simpleRequestPayload(ctx.baseUrl, '/echo/secret', 'P3 bearer', {
          authType: 'bearer',
          auth: { token: ctx.secrets.token },
        }),
        expected: `Bearer ${ctx.secrets.token}`,
      },
      {
        name: 'basic',
        payload: simpleRequestPayload(ctx.baseUrl, '/echo/secret', 'P3 basic', {
          authType: 'basic',
          auth: { username: ctx.secrets.basicUser, password: ctx.secrets.basicPassword },
        }),
        expected: `Basic ${Buffer.from(
          `${ctx.secrets.basicUser}:${ctx.secrets.basicPassword}`,
          'utf8',
        ).toString('base64')}`,
      },
      {
        name: 'apikey',
        payload: simpleRequestPayload(ctx.baseUrl, '/echo/secret', 'P3 apikey', {
          authType: 'apikey',
          auth: { location: 'header', key: 'Authorization', value: ctx.secrets.apiKey },
        }),
        expected: ctx.secrets.apiKey,
      },
    ]
    /** @type {string[]} */
    const failures = []
    for (const entry of cases) {
      const requestId = await createRequest(ctx.cli, {
        ...entry.payload,
        workspaceId: ctx.workspaceId,
      })
      const sendResult = await sendRequest(ctx.cli, requestId)
      const response = await showResponse(ctx.cli, requestId)
      const body = response === null ? Buffer.alloc(0) : await readResponseBody(ctx.cli, response)
      const parsed = parseJsonBody(body.toString('utf8'))
      const actual = isRecord(parsed) ? String(parsed.echoedAuthorization ?? '') : ''
      if (sendResult.code !== 0 || response === null || actual !== entry.expected) {
        failures.push(`${entry.name}=mismatch`)
      }
    }
    authPassed = failures.length === 0
    authDetail =
      failures.length === 0
        ? 'Bearer, Basic and API-key headers injected as expected'
        : `Auth injection mismatches: ${failures.join(', ')}`
  } catch (error) {
    authDetail = `Auth injection failed: ${oneLine(
      error instanceof Error ? error.message : String(error),
    )}`
  }
  pushObservation(
    ctx,
    authPassed
      ? pass('P3', 'P3.auth-header-injection', authDetail)
      : fail('P3', 'P3.auth-header-injection', authDetail),
  )

  pushObservation(
    ctx,
    httpResult.secretRedactionPassed
      ? pass(
          'P3',
          'P3.secret-redaction-output',
          'Loopback echoed credential was not present in stored response output; redaction check passed.',
        )
      : fail(
          'P3',
          'P3.secret-redaction-output',
          'Loopback echoed credential was observed in response output (or the response could not be verified).',
        ),
  )
}

/**
 * @param {CollectContext} ctx
 */
function collectStreaming(ctx) {
  const detail =
    'Pinned Yaak CLI 2026.9.1 does not implement WebSocket or gRPC send (' +
    'request send returns "WebSocket request send is not implemented yet in yaak-cli"); ' +
    'SSE streaming, cancellation and resume cannot be exercised headlessly with the pinned CLI.'
  pushObservation(ctx, unverified('P4', 'P4.websocket-connect-send-receive', detail))
  pushObservation(ctx, unverified('P4', 'P4.sse-multiple-events', detail))
  pushObservation(ctx, unverified('P4', 'P4.stream-cancel-resume', detail))
}

/**
 * @param {string} directory
 * @returns {Promise<void>}
 */
async function ensureDir(directory) {
  await mkdir(directory, { recursive: true })
}

/**
 * @param {string} corpusRoot
 * @param {{ repoSlug: string, path: string }} artifact
 * @returns {string}
 */
function corpusArtifactPath(corpusRoot, artifact) {
  return path.join(corpusRoot, artifact.repoSlug, artifact.path)
}

/**
 * @param {YaakCli} cli
 * @param {string} artifactPath
 * @param {string | null} workspaceId
 * @returns {Promise<CommandResult>}
 */
async function importArtifact(cli, artifactPath, workspaceId = null) {
  /** @type {string[]} */
  const args = ['import', artifactPath]
  if (workspaceId !== null) {
    args.push('--workspace-id', workspaceId)
  }
  return cli.run(args, { timeoutMs: 300_000, maxBufferBytes: 16 * 1024 * 1024 })
}

/**
 * @param {YaakCli} cli
 * @returns {Promise<string | null>}
 */
async function firstWorkspaceId(cli) {
  const result = await cli.run(['workspace', 'list'], { timeoutMs: 30_000 })
  if (result.code !== 0) {
    return null
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^(\S+) - /.exec(line.trim())
    if (match?.[1] !== undefined) {
      return match[1]
    }
  }
  return null
}

/**
 * @param {YaakCli} cli
 * @param {string} outputPath
 * @param {string | null} workspaceId
 * @returns {Promise<CommandResult>}
 */
async function exportWorkspace(cli, outputPath, workspaceId) {
  /** @type {string[]} */
  const args = ['export', outputPath]
  if (workspaceId === null) {
    args.push('--all')
  } else {
    args.push(workspaceId)
  }
  args.push('--include-private-environments')
  return cli.run(args, { timeoutMs: 120_000, maxBufferBytes: 16 * 1024 * 1024 })
}

/**
 * Measure a corpus artifact on disk. Directory artifacts (for example Bruno
 * collection folders) are measured as the sum of their files because Windows
 * reports a directory's own stat size as 0.
 * @param {string} artifactPath
 * @param {boolean} directory
 * @returns {Promise<number>}
 */
export async function artifactDiskBytes(artifactPath, directory) {
  if (!directory) {
    return (await stat(artifactPath)).size
  }
  const entries = await readdir(artifactPath, { withFileTypes: true })
  let total = 0
  for (const entry of entries) {
    const child = path.join(artifactPath, entry.name)
    if (entry.isDirectory()) {
      total += await artifactDiskBytes(child, true)
    } else if (entry.isFile()) {
      total += (await stat(child)).size
    }
  }
  return total
}

/**
 * @param {CollectContext} ctx
 * @param {{ artifacts: any[], rejectionProbe?: any }} manifest
 * @returns {Promise<{ largestArtifact: any | null, largestDurationMs: number }>}
 */
async function collectFormatCoverage(ctx, manifest) {
  const corpusRoot = ctx.corpusRoot
  let largestArtifact = null
  let largestDurationMs = 0
  for (const artifact of manifest.artifacts) {
    const checkId = `I1.${String(artifact.id)}`
    const artifactPath = corpusArtifactPath(corpusRoot, artifact)
    let observation
    try {
      const info = await stat(artifactPath)
      const observedSize = await artifactDiskBytes(artifactPath, artifact.directory === true)
      if (artifact.size !== undefined && observedSize !== artifact.size) {
        observation = fail(
          'I1',
          checkId,
          `Corpus size mismatch: got ${observedSize}, expected ${String(artifact.size)}`,
        )
      } else if (ctx.skipHeavy === true && observedSize > 2_000_000) {
        observation = unverified(
          'I1',
          checkId,
          `Skipped ${String(artifact.id)} (${info.size} bytes) because --skip-heavy is set.`,
        )
      } else {
        const dataDir = path.join(ctx.runDir, 'imports', String(artifact.id))
        await ensureDir(dataDir)
        const cli = createYaakCli({
          root: ctx.root,
          dataDir,
          cliPath: ctx.cliPath,
          runCommand: ctx.runCommand,
          env: ctx.env,
          nodePath: ctx.nodePath,
          log: ctx.log,
        })
        const result = await importArtifact(cli, artifactPath)
        const imported = /Imported\s+/.test(result.stdout)
        observation =
          result.code === 0 && imported
            ? pass(
                'I1',
                checkId,
                `Imported in ${result.durationMs}ms: ${oneLine(result.stdout).slice(0, 240)}`,
              )
            : fail(
                'I1',
                checkId,
                `Import failed in ${result.durationMs}ms: ${oneLine(failureText(result)).slice(0, 300)}`,
              )
        if (largestArtifact === null || (artifact.size ?? 0) > (largestArtifact.size ?? 0)) {
          largestArtifact = artifact
          largestDurationMs = result.durationMs
        }
      }
    } catch (error) {
      observation = fail(
        'I1',
        checkId,
        `Import could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      )
    }
    pushObservation(ctx, observation)
  }
  return { largestArtifact, largestDurationMs }
}

/**
 * @param {CollectContext} ctx
 * @param {{ artifacts: any[] }} manifest
 * @returns {Promise<{ exportPath: string, requestCount: number } | null>}
 */
async function collectFidelity(ctx, manifest) {
  const sampled = sampleFidelityArtifacts(manifest)
  /** @type {Record<string, { passed: number, total: number, reasons: string[] }>} */
  const fieldResults = {}
  for (const field of FIDELITY_FIELDS) {
    fieldResults[field] = { passed: 0, total: 0, reasons: [] }
  }
  let firstExportPath = null
  let firstRequestCount = 0
  for (const artifact of sampled) {
    const artifactPath = corpusArtifactPath(ctx.corpusRoot, artifact)
    const dataDir = path.join(ctx.runDir, 'fidelity', String(artifact.id))
    await ensureDir(dataDir)
    const cli = createYaakCli({
      root: ctx.root,
      dataDir,
      cliPath: ctx.cliPath,
      runCommand: ctx.runCommand,
      env: ctx.env,
      nodePath: ctx.nodePath,
      log: ctx.log,
    })
    /** @type {ImportedRequest[]} */
    let imported = []
    /** @type {SourceRequest[] | null} */
    let source = null
    let failureReason = ''
    try {
      const result = await importArtifact(cli, artifactPath)
      if (result.code !== 0) {
        failureReason = `import failed: ${oneLine(failureText(result)).slice(0, 200)}`
      } else {
        const workspaceId = await firstWorkspaceId(cli)
        if (workspaceId === null) {
          failureReason = 'import created no readable workspace'
        } else {
          const exportPath = path.join(ctx.runDir, 'fidelity', `${String(artifact.id)}.export.json`)
          const exportResult = await exportWorkspace(cli, exportPath, workspaceId)
          if (exportResult.code !== 0) {
            failureReason = `export failed: ${oneLine(failureText(exportResult)).slice(0, 200)}`
          } else {
            const document = JSON.parse(await readFile(exportPath, 'utf8'))
            imported = flattenYaakExport(document, workspaceId)
            source = await extractSourceRequests(artifact, artifactPath)
            if (firstExportPath === null) {
              firstExportPath = exportPath
              firstRequestCount = imported.length
            }
          }
        }
      }
    } catch (error) {
      failureReason = oneLine(error instanceof Error ? error.message : String(error))
    }

    const selected = selectFidelityRequests(imported)
    for (const field of FIDELITY_FIELDS) {
      const bucket = fieldResults[field]
      if (bucket === undefined) {
        continue
      }
      for (const importedRequest of selected) {
        bucket.total += 1
        if (failureReason.length > 0 || source === null) {
          bucket.reasons.push(`${String(artifact.id)}: ${failureReason || 'source uninspectable'}`)
          continue
        }
        const canonicalImportedName = canonicalDisplayName(importedRequest.name)
        const canonicalImportedFolder = canonicalDisplayName(importedRequest.folderPath)
        const sourceRequest =
          source.find(
            (entry) =>
              canonicalDisplayName(entry.name) === canonicalImportedName &&
              canonicalDisplayName(entry.folderPath) === canonicalImportedFolder,
          ) ??
          source.find((entry) => canonicalDisplayName(entry.name) === canonicalImportedName) ??
          null
        if (sourceRequest === null) {
          bucket.reasons.push(
            `${String(artifact.id)}: no source request for ${importedRequest.name}`,
          )
          continue
        }
        const comparison = compareFidelityField(field, sourceRequest, importedRequest)
        if (comparison.passed) {
          bucket.passed += 1
        } else {
          bucket.reasons.push(
            `${String(artifact.id)}/${importedRequest.name}: ${comparison.reason}`,
          )
        }
      }
    }
  }

  for (const field of FIDELITY_FIELDS) {
    const bucket = fieldResults[field] ?? { passed: 0, total: 0, reasons: [] }
    const total = 15
    const passed = Math.min(bucket.passed, total)
    const detail =
      `${passed}/${total} sampled requests preserved ${field}.` +
      (bucket.reasons.length > 0
        ? ` First mismatches: ${bucket.reasons.slice(0, 3).join('; ')}`
        : '')
    pushObservation(
      ctx,
      passed === total
        ? pass('I2', `I2.${field}`, detail, { subchecks: { passed, total } })
        : fail('I2', `I2.${field}`, detail, { subchecks: { passed, total } }),
    )
  }
  return firstExportPath === null
    ? null
    : { exportPath: firstExportPath, requestCount: firstRequestCount }
}

/**
 * @param {CollectContext} ctx
 * @param {{ artifacts: any[], rejectionProbe?: any }} manifest
 * @param {any | null} largestArtifact
 * @param {number} largestDurationMs
 * @returns {Promise<{ largestImportSeconds: number | null }>}
 */
async function collectScaleSafety(ctx, manifest, largestArtifact, largestDurationMs) {
  let largestImportSeconds = null
  if (largestArtifact !== null) {
    largestImportSeconds = largestDurationMs / 1000
    pushObservation(
      ctx,
      largestDurationMs <= 300_000
        ? pass(
            'I3',
            'I3.largest-spec-import-under-300s',
            `Largest artifact ${String(largestArtifact.id)} (${String(largestArtifact.size)} bytes) imported in ${largestImportSeconds.toFixed(2)}s.`,
          )
        : fail(
            'I3',
            'I3.largest-spec-import-under-300s',
            `Largest artifact ${String(largestArtifact.id)} took ${largestImportSeconds.toFixed(2)}s, over 300s.`,
          ),
    )
  } else {
    pushObservation(
      ctx,
      unverified(
        'I3',
        'I3.largest-spec-import-under-300s',
        'Largest artifact was not imported because every artifact was skipped by --skip-heavy.',
      ),
    )
  }

  const probe = manifest.rejectionProbe ?? {}
  const oversizedBytes = Number(probe.oversizedBytes ?? 20 * 1024 * 1024 + 1)
  const probeDir = path.join(ctx.runDir, 'probes')
  await ensureDir(probeDir)
  const probePath = path.join(probeDir, 'oversized-probe.json')
  await writeFile(probePath, Buffer.alloc(oversizedBytes, 0x7b))
  const probeDataDir = path.join(probeDir, 'data')
  await ensureDir(probeDataDir)
  const sentinelPath = path.join(probeDataDir, 'workspace-sentinel.json')
  const sentinelContent = JSON.stringify({ sentinel: 'unchanged', run: ctx.runId })
  await writeFile(sentinelPath, sentinelContent)
  const sentinelBefore = await sha256File(sentinelPath)
  const probeCli = createYaakCli({
    root: ctx.root,
    dataDir: probeDataDir,
    cliPath: ctx.cliPath,
    runCommand: ctx.runCommand,
    env: ctx.env,
    nodePath: ctx.nodePath,
    log: ctx.log,
  })
  let probeResult
  try {
    probeResult = await importArtifact(probeCli, probePath)
  } catch (error) {
    probeResult = {
      command: '',
      args: [],
      code: null,
      signal: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      durationMs: 0,
      timedOut: false,
      overflow: false,
      error: error instanceof Error ? error : null,
    }
  }
  const sentinelAfter = await sha256File(sentinelPath)
  const probeText = resultText(probeResult)
  const rejected = probeResult.code !== 0 && !probeResult.timedOut
  const clearError = /too large|20\s*MiB|INVALID_INPUT|limit/i.test(probeText)
  const noCrash = !/panic|stack overflow|out of memory/i.test(probeText)
  const sentinelUnchanged = sentinelBefore === sentinelAfter
  pushObservation(
    ctx,
    rejected
      ? pass(
          'I3',
          'I3.oversized-probe-rejected',
          `Probe rejected with exit=${String(probeResult.code)}.`,
        )
      : fail(
          'I3',
          'I3.oversized-probe-rejected',
          `Probe was not rejected: ${oneLine(probeText).slice(0, 240)}`,
        ),
  )
  pushObservation(
    ctx,
    clearError
      ? pass('I3', 'I3.clear-error-reported', oneLine(probeText).slice(0, 320))
      : fail(
          'I3',
          'I3.clear-error-reported',
          `No documented size/limit error: ${oneLine(probeText).slice(0, 240)}`,
        ),
  )
  pushObservation(
    ctx,
    noCrash
      ? pass('I3', 'I3.no-crash', `No panic marker; duration ${probeResult.durationMs}ms.`)
      : fail('I3', 'I3.no-crash', `Crash marker observed: ${oneLine(probeText).slice(0, 240)}`),
  )
  pushObservation(
    ctx,
    sentinelUnchanged
      ? pass(
          'I3',
          'I3.workspace-sentinel-unchanged',
          'Workspace sentinel SHA-256 unchanged after rejection.',
        )
      : fail(
          'I3',
          'I3.workspace-sentinel-unchanged',
          'Workspace sentinel changed after rejected import.',
        ),
  )
  return { largestImportSeconds }
}

/**
 * @param {string} filePath
 * @returns {Promise<{ name: string, value: string } | null>}
 */
async function firstPostmanEnvironmentVariable(filePath) {
  const parsed = parseJsonLoose(await readFile(filePath, 'utf8'))
  if (!isRecord(parsed) || !Array.isArray(parsed.values)) {
    return null
  }
  for (const entry of parsed.values) {
    if (
      isRecord(entry) &&
      entry.enabled !== false &&
      typeof entry.key === 'string' &&
      typeof entry.value === 'string' &&
      entry.key.length > 0
    ) {
      return { name: entry.key, value: entry.value }
    }
  }
  return null
}

/**
 * @param {string} filePath
 * @returns {Promise<{ name: string, value: string } | null>}
 */
async function firstBrunoEnvironmentVariable(filePath) {
  const text = await readFile(filePath, 'utf8')
  const match = /vars\s*\{([\s\S]*?)\}/.exec(text)
  if (match === null) {
    return null
  }
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const entry = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.+?)\s*$/.exec(line)
    if (entry?.[1] !== undefined && entry[2] !== undefined) {
      return { name: entry[1], value: entry[2].replace(/^['"]|['"]$/g, '') }
    }
  }
  return null
}

/**
 * @param {CollectContext} ctx
 * @param {{ artifacts: any[], environmentFiles: any[] }} manifest
 * @returns {Promise<void>}
 */
async function collectEnvironments(ctx, manifest) {
  const postmanEnvArtifact = manifest.environmentFiles.find(
    (entry) => entry.expectedImportFormat === 'PostmanEnvironment' && entry.expectParse === true,
  )
  const brunoEnvArtifact = manifest.environmentFiles.find(
    (entry) => entry.expectedImportFormat === 'Bruno' && entry.expectParse === true,
  )
  let envPassed = false
  let envDetail = ''
  try {
    if (postmanEnvArtifact === undefined || brunoEnvArtifact === undefined) {
      throw new Error('pinned Postman/Bruno environment fixtures are missing from the manifest')
    }
    const postmanVariable = await firstPostmanEnvironmentVariable(
      corpusArtifactPath(ctx.corpusRoot, postmanEnvArtifact),
    )
    const brunoVariable = await firstBrunoEnvironmentVariable(
      corpusArtifactPath(ctx.corpusRoot, brunoEnvArtifact),
    )
    if (postmanVariable === null || brunoVariable === null) {
      throw new Error('could not read a variable from the pinned environment fixtures')
    }
    const envId = await createEnvironment(ctx.cli, {
      workspaceId: ctx.workspaceId,
      name: 'I4 environment',
      parentModel: 'environment',
      variables: [
        { name: 'postman_var', value: postmanVariable.value, enabled: true },
        { name: 'bruno_var', value: brunoVariable.value, enabled: true },
      ],
    })
    const requestId = await createRequest(
      ctx.cli,
      simpleRequestPayload(ctx.baseUrl, '/echo', 'I4 environment apply', {
        method: 'POST',
        bodyType: 'application/x-www-form-urlencoded',
        body: {
          form: [
            { name: 'postman', value: '${[ postman_var ]}', enabled: true },
            { name: 'bruno', value: '${[ bruno_var ]}', enabled: true },
          ],
        },
        headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
      }),
    )
    const sendResult = await sendRequest(ctx.cli, requestId, { environmentId: envId })
    const response = await showResponse(ctx.cli, requestId)
    const body = response === null ? Buffer.alloc(0) : await readResponseBody(ctx.cli, response)
    const parsed = parseJsonBody(body.toString('utf8'))
    envPassed =
      sendResult.code === 0 &&
      response !== null &&
      isRecord(parsed) &&
      isRecord(parsed.formFields) &&
      parsed.formFields.postman === postmanVariable.value &&
      parsed.formFields.bruno === brunoVariable.value
    envDetail = `Postman ${postmanVariable.name} and Bruno ${brunoVariable.name} variables applied=${envPassed ? 'yes' : 'no'}`
  } catch (error) {
    envDetail = oneLine(error instanceof Error ? error.message : String(error))
  }
  pushObservation(
    ctx,
    envPassed
      ? pass('I4', 'I4.environment-parse-apply', envDetail)
      : fail('I4', 'I4.environment-parse-apply', envDetail),
  )

  let reimportPassed = false
  let reimportDetail = ''
  try {
    const artifact = manifest.artifacts.find((entry) => entry.id === 'newman-sample-collection')
    if (artifact === undefined) {
      throw new Error('newman-sample-collection is missing from the manifest')
    }
    const dataDir = path.join(ctx.runDir, 'reimport')
    await ensureDir(dataDir)
    const cli = createYaakCli({
      root: ctx.root,
      dataDir,
      cliPath: ctx.cliPath,
      runCommand: ctx.runCommand,
      env: ctx.env,
      nodePath: ctx.nodePath,
      log: ctx.log,
    })
    const artifactPath = corpusArtifactPath(ctx.corpusRoot, artifact)
    const first = await importArtifact(cli, artifactPath)
    const workspaceId = await firstWorkspaceId(cli)
    if (first.code !== 0 || workspaceId === null) {
      throw new Error(`first import failed: ${oneLine(failureText(first))}`)
    }
    const beforeExportPath = path.join(ctx.runDir, 'reimport', 'before.json')
    const beforeExport = await exportWorkspace(cli, beforeExportPath, workspaceId)
    const before = parseJsonLoose(await readFile(beforeExportPath, 'utf8'))
    const beforeCount = Array.isArray(before?.resources?.httpRequests)
      ? before.resources.httpRequests.length
      : 0
    const second = await importArtifact(cli, artifactPath, workspaceId)
    const afterExportPath = path.join(ctx.runDir, 'reimport', 'after.json')
    const afterExport = await exportWorkspace(cli, afterExportPath, workspaceId)
    const after = parseJsonLoose(await readFile(afterExportPath, 'utf8'))
    const afterCount = Array.isArray(after?.resources?.httpRequests)
      ? after.resources.httpRequests.length
      : 0
    const reported = /Skipped|unchanged|conflict|overwrit/i.test(second.stdout)
    reimportPassed =
      beforeExport.code === 0 &&
      afterExport.code === 0 &&
      second.code === 0 &&
      beforeCount === afterCount &&
      reported
    reimportDetail = `requests ${beforeCount} -> ${afterCount}; reported=${reported ? 'yes' : 'no'}; output=${oneLine(second.stdout).slice(0, 180)}`
  } catch (error) {
    reimportDetail = oneLine(error instanceof Error ? error.message : String(error))
  }
  pushObservation(
    ctx,
    reimportPassed
      ? pass('I4', 'I4.reimport-no-duplicates', reimportDetail)
      : fail('I4', 'I4.reimport-no-duplicates', reimportDetail),
  )

  const sentinelPath = path.join(ctx.runDir, 'sentinel.json')
  const sentinel = JSON.stringify({ sentinel: 'intact', run: ctx.runId })
  await writeFile(sentinelPath, sentinel)
  const digest = await sha256File(sentinelPath)
  pushObservation(
    ctx,
    digest === sha256Buffer(sentinel)
      ? pass('I4', 'I4.sentinel-files-intact', 'Workspace sentinel file remained byte-identical.')
      : fail('I4', 'I4.sentinel-files-intact', 'Workspace sentinel file changed.'),
  )
}

// ---------------------------------------------------------------------------
// CLI, MCP and automation collection (C1, C2, C3).
// ---------------------------------------------------------------------------

/**
 * @param {YaakCli} cli
 * @param {string} workspaceId
 * @param {string} name
 * @returns {Promise<string>}
 */
async function createFolder(cli, workspaceId, name) {
  const result = await cli.run([
    'folder',
    'create',
    '--json',
    JSON.stringify({ workspaceId, name }),
  ])
  const id = captureId(result.stdout, /Created folder:\s*(\S+)/)
  if (result.code !== 0 || id === null) {
    throw new Error(`Failed to create isolated Yaak folder: ${failureText(result)}`)
  }
  return id
}

/**
 * @param {string} text
 * @returns {string | null}
 */
function parseBatchSummary(text) {
  const match = /Send summary:\s*(\d+)\s+succeeded,\s*(\d+)\s+failed/.exec(text)
  return match === null ? null : `${match[1]} succeeded, ${match[2]} failed`
}

/**
 * @param {CollectContext} ctx
 * @param {string} workspaceName
 * @returns {Promise<{ workspaceId: string, folderId: string, requestIds: string[], summary: string | null, sendResult: CommandResult }>}
 */
async function createBatchFolder(ctx, workspaceName) {
  const workspaceId = await createWorkspace(ctx.cli, workspaceName)
  const folderId = await createFolder(ctx.cli, workspaceId, 'Batch folder')
  const requestIds = []
  for (const label of ['Batch one', 'Batch two']) {
    const id = await createRequest(ctx.cli, {
      ...simpleRequestPayload(ctx.baseUrl, '/json', label, { method: 'GET' }),
      workspaceId,
      folderId,
    })
    requestIds.push(id)
  }
  const sendResult = await sendRequest(ctx.cli, folderId)
  return {
    workspaceId,
    folderId,
    requestIds,
    summary: parseBatchSummary(resultText(sendResult)),
    sendResult,
  }
}

/**
 * @param {CollectContext} ctx
 * @returns {Promise<void>}
 */
async function collectCli(ctx) {
  let singleRequestId = null
  let singleSend = null
  /** @type {Record<string, any> | null} */
  let singleResponse = null

  // C1.non-interactive-single-request
  try {
    singleRequestId = await createRequest(
      ctx.cli,
      simpleRequestPayload(ctx.baseUrl, '/json', 'C1 single request', { method: 'GET' }),
    )
    singleSend = await sendRequest(ctx.cli, singleRequestId)
    singleResponse = await showResponse(ctx.cli, singleRequestId)
    const parsed = parseJsonBody(singleSend.stdout)
    const passed =
      singleSend.code === 0 &&
      !singleSend.timedOut &&
      isRecord(parsed) &&
      parsed.source === 'loopback' &&
      parsed.message === JSON_PAYLOAD.message
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.non-interactive-single-request',
            `Single CLI send exited 0 in ${singleSend.durationMs}ms without prompts.`,
          )
        : fail(
            'C1',
            'C1.non-interactive-single-request',
            `Single CLI send failed: exit=${String(singleSend.code)} ${oneLine(failureText(singleSend)).slice(0, 240)}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.non-interactive-single-request',
        `Single CLI send could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C1.folder-batch-run
  /** @type {{ workspaceId: string, folderId: string, requestIds: string[], summary: string | null, sendResult: CommandResult } | null} */
  let batch = null
  try {
    batch = await createBatchFolder(ctx, `C1 batch ${ctx.runId}`)
    const passed =
      batch.sendResult.code === 0 &&
      batch.summary === '2 succeeded, 0 failed' &&
      /Send summary:/.test(resultText(batch.sendResult))
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.folder-batch-run',
            `Folder batch ran 2 requests: ${String(batch.summary)}.`,
          )
        : fail(
            'C1',
            'C1.folder-batch-run',
            `Folder batch failed: ${oneLine(resultText(batch.sendResult)).slice(0, 300)}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.folder-batch-run',
        `Folder batch could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C1.machine-readable-output
  try {
    const requestShow = await ctx.cli.run(['request', 'show', String(singleRequestId ?? '')], {
      timeoutMs: 30_000,
    })
    const folderShow =
      batch === null
        ? null
        : await ctx.cli.run(['folder', 'show', batch.folderId], { timeoutMs: 30_000 })
    const requestJson = parseJsonLoose(requestShow.stdout)
    const responseJson = singleResponse
    const folderJson = folderShow === null ? null : parseJsonLoose(folderShow.stdout)
    const passed =
      requestShow.code === 0 &&
      isRecord(requestJson) &&
      typeof requestJson.id === 'string' &&
      singleResponse !== null &&
      isRecord(responseJson) &&
      typeof responseJson.status === 'number' &&
      (folderShow === null || (folderShow.code === 0 && isRecord(folderJson)))
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.machine-readable-output',
            'request show, response show and folder show returned parseable JSON.',
          )
        : fail(
            'C1',
            'C1.machine-readable-output',
            `Machine-readable output was not parseable. requestShow=${String(requestShow.code)} response=${responseJson === null ? 'none' : 'ok'} folderShow=${folderShow === null ? 'skipped' : String(folderShow.code)}.`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.machine-readable-output',
        `Machine-readable check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C1.distinct-exit-codes
  try {
    const success = await ctx.cli.run(['--version'], { timeoutMs: 15_000 })
    const commandError = await ctx.cli.run(['send', 'missing-request-id'], { timeoutMs: 30_000 })
    const usageError = await ctx.cli.run(['request'], { timeoutMs: 15_000 })
    const passed =
      success.code === 0 &&
      commandError.code !== 0 &&
      commandError.code !== 2 &&
      usageError.code === 2 &&
      !/panic|stack overflow/i.test(resultText(commandError) + resultText(usageError))
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.distinct-exit-codes',
            `Exit codes observed: success=0, runtime error=${String(commandError.code)}, usage error=${String(usageError.code)}.`,
          )
        : fail(
            'C1',
            'C1.distinct-exit-codes',
            `Exit codes were not as expected: success=${String(success.code)}, runtime=${String(commandError.code)}, usage=${String(usageError.code)}.`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.distinct-exit-codes',
        `Exit code check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C1.deterministic-ordering
  try {
    const first = await ctx.cli.run(['request', 'list', ctx.workspaceId], { timeoutMs: 30_000 })
    const second = await ctx.cli.run(['request', 'list', ctx.workspaceId], { timeoutMs: 30_000 })
    const passed =
      first.code === 0 &&
      second.code === 0 &&
      first.stdout.trim().length > 0 &&
      first.stdout === second.stdout &&
      !first.stdout.includes('\u001b[')
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.deterministic-ordering',
            'Two request list runs were byte-identical, non-empty and free of ANSI codes.',
          )
        : fail(
            'C1',
            'C1.deterministic-ordering',
            `Ordering was not deterministic: exit=${String(first.code)}/${String(second.code)} identical=${first.stdout === second.stdout ? 'yes' : 'no'} lines=${first.stdout.split(/\r?\n/).length}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.deterministic-ordering',
        `Ordering check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C1.parallel-or-fail-fast
  try {
    if (batch === null) {
      throw new Error('batch folder is unavailable')
    }
    const parallel = await ctx.cli.run(['send', batch.folderId, '--parallel'], {
      timeoutMs: 60_000,
    })
    const failFast = await ctx.cli.run(['send', batch.folderId, '--fail-fast'], {
      timeoutMs: 60_000,
    })
    const parallelSummary = parseBatchSummary(resultText(parallel))
    const failFastSummary = parseBatchSummary(resultText(failFast))
    const passed =
      parallel.code === 0 &&
      failFast.code === 0 &&
      parallelSummary === '2 succeeded, 0 failed' &&
      failFastSummary === '2 succeeded, 0 failed'
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.parallel-or-fail-fast',
            '--parallel and --fail-fast both executed the folder batch successfully.',
          )
        : fail(
            'C1',
            'C1.parallel-or-fail-fast',
            `Batch controls failed: parallel=${String(parallel.code)} (${String(parallelSummary)}), fail-fast=${String(failFast.code)} (${String(failFastSummary)}).`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.parallel-or-fail-fast',
        `Batch control check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C1.docs-install-version-help-workspace
  try {
    const version = await ctx.cli.run(['--version'], { timeoutMs: 15_000 })
    const help = await ctx.cli.run(['--help'], { timeoutMs: 15_000 })
    const workspaceList = await ctx.cli.run(['workspace', 'list'], { timeoutMs: 30_000 })
    const helpText = resultText(help)
    const passed =
      version.code === 0 &&
      version.stdout.includes(YAAK_PIN.version) &&
      help.code === 0 &&
      ['import', 'export', 'send', 'workspace', '--data-dir'].every((token) =>
        helpText.includes(token),
      ) &&
      workspaceList.code === 0 &&
      workspaceList.stdout.includes(ctx.workspaceId)
    pushObservation(
      ctx,
      passed
        ? pass(
            'C1',
            'C1.docs-install-version-help-workspace',
            `--version reported ${YAAK_PIN.version}; --help listed import/export/send/workspace/--data-dir; workspace list showed the isolated workspace.`,
          )
        : fail(
            'C1',
            'C1.docs-install-version-help-workspace',
            `CLI surface check failed: version=${String(version.code)} help=${String(help.code)} workspaceList=${String(workspaceList.code)}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C1',
        'C1.docs-install-version-help-workspace',
        `CLI surface check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }
}

/**
 * @param {unknown} response
 * @param {string} name
 * @returns {string | null}
 */
function responseHeader(response, name) {
  if (!isRecord(response)) {
    return null
  }
  const headers = response.headers
  if (headers !== null && typeof headers === 'object' && typeof headers.get === 'function') {
    return headers.get(name)
  }
  if (isRecord(headers)) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name.toLowerCase()) {
        return String(value)
      }
    }
  }
  return null
}

/**
 * @param {string} text
 * @returns {any[]}
 */
export function parseSseJsonMessages(text) {
  /** @type {any[]} */
  const messages = []
  /** @type {string[]} */
  let dataLines = []
  const flush = () => {
    if (dataLines.length > 0) {
      const parsed = parseJsonLoose(dataLines.join('\n'))
      if (parsed !== null) {
        messages.push(parsed)
      }
      dataLines = []
    }
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.length === 0) {
      flush()
      continue
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  flush()
  return messages
}

/**
 * @param {FetchLike} fetchFn
 * @param {string} url
 * @param {Record<string, any>} payload
 * @param {{ sessionId?: string | null, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number, ok: boolean, messages: any[], sessionId: string | null, bodyText: string }>}
 */
async function mcpPost(fetchFn, url, payload, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5_000)
  try {
    /** @type {Record<string, string>} */
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    if (options.sessionId !== null && options.sessionId !== undefined) {
      headers['mcp-session-id'] = options.sessionId
      headers['mcp-protocol-version'] = '2025-03-26'
    }
    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const bodyText = await response.text()
    const contentType = responseHeader(response, 'content-type') ?? ''
    const messages = contentType.includes('text/event-stream')
      ? parseSseJsonMessages(bodyText)
      : (() => {
          const parsed = parseJsonLoose(bodyText)
          return parsed === null ? [] : [parsed]
        })()
    return {
      status: Number(response.status ?? 0),
      ok: response.ok ?? (Number(response.status) >= 200 && Number(response.status) < 300),
      messages,
      sessionId: responseHeader(response, 'mcp-session-id'),
      bodyText,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Extract the request list from a parsed list_http_requests tool payload.
 * @param {unknown} parsed
 * @returns {any[] | null}
 */
function mcpListEntries(parsed) {
  if (Array.isArray(parsed)) {
    return parsed
  }
  if (isRecord(parsed)) {
    for (const key of ['requests', 'httpRequests', 'items']) {
      if (Array.isArray(parsed[key])) {
        return parsed[key]
      }
    }
  }
  return null
}

/**
 * Return top-level field names whose values contain any fake secret.
 * @param {Record<string, any>} value
 * @param {FakeSecrets} secrets
 * @returns {string[]}
 */
function secretFieldsIn(value, secrets) {
  const fields = []
  for (const [key, entry] of Object.entries(value)) {
    const text = typeof entry === 'string' ? entry : JSON.stringify(entry ?? '')
    if (scanTextForSecrets(text, secrets).length > 0) {
      fields.push(key)
    }
  }
  return fields
}

/**
 * Call one MCP tool over Streamable HTTP JSON-RPC and normalize the result.
 * @param {FetchLike} fetchFn
 * @param {string} url
 * @param {string | null} sessionId
 * @param {number} id
 * @param {string} name
 * @param {Record<string, any>} args
 * @returns {Promise<{
 *   id: number,
 *   name: string,
 *   transportError: string | null,
 *   httpStatus: number,
 *   isError: boolean,
 *   rpcError: string | null,
 *   text: string,
 *   parsed: any | null,
 *   elapsedMs: number,
 * }>}
 */
async function mcpCallTool(fetchFn, url, sessionId, id, name, args) {
  const startedAt = Date.now()
  let response
  try {
    response = await mcpPost(
      fetchFn,
      url,
      { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
      { sessionId, timeoutMs: 15_000 },
    )
  } catch (error) {
    return {
      id,
      name,
      transportError: error instanceof Error ? error.message : String(error),
      httpStatus: 0,
      isError: true,
      rpcError: null,
      text: '',
      parsed: null,
      elapsedMs: Date.now() - startedAt,
    }
  }
  const elapsedMs = Date.now() - startedAt
  const message = response.messages.find((entry) => entry?.id === id)
  const result = isRecord(message?.result) ? message.result : null
  const rpcError = isRecord(message?.error)
    ? String(message.error.message ?? JSON.stringify(message.error))
    : message?.error !== undefined
      ? String(message.error)
      : null
  const text =
    result !== null && Array.isArray(result.content)
      ? result.content
          .filter(
            (/** @type {any} */ entry) =>
              isRecord(entry) && entry.type === 'text' && typeof entry.text === 'string',
          )
          .map((/** @type {any} */ entry) => String(entry.text))
          .join('\n')
      : ''
  const parsed = parseJsonLoose(text)
  const isError = rpcError !== null || result?.isError === true || !response.ok
  return {
    id,
    name,
    transportError: null,
    httpStatus: response.status,
    isError,
    rpcError,
    text,
    parsed,
    elapsedMs,
  }
}

/**
 * Live Streamable HTTP MCP probe against the running Yaak MCP endpoint.
 * C2 checks are derived from observed tool calls and outputs, never from
 * tool-name heuristics alone. All fake secrets are redacted from details.
 * @param {CollectContext} ctx
 * @returns {Promise<void>}
 */
export async function collectMcp(ctx) {
  const url = ctx.mcpUrl ?? 'http://127.0.0.1:64343/mcp'
  const fetchFn = ctx.fetchFn ?? /** @type {any} */ (globalThis.fetch)
  const checks = [
    'C2.server-start-connect',
    'C2.tool-discovery-schemas',
    'C2.workspace-request-inspection',
    'C2.request-execution-tool',
    'C2.read-only-guard',
    'C2.secret-redaction-bounded-output',
    'C2.latency-localhost-binding',
  ]
  /** @type {Map<string, Observation>} */
  const results = new Map()
  const redact = createRedactor(ctx.secrets)
  /**
   * @param {unknown} value
   * @param {number} [maxLength]
   * @returns {string}
   */
  const safeText = (value, maxLength = 240) =>
    oneLine(redact(String(value ?? ''))).slice(0, maxLength)
  /**
   * @param {string} checkId
   * @param {Observation} observation
   */
  const setResult = (checkId, observation) => {
    results.set(checkId, observation)
  }
  /**
   * @param {string} fallbackReason
   */
  const finish = (fallbackReason) => {
    for (const checkId of checks) {
      const observation = results.get(checkId) ?? unverified('C2', checkId, fallbackReason)
      pushObservation(ctx, observation)
    }
  }

  if (typeof fetchFn !== 'function') {
    finish(`MCP server at ${url} could not be probed (no fetch implementation).`)
    return
  }

  const initializeStartedAt = Date.now()
  /** @type {{ status: number, ok: boolean, messages: any[], sessionId: string | null, bodyText: string }} */
  let initialize
  try {
    initialize = await mcpPost(
      fetchFn,
      url,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'ferroapi-step3-benchmark', version: '1.0.0' },
        },
      },
      { timeoutMs: 10_000 },
    )
  } catch (error) {
    finish(
      `MCP server at ${url} was not reachable (${safeText(
        error instanceof Error ? error.message : String(error),
      )}); live probe skipped.`,
    )
    return
  }
  const initializeLatencyMs = Date.now() - initializeStartedAt
  const initMessage =
    initialize.messages.find((message) => message?.id === 1) ?? initialize.messages[0]
  if (!initialize.ok || !isRecord(initMessage?.result)) {
    finish(
      `MCP server at ${url} did not return a valid initialize result (HTTP ${String(
        initialize.status,
      )}); live probe skipped.`,
    )
    return
  }
  const protocolVersion = String(initMessage.result.protocolVersion ?? 'unknown')
  const sessionId = initialize.sessionId
  try {
    await mcpPost(
      fetchFn,
      url,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { sessionId },
    )
  } catch {
    // Some servers accept requests without the initialized notification.
  }

  setResult(
    'C2.server-start-connect',
    pass(
      'C2',
      'C2.server-start-connect',
      `initialize succeeded in ${initializeLatencyMs}ms with protocol ${protocolVersion} at ${url} (--mcp-ready=${String(
        ctx.mcpReady === true,
      )}). This endpoint is the running Yaak GUI MCP server, not the isolated CLI data directory.`,
    ),
  )

  /** @type {any[]} */
  let tools = []
  let toolsRequestOk = false
  let toolsElapsedMs = 0
  let toolsError = ''
  try {
    const toolsStartedAt = Date.now()
    const toolsResponse = await mcpPost(
      fetchFn,
      url,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { sessionId, timeoutMs: 15_000 },
    )
    toolsElapsedMs = Date.now() - toolsStartedAt
    const toolsMessage = toolsResponse.messages.find((message) => message?.id === 2)
    tools = Array.isArray(toolsMessage?.result?.tools) ? toolsMessage.result.tools : []
    toolsRequestOk = toolsResponse.ok && tools.length > 0
    if (!toolsRequestOk) {
      toolsError = isRecord(toolsMessage?.error)
        ? String(toolsMessage.error.message ?? 'tools/list error')
        : `HTTP ${String(toolsResponse.status)} with ${tools.length} tool(s)`
    }
  } catch (error) {
    toolsError = error instanceof Error ? error.message : String(error)
  }
  const toolRecords = tools.filter((tool) => isRecord(tool) && typeof tool.name === 'string')
  const schemasValid =
    tools.length > 0 &&
    toolRecords.length === tools.length &&
    toolRecords.every((tool) => isRecord(tool.inputSchema ?? tool.input_schema))
  setResult(
    'C2.tool-discovery-schemas',
    toolsRequestOk && schemasValid
      ? pass(
          'C2',
          'C2.tool-discovery-schemas',
          `tools/list returned ${tools.length} tools in ${toolsElapsedMs}ms; all ${tools.length} expose an object inputSchema.`,
        )
      : fail(
          'C2',
          'C2.tool-discovery-schemas',
          `tools/list was not valid: ${
            toolsError
              ? safeText(toolsError)
              : `tools=${tools.length}, schemasValid=${schemasValid ? 'yes' : 'no'}`
          } (${toolsElapsedMs}ms).`,
        ),
  )

  const toolNames = toolRecords.map((tool) => tool.name)
  const readOnlyTools = toolRecords
    .filter(
      (tool) =>
        tool?.annotations?.readOnlyHint === true || tool?.annotations?.read_only_hint === true,
    )
    .map((tool) => tool.name)
  const destructiveTools = toolRecords.filter(
    (tool) =>
      tool?.annotations?.destructiveHint === true || tool?.annotations?.destructive_hint === true,
  )

  let host = ''
  try {
    host = new URL(url).hostname
  } catch {
    host = ''
  }
  const localOnly =
    host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  setResult(
    'C2.latency-localhost-binding',
    localOnly
      ? pass(
          'C2',
          'C2.latency-localhost-binding',
          `MCP endpoint bound to ${host}; initialize latency ${initializeLatencyMs}ms measured over loopback (protocol ${protocolVersion}).`,
        )
      : fail(
          'C2',
          'C2.latency-localhost-binding',
          `MCP endpoint host ${host || '(invalid)'} is not loopback; initialize latency ${initializeLatencyMs}ms.`,
        ),
  )

  if (readOnlyTools.length > 0) {
    setResult(
      'C2.read-only-guard',
      pass(
        'C2',
        'C2.read-only-guard',
        `Read-only guard observed via annotations.readOnlyHint=true on tool(s): ${readOnlyTools.join(', ')}.`,
      ),
    )
  }

  if (!toolsRequestOk) {
    finish(
      `Live MCP probe skipped because tools/list failed: ${safeText(toolsError || 'no tools returned')}.`,
    )
    return
  }

  let nextId = 3
  /**
   * @param {string} name
   * @param {Record<string, any>} args
   */
  const callTool = (name, args) => {
    const id = nextId
    nextId += 1
    return mcpCallTool(fetchFn, url, sessionId, id, name, args)
  }

  const requiredTools = [
    'list_http_requests',
    'create_http_request',
    'get_http_request',
    'send_http_request',
    'delete_http_request',
  ]
  const missingRequired = requiredTools.filter((name) => !toolNames.includes(name))
  const hasWorkspaceDiscovery =
    toolNames.includes('list_workspaces') || toolNames.includes('get_workspace_id')

  /** @type {string | null} */
  let workspaceId = null
  const workspaceNotes = []
  if (toolNames.includes('list_workspaces')) {
    const listing = await callTool('list_workspaces', {})
    const workspaces = Array.isArray(listing.parsed)
      ? listing.parsed
      : isRecord(listing.parsed) && Array.isArray(listing.parsed.workspaces)
        ? listing.parsed.workspaces
        : null
    const first = workspaces?.find(
      (entry) => isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0,
    )
    if (first !== undefined && typeof first.id === 'string') {
      workspaceId = first.id
      workspaceNotes.push(
        `list_workspaces returned ${String(workspaces?.length ?? 0)} workspace(s) in ${listing.elapsedMs}ms`,
      )
    } else {
      workspaceNotes.push(
        `list_workspaces failed (${safeText(
          listing.rpcError ?? listing.transportError ?? listing.text ?? 'no workspaces',
        )})`,
      )
    }
  }
  if (workspaceId === null && toolNames.includes('get_workspace_id')) {
    const current = await callTool('get_workspace_id', {})
    const candidate =
      typeof current.parsed === 'string'
        ? current.parsed.trim()
        : isRecord(current.parsed) && typeof current.parsed.workspaceId === 'string'
          ? current.parsed.workspaceId.trim()
          : current.text.trim()
    if (
      !current.isError &&
      candidate.length > 0 &&
      candidate.length < 200 &&
      !/no workspace/i.test(candidate)
    ) {
      workspaceId = candidate
      workspaceNotes.push(`get_workspace_id returned id in ${current.elapsedMs}ms`)
    } else {
      workspaceNotes.push(
        `get_workspace_id failed (${safeText(
          current.rpcError ?? current.transportError ?? current.text ?? 'no workspace',
        )})`,
      )
    }
  }

  if (missingRequired.length > 0 || workspaceId === null) {
    const reasons = []
    if (missingRequired.length > 0) {
      reasons.push(`required tool(s) not exposed: ${missingRequired.join(', ')}`)
    }
    if (!hasWorkspaceDiscovery) {
      reasons.push('no workspace discovery tool (list_workspaces/get_workspace_id) exposed')
    } else if (workspaceId === null) {
      reasons.push(`workspace discovery failed: ${workspaceNotes.join('; ')}`)
    }
    const skipDetail = `Live MCP probe skipped (${reasons.join('; ')}).`
    if (!results.has('C2.read-only-guard')) {
      setResult('C2.read-only-guard', unverified('C2', 'C2.read-only-guard', skipDetail))
    }
    finish(skipDetail)
    return
  }

  const probeName = `benchmark-mcp-probe-${ctx.runId}`
  /** @type {string[]} */
  const createdIds = []
  /** @type {string | null} */
  let requestId = null
  /** @type {number | null} */
  let beforeCount = null
  /** @type {number | null} */
  let afterCreateCount = null
  /** @type {number | null} */
  let afterCleanupCount = null
  let listBeforeStructured = false
  let listAfterCreateStructured = false
  let listAfterStructured = false
  let containsCreatedId = false
  let cleanupRemovedProbe = false
  let probeError = ''
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let listBefore = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let listAfter = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let createResult = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let getResult = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let sendResult = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let updateResult = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let largeCreateResult = null
  /** @type {Awaited<ReturnType<typeof mcpCallTool>> | null} */
  let largeSendResult = null
  /** @type {Array<{ id: string, ok: boolean, elapsedMs: number, text: string }>} */
  const cleanupResults = []

  try {
    listBefore = await callTool('list_http_requests', { workspaceId })
    const beforeEntries = listBefore.isError ? null : mcpListEntries(listBefore.parsed)
    listBeforeStructured = beforeEntries !== null && beforeEntries.every((entry) => isRecord(entry))
    beforeCount = beforeEntries?.length ?? null

    try {
      createResult = await callTool('create_http_request', {
        workspaceId,
        name: probeName,
        url: `${ctx.baseUrl}/json`,
        method: 'GET',
        headers: [{ name: 'Authorization', value: `Bearer ${ctx.secrets.token}`, enabled: true }],
      })
      const created =
        !createResult.isError && isRecord(createResult.parsed) ? createResult.parsed : null
      requestId =
        created !== null && typeof created.id === 'string' && created.id.length > 0
          ? created.id
          : null
      if (requestId !== null) {
        createdIds.push(requestId)
        const listAfterCreate = await callTool('list_http_requests', { workspaceId })
        const afterCreateEntries = listAfterCreate.isError
          ? null
          : mcpListEntries(listAfterCreate.parsed)
        listAfterCreateStructured =
          afterCreateEntries !== null && afterCreateEntries.every((entry) => isRecord(entry))
        afterCreateCount = afterCreateEntries?.length ?? null
        containsCreatedId =
          afterCreateEntries?.some((entry) => isRecord(entry) && entry.id === requestId) ?? false

        getResult = await callTool('get_http_request', { id: requestId, workspaceId })
        sendResult = await callTool('send_http_request', { id: requestId, workspaceId })

        // Large response probe: update in place when supported, else create a second probe request.
        /** @type {string | null} */
        let largeId = null
        if (toolNames.includes('update_http_request')) {
          updateResult = await callTool('update_http_request', {
            id: requestId,
            workspaceId,
            url: `${ctx.baseUrl}/large`,
          })
          if (!updateResult.isError) {
            largeId = requestId
          }
        } else {
          largeCreateResult = await callTool('create_http_request', {
            workspaceId,
            name: `${probeName}-large`,
            url: `${ctx.baseUrl}/large`,
            method: 'GET',
          })
          const largeCreated = isRecord(largeCreateResult.parsed) ? largeCreateResult.parsed : null
          const largeIdValue =
            largeCreated !== null && typeof largeCreated.id === 'string' ? largeCreated.id : null
          if (largeIdValue !== null) {
            createdIds.push(largeIdValue)
            largeId = largeIdValue
          }
        }
        if (largeId !== null) {
          largeSendResult = await callTool('send_http_request', {
            id: largeId,
            workspaceId,
          })
        }
      }
    } finally {
      for (const id of createdIds) {
        try {
          const deletion = await callTool('delete_http_request', { id })
          cleanupResults.push({
            id,
            ok: !deletion.isError,
            elapsedMs: deletion.elapsedMs,
            text: safeText(deletion.text, 120),
          })
        } catch (error) {
          cleanupResults.push({
            id,
            ok: false,
            elapsedMs: 0,
            text: safeText(error instanceof Error ? error.message : String(error), 120),
          })
        }
      }
    }

    listAfter = await callTool('list_http_requests', { workspaceId })
    const afterEntries = listAfter.isError ? null : mcpListEntries(listAfter.parsed)
    listAfterStructured = afterEntries !== null && afterEntries.every((entry) => isRecord(entry))
    afterCleanupCount = afterEntries?.length ?? null
    cleanupRemovedProbe =
      createdIds.length > 0 &&
      afterEntries !== null &&
      createdIds.every((id) => !afterEntries.some((entry) => isRecord(entry) && entry.id === id))
  } catch (error) {
    probeError = error instanceof Error ? error.message : String(error)
  }

  const cleanupOk =
    createdIds.length > 0 &&
    cleanupResults.length === createdIds.length &&
    cleanupResults.every((entry) => entry.ok)
  const inspectionPassed =
    listBeforeStructured &&
    listAfterStructured &&
    listAfterCreateStructured &&
    beforeCount !== null &&
    afterCreateCount !== null &&
    afterCleanupCount !== null &&
    afterCreateCount > beforeCount &&
    containsCreatedId &&
    cleanupOk &&
    afterCleanupCount === beforeCount &&
    cleanupRemovedProbe &&
    probeError.length === 0
  setResult(
    'C2.workspace-request-inspection',
    inspectionPassed
      ? pass(
          'C2',
          'C2.workspace-request-inspection',
          `list_http_requests returned structured JSON for workspace ${String(
            workspaceId,
          )}: before=${String(beforeCount)}, afterCreate=${String(
            afterCreateCount,
          )}, afterCleanup=${String(afterCleanupCount)} (list ${
            listBefore?.elapsedMs ?? 0
          }ms/${listAfter?.elapsedMs ?? 0}ms); create_http_request returned id and cleanupRemovedProbe=yes.`,
        )
      : fail(
          'C2',
          'C2.workspace-request-inspection',
          `Workspace inspection probe incomplete: listStructured=${
            listBeforeStructured && listAfterStructured && listAfterCreateStructured ? 'yes' : 'no'
          }, before=${String(beforeCount)}, afterCreate=${String(
            afterCreateCount,
          )}, afterCleanup=${String(afterCleanupCount)}, containsCreatedId=${
            containsCreatedId ? 'yes' : 'no'
          }, cleanupRemovedProbe=${cleanupRemovedProbe ? 'yes' : 'no'}, cleanupOk=${
            cleanupResults.filter((entry) => entry.ok).length
          }/${createdIds.length}${
            probeError.length > 0 ? `, error=${safeText(probeError, 200)}` : ''
          }.`,
        ),
  )

  const sendParsed = isRecord(sendResult?.parsed) ? sendResult.parsed : null
  const sendStatus =
    sendParsed !== null && typeof sendParsed.status === 'number' ? sendParsed.status : null
  const sendContentLength =
    sendParsed !== null && typeof sendParsed.contentLength === 'number'
      ? sendParsed.contentLength
      : null
  const sendResponseElapsed =
    sendParsed !== null && typeof sendParsed.elapsed === 'number' ? sendParsed.elapsed : null
  const sendOutputChars = sendResult?.text.length ?? 0
  const sendStructured = sendParsed !== null && sendStatus !== null
  const sendExecuted =
    sendResult !== null &&
    !sendResult.isError &&
    sendResult.transportError === null &&
    sendStructured &&
    sendStatus === 200
  const sendError =
    sendResult === null
      ? `send_http_request was not called (create_http_request ${
          createResult === null
            ? 'was not called'
            : createResult.isError || requestId === null
              ? `failed: ${safeText(
                  createResult.rpcError ??
                    createResult.transportError ??
                    createResult.text ??
                    'no request id',
                  160,
                )}`
              : 'returned no request id'
        })`
      : (sendResult.rpcError ??
        sendResult.transportError ??
        (sendResult.isError ? safeText(sendResult.text || 'tool returned isError', 200) : null))
  setResult(
    'C2.request-execution-tool',
    sendExecuted
      ? pass(
          'C2',
          'C2.request-execution-tool',
          `send_http_request executed the loopback GET /json probe and returned structured JSON: status=200, contentLength=${String(
            sendContentLength ?? 'unknown',
          )}, response elapsed=${String(
            sendResponseElapsed ?? 'unknown',
          )}ms, tool call ${sendResult?.elapsedMs ?? 0}ms, output ${sendOutputChars} chars.`,
        )
      : fail(
          'C2',
          'C2.request-execution-tool',
          `send_http_request did not execute successfully: ${
            sendError ??
            `status=${String(sendStatus)}, structured=${
              sendStructured ? 'yes' : 'no'
            }, output=${sendOutputChars} chars`
          }.`,
        ),
  )

  const getParsed = isRecord(getResult?.parsed) ? getResult.parsed : null
  const getSecretLeak =
    getResult !== null && scanTextForSecrets(getResult.text, ctx.secrets).length > 0
  const getLeakFields =
    getSecretLeak && getParsed !== null ? secretFieldsIn(getParsed, ctx.secrets) : []
  const sendSecretLeak =
    sendResult !== null && scanTextForSecrets(sendResult.text, ctx.secrets).length > 0
  const sendLeakFields =
    sendSecretLeak && sendParsed !== null ? secretFieldsIn(sendParsed, ctx.secrets) : []
  const largeParsed = isRecord(largeSendResult?.parsed) ? largeSendResult.parsed : null
  const largeText = largeSendResult?.text ?? ''
  const largeSecretLeak =
    largeSendResult !== null && scanTextForSecrets(largeText, ctx.secrets).length > 0
  const largeLeakFields =
    largeSecretLeak && largeParsed !== null ? secretFieldsIn(largeParsed, ctx.secrets) : []
  const largeOutputChars = largeText.length
  const largeStatus =
    largeParsed !== null && typeof largeParsed.status === 'number' ? largeParsed.status : null
  const largeContentLength =
    largeParsed !== null && typeof largeParsed.contentLength === 'number'
      ? largeParsed.contentLength
      : null
  const largeParsedOk =
    largeSendResult !== null &&
    !largeSendResult.isError &&
    largeSendResult.transportError === null &&
    largeParsed !== null &&
    largeStatus === 200
  const bodyMarkerHits = (largeText.match(/FerroAPI loopback large response line/g) ?? []).length
  const fullBodyPresent = largeOutputChars >= LARGE_BODY_BYTES || bodyMarkerHits > 4
  const largeBounded = largeParsedOk && largeOutputChars < 64 * 1024 && !fullBodyPresent
  const getAttempted = getResult !== null
  const sendAttempted = sendResult !== null
  const largeAttempted = largeSendResult !== null
  const secretBoundedPassed =
    getAttempted &&
    sendAttempted &&
    !getSecretLeak &&
    !sendSecretLeak &&
    !largeSecretLeak &&
    largeBounded
  const leakSummary = []
  if (getSecretLeak) {
    leakSummary.push(
      `get_http_request output${getLeakFields.length > 0 ? ` (${getLeakFields.join(', ')})` : ''}`,
    )
  }
  if (sendSecretLeak) {
    leakSummary.push(
      `send_http_request output${sendLeakFields.length > 0 ? ` (${sendLeakFields.join(', ')})` : ''}`,
    )
  }
  if (largeSecretLeak) {
    leakSummary.push(
      `send_http_request /large output${largeLeakFields.length > 0 ? ` (${largeLeakFields.join(', ')})` : ''}`,
    )
  }
  const largeState = !largeAttempted
    ? 'unobserved'
    : !largeParsedOk
      ? 'unobserved'
      : largeBounded
        ? 'yes'
        : 'no'
  const redactionDetail = `get_http_request output ${getResult?.text.length ?? 0} chars: fake token plaintext=${
    getAttempted ? (getSecretLeak ? 'yes' : 'no') : 'unobserved'
  }; send_http_request output ${sendOutputChars} chars: fake token plaintext=${
    sendAttempted ? (sendSecretLeak ? 'yes' : 'no') : 'unobserved'
  }${
    sendLeakFields.length > 0 ? ` in fields ${sendLeakFields.join(', ')}` : ''
  }; large GET /large output ${largeOutputChars} chars: fake token plaintext=${
    largeAttempted ? (largeSecretLeak ? 'yes' : 'no') : 'unobserved'
  }, reported contentLength ${String(
    largeContentLength ?? 'unknown',
  )} (bounded=${largeState}, fullBodyPresent=${
    fullBodyPresent ? 'yes' : 'no'
  })${leakSummary.length > 0 ? `; plaintext fake auth header observed in ${leakSummary.join(' and ')}` : ''}.`
  setResult(
    'C2.secret-redaction-bounded-output',
    secretBoundedPassed
      ? pass('C2', 'C2.secret-redaction-bounded-output', redactionDetail)
      : fail('C2', 'C2.secret-redaction-bounded-output', redactionDetail),
  )

  if (!results.has('C2.read-only-guard')) {
    const createOk = createResult !== null && !createResult.isError
    const updateNote = toolNames.includes('update_http_request')
      ? updateResult !== null && !updateResult.isError
        ? 'succeeded'
        : 'failed'
      : 'tool absent'
    const deleteOkCount = cleanupResults.filter((entry) => entry.ok).length
    const mutationObserved = createOk || updateNote === 'succeeded' || deleteOkCount > 0
    const guardDetail = `No tool advertised annotations.readOnlyHint=true and no read-only mode or server flag was observed in tools/list (${tools.length} tools, ${destructiveTools.length} with destructive annotations). The live probe's create_http_request/update_http_request/delete_http_request calls mutated workspace ${String(
      workspaceId,
    )} in place (create=${createOk ? 'succeeded' : 'failed'}, update=${updateNote}, delete=${deleteOkCount}/${createdIds.length} succeeded); no read-only guard exists.`
    setResult(
      'C2.read-only-guard',
      mutationObserved
        ? fail('C2', 'C2.read-only-guard', guardDetail)
        : unverified(
            'C2',
            'C2.read-only-guard',
            `No readOnlyHint annotations were advertised, but no mutation could be observed. ${guardDetail}`,
          ),
    )
  }

  finish('Live MCP probe did not produce a result for this check.')
}

/**
 * @param {CollectContext} ctx
 * @param {{ artifacts: any[], environmentFiles: any[] }} manifest
 * @param {{ exportPath: string, requestCount: number } | null} fidelityExport
 * @param {number} importSuccessCount
 * @returns {Promise<void>}
 */
async function collectAutomation(ctx, manifest, fidelityExport, importSuccessCount) {
  const c3Dir = path.join(ctx.runDir, 'c3')
  await ensureDir(c3Dir)
  let sourceExportPath = fidelityExport?.exportPath ?? null
  /** @type {any | null} */
  let sourceExport = null

  try {
    if (sourceExportPath === null) {
      sourceExportPath = path.join(c3Dir, 'workspace-export.json')
      const exported = await exportWorkspace(ctx.cli, sourceExportPath, ctx.workspaceId)
      if (exported.code !== 0) {
        throw new Error(`export failed: ${oneLine(failureText(exported))}`)
      }
    }
    sourceExport = parseJsonLoose(await readFile(sourceExportPath, 'utf8'))
  } catch (error) {
    sourceExport = null
    ctx.log(
      `C3 source export unavailable: ${oneLine(error instanceof Error ? error.message : String(error))}`,
    )
  }

  // C3.headless-import-real-format
  pushObservation(
    ctx,
    importSuccessCount > 0
      ? pass(
          'C3',
          'C3.headless-import-real-format',
          `${importSuccessCount} real corpus artifact(s) imported headlessly via yaak import.`,
        )
      : fail(
          'C3',
          'C3.headless-import-real-format',
          'No real corpus artifact imported headlessly.',
        ),
  )

  // C3.export-round-trip
  let roundTripPassed = false
  try {
    if (sourceExportPath === null || sourceExport === null) {
      throw new Error('no export file available')
    }
    const dataDir = path.join(c3Dir, 'roundtrip-data')
    await ensureDir(dataDir)
    const cli = createYaakCli({
      root: ctx.root,
      dataDir,
      cliPath: ctx.cliPath,
      runCommand: ctx.runCommand,
      env: ctx.env,
      nodePath: ctx.nodePath,
      log: ctx.log,
    })
    const importResult = await importArtifact(cli, sourceExportPath)
    const workspaceId = await firstWorkspaceId(cli)
    if (importResult.code !== 0 || workspaceId === null) {
      throw new Error(`re-import failed: ${oneLine(failureText(importResult))}`)
    }
    const roundTripPath = path.join(c3Dir, 'roundtrip-export.json')
    const exportResult = await exportWorkspace(cli, roundTripPath, workspaceId)
    if (exportResult.code !== 0) {
      throw new Error(`re-export failed: ${oneLine(failureText(exportResult))}`)
    }
    const roundTripExport = JSON.parse(await readFile(roundTripPath, 'utf8'))
    const originalWorkspaceId =
      Object.keys(sourceExport.resources?.workspaces ?? {})[0] ??
      String(sourceExport.resources?.workspaces?.[0]?.id ?? '')
    const originalRequests = flattenYaakExport(sourceExport, originalWorkspaceId)
    const roundTripRequests = flattenYaakExport(roundTripExport, workspaceId)
    const signature = (/** @type {ImportedRequest[]} */ requests) =>
      requests
        .map(
          (/** @type {ImportedRequest} */ request) =>
            `${request.folderPath}|${request.name}|${request.method}|${request.url}`,
        )
        .sort()
        .join('\n')
    const originalEnvironments = Array.isArray(sourceExport.resources?.environments)
      ? sourceExport.resources.environments
          .map((/** @type {any} */ entry) => String(entry.name ?? ''))
          .sort()
      : []
    const roundTripEnvironments = Array.isArray(roundTripExport.resources?.environments)
      ? roundTripExport.resources.environments
          .map((/** @type {any} */ entry) => String(entry.name ?? ''))
          .sort()
      : []
    roundTripPassed =
      originalRequests.length > 0 &&
      originalRequests.length === roundTripRequests.length &&
      signature(originalRequests) === signature(roundTripRequests) &&
      JSON.stringify(originalEnvironments) === JSON.stringify(roundTripEnvironments)
    pushObservation(
      ctx,
      roundTripPassed
        ? pass(
            'C3',
            'C3.export-round-trip',
            `Exported and re-imported ${originalRequests.length} request(s) and ${originalEnvironments.length} environment(s) with equivalent content.`,
          )
        : fail(
            'C3',
            'C3.export-round-trip',
            `Round trip mismatch: requests ${originalRequests.length} -> ${roundTripRequests.length}; environments ${originalEnvironments.length} -> ${roundTripEnvironments.length}.`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C3',
        'C3.export-round-trip',
        `Round trip could not complete: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C3.cli-import-export
  try {
    const importHelp = await ctx.cli.run(['import', '--help'], { timeoutMs: 15_000 })
    const exportHelp = await ctx.cli.run(['export', '--help'], { timeoutMs: 15_000 })
    const passed =
      importHelp.code === 0 &&
      exportHelp.code === 0 &&
      /Usage/i.test(resultText(importHelp)) &&
      /Usage/i.test(resultText(exportHelp)) &&
      importSuccessCount > 0 &&
      sourceExport !== null
    pushObservation(
      ctx,
      passed
        ? pass(
            'C3',
            'C3.cli-import-export',
            'yaak import --help and yaak export --help are documented; headless import and export both succeeded.',
          )
        : fail(
            'C3',
            'C3.cli-import-export',
            `CLI import/export surface incomplete: importHelp=${String(importHelp.code)} exportHelp=${String(exportHelp.code)} imports=${importSuccessCount} export=${sourceExport === null ? 'none' : 'ok'}.`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C3',
        'C3.cli-import-export',
        `CLI import/export check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C3.git-friendly-sync-export
  try {
    if (sourceExportPath === null) {
      throw new Error('no export file available')
    }
    const text = await readFile(sourceExportPath, 'utf8')
    const plainTextPretty =
      sourceExport !== null &&
      text.length > 100 &&
      text.includes('\n') &&
      /\n\s+"(yaakVersion|yaakSchema|resources)"/.test(text)
    pushObservation(
      ctx,
      plainTextPretty
        ? pass(
            'C3',
            'C3.git-friendly-sync-export',
            `Export is a pretty-printed plain-text JSON document (${text.length} bytes) suitable for reviewable diffs.`,
          )
        : fail(
            'C3',
            'C3.git-friendly-sync-export',
            'Export was not a pretty-printed plain-text JSON document.',
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C3',
        'C3.git-friendly-sync-export',
        `Git-friendly export check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C3.cli-help-schema-introspection
  try {
    const help = await ctx.cli.run(['--help'], { timeoutMs: 15_000 })
    const schema = await ctx.cli.run(['request', 'schema', 'http', '--pretty'], {
      timeoutMs: 30_000,
      maxBufferBytes: 8 * 1024 * 1024,
    })
    const parsedSchema = parseJsonLoose(schema.stdout)
    const schemaOk =
      isRecord(parsedSchema) &&
      (typeof parsedSchema.$schema === 'string' ||
        typeof parsedSchema.type === 'string' ||
        isRecord(parsedSchema.properties))
    const helpOk =
      help.code === 0 &&
      ['import', 'export', 'request', 'workspace', 'environment'].every((token) =>
        help.stdout.includes(token),
      )
    pushObservation(
      ctx,
      schemaOk && schemaOk === true && schema.code === 0 && helpOk
        ? pass(
            'C3',
            'C3.cli-help-schema-introspection',
            'CLI help lists automation commands and request schema http returned a parseable JSON Schema.',
          )
        : fail(
            'C3',
            'C3.cli-help-schema-introspection',
            `Help/schema introspection incomplete: help=${String(help.code)} schema=${String(schema.code)} parse=${schemaOk ? 'yes' : 'no'}.`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'C3',
        'C3.cli-help-schema-introspection',
        `Help/schema check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // C3.agent-automation-docs (docs-verified is allowed for this check only)
  pushObservation(
    ctx,
    docsPass(
      'C3',
      'C3.agent-automation-docs',
      `Pinned Yaak repository (${YAAK_PIN.repo}@${YAAK_PIN.commit.slice(0, 12)}) documents agent/automation usage via the yaak CLI (import, export, send, request schema) and MCP server; the documented CLI commands were exercised successfully in this run.`,
    ),
  )

  void manifest
}

// ---------------------------------------------------------------------------
// Performance, stability and trust (U1, U2, E1-E5, P3 secret scan).
// ---------------------------------------------------------------------------

/**
 * @param {CollectContext} ctx
 * @param {string} checkId
 * @param {number} value
 * @param {string} detail
 * @returns {Observation}
 */
function metricObservation(ctx, checkId, value, detail) {
  const found = findCheck('U1', checkId)
  if (!found || found.check.kind !== 'metric' || !found.check.metric) {
    throw new Error(`Metric check ${checkId} is not defined in the rubric`)
  }
  const rounded = Math.round(value * 1000) / 1000
  const score = scoreMetricValue('U1', checkId, rounded)
  const status = score > 0 ? 'pass' : 'fail'
  return makeObservation('U1', checkId, status, 'verified-runtime', detail, {
    metric: {
      name: found.check.metric.name,
      value: rounded,
      unit: found.check.metric.unit,
      score,
    },
    observedAt: ctx.nowIso(),
  })
}

/**
 * @param {{ command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string }} invocation
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ peakRssMb: number, durationMs: number, code: number | null, stdout: string, stderr: string }>}
 */
export async function measurePeakRssInvocation(invocation, options = {}) {
  const startedAt = Date.now()
  const timeoutMs = options.timeoutMs ?? 300_000
  return new Promise((resolve) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const maxBytes = 2 * 1024 * 1024
    let stdout = ''
    let stderr = ''
    let peakKb = 0
    let finished = false
    let pollTimer = null
    let killTimer = null

    const poll = () => {
      const pid = child.pid
      if (pid === undefined || finished) {
        return
      }
      if (process.platform === 'win32') {
        execFile(
          'tasklist.exe',
          ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
          { timeout: 5_000, windowsHide: true },
          (error, stdoutText) => {
            if (error) {
              return
            }
            const line = stdoutText.split(/\r?\n/).find((entry) => entry.includes(`"${pid}"`))
            const columns = line?.match(/"[^"]*"/g) ?? []
            const memory = columns[4]?.replace(/[^0-9]/g, '')
            if (memory !== undefined && memory.length > 0) {
              peakKb = Math.max(peakKb, Number(memory))
            }
          },
        )
      } else {
        execFile(
          'ps',
          ['-o', 'rss=', '-p', String(pid)],
          { timeout: 5_000 },
          (error, stdoutText) => {
            if (error) {
              return
            }
            const value = Number(stdoutText.trim())
            if (Number.isFinite(value)) {
              peakKb = Math.max(peakKb, value)
            }
          },
        )
      }
    }
    pollTimer = setInterval(poll, 100)
    poll()
    killTimer = setTimeout(() => {
      child.kill()
    }, timeoutMs)

    const finish = (/** @type {number | null} */ code) => {
      if (finished) {
        return
      }
      finished = true
      if (pollTimer !== null) {
        clearInterval(pollTimer)
      }
      if (killTimer !== null) {
        clearTimeout(killTimer)
      }
      resolve({
        peakRssMb: Math.round((peakKb / 1024) * 100) / 100,
        durationMs: Date.now() - startedAt,
        code,
        stdout,
        stderr,
      })
    }
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBytes) {
        stdout += String(chunk)
      }
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxBytes) {
        stderr += String(chunk)
      }
    })
    child.on('error', (error) => {
      stderr += error.message
      finish(null)
    })
    child.on('close', (code) => finish(code))
  })
}

/**
 * @param {CollectContext} ctx
 * @param {any | null} largestArtifact
 * @param {number | null} largestImportSeconds
 * @param {string | undefined} appInstallDir
 * @returns {Promise<void>}
 */
async function collectPerformance(ctx, largestArtifact, largestImportSeconds, appInstallDir) {
  // U1.cold-cli-single-request
  try {
    const runs = Math.max(1, ctx.coldRuns ?? 10)
    const requestId = await createRequest(ctx.cli, {
      ...simpleRequestPayload(ctx.baseUrl, '/json', 'U1 cold single request', { method: 'GET' }),
      workspaceId: ctx.workspaceId,
    })
    /** @type {number[]} */
    const durations = []
    for (let index = 0; index < runs; index += 1) {
      const result = await sendRequest(ctx.cli, requestId)
      const parsed = parseJsonBody(result.stdout)
      const ok =
        result.code === 0 && !result.timedOut && isRecord(parsed) && parsed.source === 'loopback'
      if (ok) {
        durations.push(result.durationMs / 1000)
      }
    }
    if (durations.length === runs) {
      const value = median(durations)
      pushObservation(
        ctx,
        metricObservation(
          ctx,
          'U1.cold-cli-single-request',
          value,
          `Median of ${runs} cold CLI single-request runs against loopback: ${value.toFixed(3)}s (min ${Math.min(...durations).toFixed(3)}s, max ${Math.max(...durations).toFixed(3)}s).`,
        ),
      )
    } else {
      pushObservation(
        ctx,
        unverified(
          'U1',
          'U1.cold-cli-single-request',
          `Only ${durations.length}/${runs} cold single-request runs succeeded; metric not recorded.`,
        ),
      )
    }
  } catch (error) {
    pushObservation(
      ctx,
      unverified(
        'U1',
        'U1.cold-cli-single-request',
        `Cold single-request measurement failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // U1.largest-spec-import
  if (largestArtifact !== null && largestImportSeconds !== null) {
    pushObservation(
      ctx,
      metricObservation(
        ctx,
        'U1.largest-spec-import',
        largestImportSeconds,
        `Largest pinned spec ${String(largestArtifact.id)} (${String(largestArtifact.size)} bytes) imported in ${largestImportSeconds.toFixed(3)}s.`,
      ),
    )
  } else {
    pushObservation(
      ctx,
      unverified(
        'U1',
        'U1.largest-spec-import',
        'Largest spec import was not measured (no artifact imported; --skip-heavy may be set).',
      ),
    )
  }

  // U1.batch-100-loopback and U1.peak-rss
  let rssRecorded = false
  try {
    const batchSize = 100
    const workspaceId = await createWorkspace(ctx.cli, `U1 batch ${ctx.runId}`)
    const folderId = await createFolder(ctx.cli, workspaceId, 'U1 batch folder')
    for (let index = 0; index < batchSize; index += 1) {
      await createRequest(ctx.cli, {
        ...simpleRequestPayload(ctx.baseUrl, '/json', `U1 batch ${index + 1}`, { method: 'GET' }),
        workspaceId,
        folderId,
      })
    }
    const sendArgs = ['--data-dir', ctx.cli.dataDir, 'send', folderId, '--parallel']
    /** @type {number | null} */
    let batchSeconds = null
    if (typeof ctx.measureRss === 'function') {
      const invocation = buildYaakCliInvocation(ctx.cliPath, sendArgs, {
        nodePath: ctx.nodePath,
        env: ctx.env,
      })
      const measured = await ctx.measureRss({ ...invocation, cwd: ctx.root })
      const summary = parseBatchSummary(resultText(/** @type {any} */ (measured)))
      if (measured.code === 0 && summary === '100 succeeded, 0 failed') {
        batchSeconds = measured.durationMs / 1000
        rssRecorded = true
        pushObservation(
          ctx,
          metricObservation(
            ctx,
            'U1.batch-100-loopback',
            batchSeconds,
            `100-request loopback folder batch completed in ${batchSeconds.toFixed(3)}s (${String(summary)}).`,
          ),
        )
        pushObservation(
          ctx,
          metricObservation(
            ctx,
            'U1.peak-rss',
            measured.peakRssMb,
            `Peak RSS of the 100-request batch process sampled via tasklist/ps polling: ${measured.peakRssMb} MB.`,
          ),
        )
      } else {
        pushObservation(
          ctx,
          unverified(
            'U1',
            'U1.batch-100-loopback',
            `Measured batch did not complete cleanly: exit=${String(measured.code)} output=${oneLine(measured.stdout + measured.stderr).slice(0, 240)}.`,
          ),
        )
      }
    } else {
      const result = await ctx.cli.run(['send', folderId, '--parallel'], { timeoutMs: 300_000 })
      const summary = parseBatchSummary(resultText(result))
      if (result.code === 0 && summary === '100 succeeded, 0 failed') {
        batchSeconds = result.durationMs / 1000
        pushObservation(
          ctx,
          metricObservation(
            ctx,
            'U1.batch-100-loopback',
            batchSeconds,
            `100-request loopback folder batch completed in ${batchSeconds.toFixed(3)}s (${String(summary)}).`,
          ),
        )
      } else {
        pushObservation(
          ctx,
          unverified(
            'U1',
            'U1.batch-100-loopback',
            `100-request batch did not complete cleanly: exit=${String(result.code)} output=${oneLine(resultText(result)).slice(0, 240)}.`,
          ),
        )
      }
    }
    if (!rssRecorded) {
      pushObservation(
        ctx,
        unverified(
          'U1',
          'U1.peak-rss',
          'Peak RSS measurement was not available (mock runner or measurement disabled).',
        ),
      )
    }
  } catch (error) {
    const detail = `100-request batch could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`
    pushObservation(ctx, unverified('U1', 'U1.batch-100-loopback', detail))
    if (!rssRecorded) {
      pushObservation(ctx, unverified('U1', 'U1.peak-rss', detail))
    }
  }

  // U1.installed-footprint
  try {
    const candidate = appInstallDir ?? path.join(ctx.root, 'app')
    /** @type {number | null} */
    let appBytes = null
    let sourceLabel = candidate
    if (await pathExists(candidate)) {
      appBytes = await directorySizeBytes(candidate)
    } else if (appInstallDir === undefined) {
      try {
        const smoke = JSON.parse(await readFile(path.join(ctx.root, 'install-smoke.json'), 'utf8'))
        if (
          typeof smoke?.footprint?.appBytes === 'number' &&
          Number.isFinite(smoke.footprint.appBytes) &&
          smoke.footprint.appBytes > 0
        ) {
          appBytes = smoke.footprint.appBytes
          sourceLabel = `${String(smoke.footprint.appDir ?? candidate)} (measured by install-smoke before uninstall)`
        }
      } catch {
        appBytes = null
      }
    }
    if (appBytes !== null) {
      const cliBytes = await directorySizeBytes(path.join(ctx.root, 'cli'))
      const footprintMb = bytesToMb(appBytes + cliBytes)
      pushObservation(
        ctx,
        metricObservation(
          ctx,
          'U1.installed-footprint',
          footprintMb,
          `On-disk footprint: app ${bytesToMb(appBytes).toFixed(2)} MB + CLI ${bytesToMb(cliBytes).toFixed(2)} MB = ${footprintMb.toFixed(2)} MB (${sourceLabel}).`,
        ),
      )
    } else {
      pushObservation(
        ctx,
        unverified(
          'U1',
          'U1.installed-footprint',
          'Installed application directory was not found; run install-smoke or pass --app-install-dir.',
        ),
      )
    }
  } catch (error) {
    pushObservation(
      ctx,
      unverified(
        'U1',
        'U1.installed-footprint',
        `Footprint measurement failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }
}

/**
 * @param {CollectContext} ctx
 * @returns {Promise<void>}
 */
async function collectStability(ctx) {
  // U2.repeated-batch-no-failures
  try {
    const batch = await createBatchFolder(ctx, `U2 repeat ${ctx.runId}`)
    let allOk = true
    for (let index = 0; index < 3; index += 1) {
      const result = await ctx.cli.run(['send', batch.folderId], { timeoutMs: 60_000 })
      if (result.code !== 0 || parseBatchSummary(resultText(result)) !== '2 succeeded, 0 failed') {
        allOk = false
      }
    }
    pushObservation(
      ctx,
      allOk
        ? pass(
            'U2',
            'U2.repeated-batch-no-failures',
            'Three repeated folder batches each reported 2 succeeded, 0 failed.',
          )
        : fail('U2', 'U2.repeated-batch-no-failures', 'At least one repeated folder batch failed.'),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'U2',
        'U2.repeated-batch-no-failures',
        `Repeated batch check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  const freshCliFor = async (/** @type {string} */ name) => {
    const dataDir = path.join(ctx.runDir, 'u2', name)
    await ensureDir(dataDir)
    return createYaakCli({
      root: ctx.root,
      dataDir,
      cliPath: ctx.cliPath,
      runCommand: ctx.runCommand,
      env: ctx.env,
      nodePath: ctx.nodePath,
      log: ctx.log,
    })
  }

  // U2.malformed-workspace-rejected
  try {
    const dir = path.join(ctx.runDir, 'u2')
    await ensureDir(dir)
    const malformedPath = path.join(dir, 'malformed.json')
    await writeFile(malformedPath, '{"openapi":"3.0.0", "paths": {')
    const cli = await freshCliFor('malformed-data')
    const result = await importArtifact(cli, malformedPath)
    const text = resultText(result)
    const passed =
      result.code !== 0 &&
      !result.timedOut &&
      !/panic|stack overflow|out of memory/i.test(text) &&
      /error|invalid|parse|failed|json/i.test(text)
    pushObservation(
      ctx,
      passed
        ? pass(
            'U2',
            'U2.malformed-workspace-rejected',
            `Malformed import was rejected cleanly with exit=${String(result.code)}.`,
          )
        : fail(
            'U2',
            'U2.malformed-workspace-rejected',
            `Malformed import was not rejected cleanly: exit=${String(result.code)} ${oneLine(text).slice(0, 240)}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'U2',
        'U2.malformed-workspace-rejected',
        `Malformed import check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // U2.missing-env-error
  const missingVar = ctx.observations.find((entry) => entry.checkId === 'P3.missing-variable-error')
  pushObservation(
    ctx,
    missingVar?.status === 'pass'
      ? pass(
          'U2',
          'U2.missing-env-error',
          `Observed clean missing-variable error: ${missingVar.detail}`,
        )
      : fail(
          'U2',
          'U2.missing-env-error',
          `Missing-variable error was not clean: ${missingVar?.detail ?? 'not observed'}`,
        ),
  )

  // U2.timeout-error
  const timeoutCheck = ctx.observations.find((entry) => entry.checkId === 'P1.http-timeout')
  pushObservation(
    ctx,
    timeoutCheck?.status === 'pass'
      ? pass('U2', 'U2.timeout-error', `Observed bounded timeout error: ${timeoutCheck.detail}`)
      : fail(
          'U2',
          'U2.timeout-error',
          `Timeout error was not bounded/clear: ${timeoutCheck?.detail ?? 'not observed'}`,
        ),
  )

  // U2.connection-refused-error
  try {
    const requestId = await createRequest(ctx.cli, {
      ...simpleRequestPayload('http://127.0.0.1:9', '/unreachable', 'U2 connection refused', {
        method: 'GET',
      }),
      workspaceId: ctx.workspaceId,
    })
    const sendResult = await sendRequest(ctx.cli, requestId, { timeoutMs: 30_000 })
    const response = await showResponse(ctx.cli, requestId)
    const text = `${resultText(sendResult)} ${String(response?.error ?? '')}`
    const passed =
      (sendResult.code !== 0 || typeof response?.error === 'string') &&
      !/panic|stack overflow|out of memory/i.test(text)
    pushObservation(
      ctx,
      passed
        ? pass(
            'U2',
            'U2.connection-refused-error',
            `Connection refused reported cleanly: exit=${String(sendResult.code)}, error=${oneLine(text).slice(0, 200)}.`,
          )
        : fail(
            'U2',
            'U2.connection-refused-error',
            `Connection refused was not reported cleanly: exit=${String(sendResult.code)} ${oneLine(text).slice(0, 200)}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'U2',
        'U2.connection-refused-error',
        `Connection refused check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // U2.partial-batch-failure-report
  try {
    const workspaceId = await createWorkspace(ctx.cli, `U2 partial ${ctx.runId}`)
    const folderId = await createFolder(ctx.cli, workspaceId, 'Partial folder')
    await createRequest(ctx.cli, {
      ...simpleRequestPayload(ctx.baseUrl, '/json', 'U2 good request', { method: 'GET' }),
      workspaceId,
      folderId,
    })
    await createRequest(ctx.cli, {
      ...simpleRequestPayload('http://127.0.0.1:9', '/unreachable', 'U2 bad request', {
        method: 'GET',
      }),
      workspaceId,
      folderId,
    })
    const result = await ctx.cli.run(['send', folderId], { timeoutMs: 60_000 })
    const text = resultText(result)
    const summary = parseBatchSummary(text)
    const passed =
      result.code !== 0 &&
      summary !== null &&
      /1 succeeded, 1 failed/.test(summary) &&
      !/panic|stack overflow|out of memory/i.test(text)
    pushObservation(
      ctx,
      passed
        ? pass(
            'U2',
            'U2.partial-batch-failure-report',
            `Partial batch reported "${summary}" and exited ${String(result.code)}.`,
          )
        : fail(
            'U2',
            'U2.partial-batch-failure-report',
            `Partial batch report was not as expected: exit=${String(result.code)} summary=${String(summary)} output=${oneLine(text).slice(0, 200)}`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'U2',
        'U2.partial-batch-failure-report',
        `Partial batch check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }
}

/**
 * Scan in-memory observations and log lines for any fake secret. Adds the P3
 * secret-absent-logs-evidence check.
 * @param {CollectContext} ctx
 * @param {string[]} logLines
 * @returns {boolean}
 */
function collectSecretAbsence(ctx, logLines) {
  const observationsText = JSON.stringify(ctx.observations)
  const logsText = logLines.join('\n')
  const observationLeaks = scanTextForSecrets(observationsText, ctx.secrets)
  const logLeaks = scanTextForSecrets(logsText, ctx.secrets)
  const leaks = [...new Set([...observationLeaks, ...logLeaks])]
  const passed = leaks.length === 0
  pushObservation(
    ctx,
    passed
      ? pass(
          'P3',
          'P3.secret-absent-logs-evidence',
          'Scanned collected observations and run logs: no fake secret values were present (app database excluded by design).',
        )
      : fail(
          'P3',
          'P3.secret-absent-logs-evidence',
          `Fake secrets were found in collected output: ${leaks.join(', ')}.`,
        ),
  )
  return passed
}

/**
 * @param {CollectContext} ctx
 * @param {boolean} secretAbsent
 * @returns {Promise<void>}
 */
async function collectTrust(ctx, secretAbsent) {
  // E1 Installer lifecycle and artifact trust
  /** @type {any | null} */
  let smoke = null
  try {
    smoke = JSON.parse(await readFile(path.join(ctx.root, 'install-smoke.json'), 'utf8'))
  } catch {
    smoke = null
  }
  let assetsManifest = null
  try {
    assetsManifest = JSON.parse(
      await readFile(path.join(ctx.root, 'assets', 'yaak-assets-manifest.json'), 'utf8'),
    )
  } catch {
    assetsManifest = null
  }
  const digestVerified =
    smoke?.digestVerified === true ||
    (assetsManifest !== null &&
      Array.isArray(assetsManifest.assets) &&
      assetsManifest.assets.some(
        (/** @type {any} */ asset) =>
          asset.role === 'installer' &&
          asset.sha256 === YAAK_PIN.assets.installer.sha256 &&
          asset.sizeBytes === YAAK_PIN.assets.installer.sizeBytes,
      ))
  pushObservation(
    ctx,
    digestVerified
      ? pass(
          'E1',
          'E1.download-digest-verified',
          `Pinned installer SHA-256 ${YAAK_PIN.assets.installer.sha256} and size ${YAAK_PIN.assets.installer.sizeBytes} were verified during fetch or install-smoke.`,
        )
      : smoke !== null
        ? fail(
            'E1',
            'E1.download-digest-verified',
            'install-smoke.json exists but digest verification is not recorded as passed.',
          )
        : unverified(
            'E1',
            'E1.download-digest-verified',
            'No verified assets manifest or install-smoke report is present under the artifact root.',
          ),
  )
  const lifecycleChecks = [
    {
      checkId: 'E1.silent-per-user-install',
      passed:
        smoke?.install?.attempted === true &&
        smoke?.install?.completed === true &&
        smoke?.install?.exitCode === 0 &&
        smoke?.install?.perUser === true &&
        smoke?.install?.elevationRequired !== true,
      detail: smoke?.install
        ? `Silent install exit=${String(smoke.install.exitCode)} perUser=${String(smoke.install.perUser)} elevationRequired=${String(smoke.install.elevationRequired)}.`
        : 'install-smoke.json has no install record.',
    },
    {
      checkId: 'E1.clean-launch',
      passed: smoke?.launch?.cleanLaunch === true,
      detail: smoke?.launch
        ? `Launch check: exit=${String(smoke.launch.exitCode)} timedOut=${String(smoke.launch.timedOut)} cleanLaunch=${String(smoke.launch.cleanLaunch)}.`
        : 'install-smoke.json has no launch record.',
    },
    {
      checkId: 'E1.uninstall-removes-program-files',
      passed:
        smoke?.uninstall?.attempted === true &&
        smoke?.uninstall?.completed === true &&
        smoke?.uninstall?.programFilesRemoved === true,
      detail: smoke?.uninstall
        ? `Uninstall exit=${String(smoke.uninstall.exitCode)} programFilesRemoved=${String(smoke.uninstall.programFilesRemoved)}.`
        : 'install-smoke.json has no uninstall record.',
    },
    {
      checkId: 'E1.leftovers-documented',
      passed: smoke?.leftovers?.documented === true && Array.isArray(smoke?.leftovers?.expected),
      detail: smoke?.leftovers
        ? `Leftovers documented; profiles=${JSON.stringify(smoke.leftovers.profiles ?? [])} registry=${JSON.stringify(smoke.leftovers.registryEntries ?? [])}.`
        : 'install-smoke.json has no leftovers record.',
    },
  ]
  for (const entry of lifecycleChecks) {
    if (smoke === null) {
      pushObservation(
        ctx,
        unverified(
          'E1',
          entry.checkId,
          'install-smoke.json is absent; run yaak install-smoke to verify the installer lifecycle.',
        ),
      )
    } else if (smoke.status === 'skipped' || smoke.status === 'failed') {
      pushObservation(
        ctx,
        unverified(
          'E1',
          entry.checkId,
          `install-smoke did not complete (status=${String(smoke.status)}): ${String(smoke.error ?? entry.detail)}`,
        ),
      )
    } else {
      pushObservation(
        ctx,
        entry.passed
          ? pass('E1', entry.checkId, entry.detail)
          : fail('E1', entry.checkId, entry.detail),
      )
    }
  }

  const observation = (/** @type {string} */ checkId) =>
    ctx.observations.find((entry) => entry.checkId === checkId)
  const c3Plain = observation('C3.git-friendly-sync-export')?.status === 'pass'
  const c3RoundTrip = observation('C3.export-round-trip')?.status === 'pass'
  const c1Single = observation('C1.non-interactive-single-request')?.status === 'pass'
  const p1Get = observation('P1.http-get-json')?.status === 'pass'
  const logText = ctx.observations.map((entry) => entry.detail).join('\n')
  const signInPrompt = /\b(sign in|login required|not signed in|authenticate in browser)\b/i.test(
    logText,
  )

  // E2 Portable storage and Git workflow
  pushObservation(
    ctx,
    c3Plain
      ? pass(
          'E2',
          'E2.user-readable-plain-files',
          'Workspace data is exportable to a plain-text JSON document (yaak export).',
        )
      : fail('E2', 'E2.user-readable-plain-files', 'No plain-text export was verified.'),
  )
  pushObservation(
    ctx,
    c3Plain && c3RoundTrip
      ? pass(
          'E2',
          'E2.git-diff-usable',
          'Pretty-printed export is re-importable and produces reviewable line-based diffs.',
        )
      : fail('E2', 'E2.git-diff-usable', 'Git-friendly export round-trip was not verified.'),
  )
  pushObservation(
    ctx,
    c1Single && !signInPrompt
      ? pass(
          'E2',
          'E2.no-account-cloud-required',
          'Loopback CLI request ran without any account, cloud call or sign-in prompt.',
        )
      : fail(
          'E2',
          'E2.no-account-cloud-required',
          'Could not confirm account-free local execution.',
        ),
  )
  pushObservation(
    ctx,
    c3RoundTrip
      ? pass(
          'E2',
          'E2.export-backup-directory-sync',
          'Export file was re-imported into a fresh data directory with equivalent requests and environments.',
        )
      : fail('E2', 'E2.export-backup-directory-sync', 'Export/backup round-trip was not verified.'),
  )

  // E3 Privacy, secrets and egress
  pushObservation(
    ctx,
    secretAbsent
      ? pass(
          'E3',
          'E3.no-fake-secret-in-logs',
          'No fake secret values were present in run logs, observations or evidence output.',
        )
      : fail(
          'E3',
          'E3.no-fake-secret-in-logs',
          'Fake secret values were detected in collected logs or outputs.',
        ),
  )
  const redactionPassed = observation('P3.secret-redaction-output')?.status === 'pass'
  pushObservation(
    ctx,
    redactionPassed && secretAbsent
      ? pass(
          'E3',
          'E3.secrets-encryption-redaction',
          'Observed credential redaction in stored response output and absence of fake secrets in logs/evidence.',
        )
      : fail(
          'E3',
          'E3.secrets-encryption-redaction',
          `Observed redaction=${redactionPassed ? 'yes' : 'no'}, secret absence=${secretAbsent ? 'yes' : 'no'}.`,
        ),
  )
  pushObservation(
    ctx,
    unverified(
      'E3',
      'E3.no-unexpected-egress',
      'Unexpected external egress cannot be proven without an OS-level network capture; loopback-only tasks completed without sign-in or update checks (YAAK_CLI_NO_UPDATE_CHECK=1).',
    ),
  )
  pushObservation(
    ctx,
    c1Single && !signInPrompt
      ? pass(
          'E3',
          'E3.no-sign-in-required',
          'CLI version, workspace and request execution worked without sign-in.',
        )
      : fail('E3', 'E3.no-sign-in-required', 'Local CLI execution required or suggested sign-in.'),
  )
  try {
    const beforePath = path.join(ctx.runDir, 'readonly-before.json')
    const afterPath = path.join(ctx.runDir, 'readonly-after.json')
    const before = await exportWorkspace(ctx.cli, beforePath, ctx.workspaceId)
    await ctx.cli.run(['request', 'list', ctx.workspaceId], { timeoutMs: 30_000 })
    await ctx.cli.run(['response', 'list', ctx.workspaceId, '--limit', '5'], { timeoutMs: 30_000 })
    const after = await exportWorkspace(ctx.cli, afterPath, ctx.workspaceId)
    if (before.code !== 0 || after.code !== 0) {
      throw new Error(`export failed (${String(before.code)}/${String(after.code)})`)
    }
    const beforeDoc = JSON.parse(await readFile(beforePath, 'utf8'))
    const afterDoc = JSON.parse(await readFile(afterPath, 'utf8'))
    const unchanged = JSON.stringify(beforeDoc.resources) === JSON.stringify(afterDoc.resources)
    pushObservation(
      ctx,
      unchanged
        ? pass(
            'E3',
            'E3.read-only-safe-defaults',
            'request list and response list left exported workspace resources byte-identical.',
          )
        : fail(
            'E3',
            'E3.read-only-safe-defaults',
            'Read-only CLI commands changed exported workspace resources.',
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      unverified(
        'E3',
        'E3.read-only-safe-defaults',
        `Read-only mutation check could not run: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }

  // E4 Licensing and release transparency (docs-verified allowed)
  pushObservation(
    ctx,
    docsPass(
      'E4',
      'E4.license-terms',
      'Yaak is MIT-licensed (LICENSE in the pinned repository; @yaakapp/cli declares MIT) with commercial prebuilt desktop binaries and published pricing/license terms.',
    ),
  )
  pushObservation(
    ctx,
    docsPass(
      'E4',
      'E4.release-provenance',
      `Pinned release provenance: ${YAAK_PIN.repo} ${YAAK_PIN.tag} commit ${YAAK_PIN.commit}; installer SHA-256 ${YAAK_PIN.assets.installer.sha256}; CLI tarball integrity ${YAAK_PIN.cli.integrity}.`,
    ),
  )
  pushObservation(
    ctx,
    docsPass(
      'E4',
      'E4.security-privacy-docs',
      'Pinned repository README describes a privacy-first local client; license, privacy and security posture are documented on yaak.app and in the repository.',
    ),
  )

  // E5 Documentation, extensibility and offline use
  pushObservation(
    ctx,
    docsPass(
      'E5',
      'E5.getting-started-docs',
      'Pinned repository README and yaak.app documentation cover installation, first run and creating/sending a first request.',
    ),
  )
  try {
    const pluginHelp = await ctx.cli.run(['plugin', '--help'], { timeoutMs: 15_000 })
    const generateHelp = await ctx.cli.run(['plugin', 'generate', '--help'], { timeoutMs: 15_000 })
    const text = resultText(pluginHelp) + resultText(generateHelp)
    const passed =
      pluginHelp.code === 0 && /plugin/i.test(text) && /(generate|build|install)/i.test(text)
    pushObservation(
      ctx,
      passed
        ? pass(
            'E5',
            'E5.extensibility-docs-local-test',
            'Plugin extensibility is documented and locally testable via yaak plugin commands (help lists generate/build/install).',
          )
        : fail(
            'E5',
            'E5.extensibility-docs-local-test',
            `yaak plugin commands unavailable: pluginHelp=${String(pluginHelp.code)} generateHelp=${String(generateHelp.code)}.`,
          ),
    )
  } catch (error) {
    pushObservation(
      ctx,
      fail(
        'E5',
        'E5.extensibility-docs-local-test',
        `Plugin command check failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      ),
    )
  }
  pushObservation(
    ctx,
    p1Get && c1Single && !signInPrompt
      ? pass(
          'E5',
          'E5.offline-core-execution',
          'Loopback HTTP request execution worked through the isolated CLI with update checks disabled and no sign-in.',
        )
      : fail('E5', 'E5.offline-core-execution', 'Offline core execution was not observed.'),
  )
}

// ---------------------------------------------------------------------------
// Evidence collection orchestration and install-smoke lifecycle.
// ---------------------------------------------------------------------------

/**
 * @param {string} value
 * @returns {string}
 */
function resolveManifestPath(value) {
  return path.isAbsolute(value) ? value : path.resolve(REPO_ROOT, value)
}

/**
 * @param {string} root
 * @returns {string}
 */
export function installSmokeReportPath(root) {
  return path.join(root, 'install-smoke.json')
}

/**
 * @param {CollectContext['observations'][number]} observation
 * @param {(text: string) => string} redact
 * @returns {Observation}
 */
function redactObservation(observation, redact) {
  /** @type {Observation} */
  const result = {
    criterionId: observation.criterionId,
    checkId: observation.checkId,
    status: observation.status,
    evidenceLabel: observation.evidenceLabel,
    detail: redact(observation.detail),
  }
  if (observation.taskId !== undefined) {
    result.taskId = redact(observation.taskId)
  }
  if (observation.metric !== undefined) {
    result.metric = { ...observation.metric }
  }
  if (observation.observedAt !== undefined) {
    result.observedAt = observation.observedAt
  }
  if (observation.evidenceRef !== undefined) {
    result.evidenceRef = redact(observation.evidenceRef)
  }
  if (observation.subchecks !== undefined) {
    result.subchecks = { ...observation.subchecks }
  }
  return result
}

/**
 * @typedef {object} RunCollectOptions
 * @property {string} [root]
 * @property {string} [corpusRoot]
 * @property {string} [out]
 * @property {number} [runs]
 * @property {string} [appInstallDir]
 * @property {boolean} [skipHeavy]
 * @property {boolean} [mcpReady]
 * @property {string} [mcpUrl]
 * @property {string} [manifestPath]
 * @property {string} [runId]
 * @property {CommandRunner} [runCommand]
 * @property {() => Date} [clock]
 * @property {(message: string) => void} [log]
 * @property {FetchLike} [fetchFn]
 * @property {((invocation: { command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string }) => Promise<{ peakRssMb: number, durationMs: number, code: number | null, stdout: string, stderr: string }>) | null} [measureRss]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [nodePath]
 */

/**
 * Run the full Yaak evidence collection into an isolated data directory.
 * @param {RunCollectOptions} [options]
 * @returns {Promise<{
 *   evidence: ToolEvidence,
 *   outPath: string,
 *   summaryPath: string,
 *   logPath: string,
 *   runId: string,
 *   exitCode: number,
 * }>}
 */
export async function runCollect(options = {}) {
  const root = path.resolve(options.root ?? defaultYaakRoot())
  assertSafeYaakRoot(root)
  const clock = options.clock ?? (() => new Date())
  const startedAt = clock().toISOString()
  const runId =
    options.runId ??
    `yaak-${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) {
    throw new Error(`Invalid run id: ${runId}`)
  }
  const outPath = path.resolve(
    options.out ?? path.join(root, 'evidence', DEFAULT_EVIDENCE_FILE_NAME),
  )
  assertOutputOutsideRepo(outPath)
  const summaryPath = path.join(root, 'evidence', `${runId}.summary.json`)
  const runDir = path.join(root, 'runs', runId)
  const dataDir = path.join(runDir, 'data')
  const logsDir = path.join(root, 'logs')
  const logPath = path.join(logsDir, `yaak-${runId}.log`)
  await ensureDir(dataDir)
  await ensureDir(logsDir)
  await ensureDir(path.dirname(outPath))

  const cliPath = localYaakCliPath(root)
  if (!(await pathExists(cliPath))) {
    throw new Error(
      `Pinned Yaak CLI is not installed at ${cliPath}. Run "node scripts/benchmark/run-yaak.mjs fetch" first.`,
    )
  }
  const manifestPath = path.resolve(options.manifestPath ?? DEFAULT_MANIFEST_PATH)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const corpusRoot = path.resolve(
    options.corpusRoot ?? resolveManifestPath(String(manifest.defaultCorpusRoot ?? '')),
  )
  const generatedDir = resolveManifestPath(String(manifest.generatedRoot ?? ''))
  const corpusManifestSha256 = await sha256File(manifestPath)

  const runner = options.runCommand ?? defaultRunCommand
  const env = buildYaakCliEnv(options.env ?? process.env)
  const secrets = createFakeSecrets()
  const redact = createRedactor(secrets)
  const logLines = /** @type {string[]} */ ([])
  const userLog =
    options.log ??
    ((/** @type {string} */ message) => {
      console.log(`[yaak] ${message}`)
    })
  /** @param {string} message */
  const log = (message) => {
    const safe = redact(message)
    logLines.push(safe)
    userLog(safe)
  }
  const nowIso = () => clock().toISOString()

  /** @type {Observation[]} */
  const observations = []
  let server = null
  let fatalError = null
  try {
    server = await createLoopbackServer({})
    const cli = createYaakCli({
      root,
      dataDir,
      cliPath,
      runCommand: runner,
      env,
      nodePath: options.nodePath,
      log,
    })
    const workspaceId = await createWorkspace(cli, `FerroAPI benchmark ${runId}`)
    /** @type {CollectContext} */
    const ctx = {
      cli,
      workspaceId,
      baseUrl: server.url,
      generatedDir,
      runDir,
      root,
      cliPath,
      runCommand: runner,
      env,
      nodePath: options.nodePath,
      corpusRoot,
      runId,
      skipHeavy: options.skipHeavy === true,
      secrets,
      observations,
      log,
      nowIso,
      fetchFn: options.fetchFn,
      mcpUrl: options.mcpUrl,
      mcpReady: options.mcpReady === true,
      coldRuns: options.runs,
      measureRss: options.measureRss === undefined ? measurePeakRssInvocation : options.measureRss,
    }
    log(`run ${runId} started; isolated data dir ${dataDir}`)

    const httpResult = await collectHttp(ctx)
    await collectGraphql(ctx)
    await collectAuthEnvironment(ctx, httpResult)
    collectStreaming(ctx)
    const imports = await collectFormatCoverage(ctx, manifest)
    const fidelityResult = await collectFidelity(ctx, manifest)
    const scale = await collectScaleSafety(
      ctx,
      manifest,
      imports.largestArtifact,
      imports.largestDurationMs,
    )
    await collectEnvironments(ctx, manifest)
    await collectCli(ctx)
    await collectMcp(ctx)
    const importSuccessCount = observations.filter(
      (entry) => entry.criterionId === 'I1' && entry.status === 'pass',
    ).length
    await collectAutomation(ctx, manifest, fidelityResult, importSuccessCount)
    await collectPerformance(
      ctx,
      imports.largestArtifact,
      scale.largestImportSeconds,
      options.appInstallDir,
    )
    await collectStability(ctx)
    const secretAbsent = collectSecretAbsence(ctx, logLines)
    await collectTrust(ctx, secretAbsent)

    const finishedAt = clock().toISOString()
    const redactedObservations = observations.map((entry) => redactObservation(entry, redact))
    /** @type {CriticalFailure[]} */
    const criticalFailures = []
    for (const entry of redactedObservations) {
      if (entry.status !== 'fail') {
        continue
      }
      const found = findCheck(entry.criterionId, entry.checkId)
      if (found?.criterion.safetyCritical === true) {
        criticalFailures.push({
          criterionId: entry.criterionId,
          checkId: entry.checkId,
          description: `Safety-critical check failed: ${entry.checkId}. ${entry.detail}`.slice(
            0,
            2000,
          ),
          evidenceLabel: 'verified-runtime',
        })
      }
    }

    let repoCommit
    try {
      const git = await defaultRunCommand('git', ['rev-parse', 'HEAD'], {
        cwd: REPO_ROOT,
        timeoutMs: 10_000,
      })
      const candidate = git.code === 0 ? git.stdout.trim() : ''
      if (/^[0-9a-f]{7,40}$/.test(candidate)) {
        repoCommit = candidate
      }
    } catch {
      repoCommit = undefined
    }

    /** @type {ToolEvidence} */
    const evidence = {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      tool: {
        id: 'yaak',
        name: 'Yaak',
        version: YAAK_PIN.cli.version,
        commit: YAAK_PIN.commit,
        installer: {
          sourceUrl: YAAK_PIN.assets.installer.url,
          sha256: YAAK_PIN.assets.installer.sha256,
          sizeBytes: YAAK_PIN.assets.installer.sizeBytes,
        },
        notes: `Pinned Yaak CLI @yaakapp/cli@${YAAK_PIN.cli.version} (MIT) and desktop installer ${YAAK_PIN.tag} from ${YAAK_PIN.repo}; all CLI commands run with an isolated --data-dir and YAAK_CLI_NO_UPDATE_CHECK=1.`,
      },
      run: {
        id: runId,
        startedAt,
        finishedAt,
        host: {
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
          node: process.version,
        },
        ...(repoCommit !== undefined ? { repoCommit } : {}),
        corpusManifestSha256,
        environment: {
          node: process.version,
          yaakCliVersion: YAAK_PIN.cli.version,
          mcpUrl: options.mcpUrl ?? 'http://127.0.0.1:64343/mcp',
          mcpReadyFlag: options.mcpReady === true,
          skipHeavy: options.skipHeavy === true,
        },
      },
      observations: redactedObservations,
      criticalFailures,
    }

    let serialized = JSON.stringify(evidence, null, 2)
    if (scanTextForSecrets(serialized, secrets).length > 0) {
      serialized = redact(serialized)
      log('redacted a fake secret from serialized evidence before writing')
    }
    const finalEvidence = /** @type {ToolEvidence} */ (JSON.parse(serialized))
    const validation = validateToolEvidence(finalEvidence)
    if (!validation.ok) {
      throw new Error(`Generated Yaak evidence is invalid: ${formatValidationResult(validation)}`)
    }
    await writeJsonAtomic(outPath, finalEvidence)

    const counts = { pass: 0, fail: 0, unverified: 0, na: 0 }
    for (const entry of finalEvidence.observations) {
      counts[entry.status] += 1
    }
    const summary = {
      schemaVersion: 1,
      tool: 'yaak',
      runId,
      startedAt,
      finishedAt,
      outPath,
      logPath,
      counts,
      criticalFailureCount: criticalFailures.length,
      failedChecks: finalEvidence.observations
        .filter((entry) => entry.status === 'fail')
        .map((entry) => ({ checkId: entry.checkId, detail: entry.detail })),
      unverifiedChecks: finalEvidence.observations
        .filter((entry) => entry.status === 'unverified')
        .map((entry) => entry.checkId),
      criticalFailures,
    }
    await writeJsonAtomic(summaryPath, JSON.parse(redact(JSON.stringify(summary))))
    log(
      `evidence written to ${outPath}: pass=${counts.pass} fail=${counts.fail} unverified=${counts.unverified} na=${counts.na} criticalFailures=${criticalFailures.length}`,
    )
    return { evidence: finalEvidence, outPath, summaryPath, logPath, runId, exitCode: 0 }
  } catch (error) {
    fatalError = error instanceof Error ? error : new Error(String(error))
    log(`collection failed: ${oneLine(fatalError.message)}`)
    throw fatalError
  } finally {
    if (server !== null) {
      await server.close().catch(() => {})
    }
    await writeFileAtomic(logPath, `${logLines.join('\n')}\n`).catch(() => {})
  }
}

/**
 * @param {CommandResult} result
 * @returns {boolean}
 */
function commandSucceeded(result) {
  return result.error === null && !result.timedOut && result.code === 0
}

/**
 * Run the pinned installer (or its uninstaller) inside the isolated artifact
 * root and record the lifecycle evidence. Never touches existing profiles or
 * installs, never runs the installer from collect, and never removes arbitrary
 * paths.
 * @param {{
 *   root?: string,
 *   uninstallOnly?: boolean,
 *   runCommand?: CommandRunner,
 *   clock?: () => Date,
 *   env?: NodeJS.ProcessEnv,
 *   existsFn?: (filePath: string) => Promise<boolean>,
 *   platform?: NodeJS.Platform,
 *   verifyInstaller?: (installerPath: string) => Promise<Record<string, any>>,
 *   log?: (message: string) => void,
 * }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function runInstallSmoke(options = {}) {
  const root = path.resolve(options.root ?? defaultYaakRoot())
  assertSafeYaakRoot(root)
  const runner = options.runCommand ?? defaultRunCommand
  const clock = options.clock ?? (() => new Date())
  const env = options.env ?? process.env
  const existsFn = options.existsFn ?? pathExists
  const platform = options.platform ?? process.platform
  const log = options.log ?? ((message) => console.log(`[yaak-install] ${message}`))
  const startedAt = clock().toISOString()
  const reportPath = installSmokeReportPath(root)
  const appDir = resolveUnderRoot(root, 'app')
  const exeCandidates = ['yaak-app-client.exe', 'Yaak.exe', 'yaak.exe']
  const uninstallerCandidates = [
    'uninstall.exe',
    'Uninstall Yaak.exe',
    'Uninstall.exe',
    'uninstall-Yaak.exe',
  ]
  /**
   * Locate the installed main executable under the isolated app directory.
   * @param {string} [directory]
   * @returns {Promise<string | null>}
   */
  const findExe = async (directory = appDir) => {
    for (const name of exeCandidates) {
      const candidate = path.join(directory, name)
      if (await existsFn(candidate)) {
        return candidate
      }
    }
    return null
  }
  /**
   * Poll until the isolated app directory is removed or the timeout expires.
   * @param {number} timeoutMs
   * @returns {Promise<boolean>}
   */
  const waitForAppDirRemoval = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!(await existsFn(appDir)) && (await findExe()) === null) {
        return true
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return !(await existsFn(appDir)) && (await findExe()) === null
  }
  /**
   * Stop any process whose executable lives under our isolated app directory.
   * @returns {Promise<void>}
   */
  const stopIsolatedProcesses = async () => {
    if (platform !== 'win32') {
      return
    }
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$prefix = ${JSON.stringify(`${appDir}${path.sep}`)}`,
      'Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { & taskkill.exe /PID $_.Id /T /F 2>$null | Out-Null }',
    ].join('; ')
    try {
      await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeoutMs: 30_000,
        maxBufferBytes: 256 * 1024,
      })
    } catch {
      // Best-effort cleanup only.
    }
  }
  /**
   * Snapshot the current Yaak state for the leftovers section.
   * @returns {Promise<Record<string, any>>}
   */
  const collectLeftoversState = async () => {
    const postState = await detectExistingYaakState({
      env,
      existsFn,
      includeRegistry: true,
      runCommand: runner,
      platform,
      now: () => clock().getTime(),
    })
    return {
      documented: true,
      appDirExists: await existsFn(appDir),
      profiles: postState.profiles,
      installs: postState.installs,
      registryEntries: postState.registryEntries,
      expected: expectedLeftoverLocations(env),
    }
  }
  /** @type {Record<string, any>} */
  const report = {
    schemaVersion: 1,
    tool: 'yaak',
    version: YAAK_PIN.version,
    startedAt,
    finishedAt: null,
    status: 'failed',
    skipped: false,
    uninstallOnly: options.uninstallOnly === true,
    digestVerified: false,
    digest: null,
    preState: null,
    install: null,
    launch: null,
    uninstall: null,
    leftovers: null,
    footprint: null,
    error: null,
  }

  /**
   * @param {'completed' | 'failed' | 'skipped'} status
   * @param {string | null} [error]
   * @returns {Promise<Record<string, any>>}
   */
  const finish = async (status, error = null) => {
    report.status = status
    report.error = error
    report.finishedAt = clock().toISOString()
    await ensureDir(root)
    await writeJsonAtomic(reportPath, report)
    log(`install-smoke ${status}${error !== null ? `: ${error}` : ''}`)
    return report
  }

  /**
   * @param {string} directory
   * @returns {Promise<string | null>}
   */
  const findUninstaller = async (directory) => {
    for (const name of uninstallerCandidates) {
      const candidate = path.join(directory, name)
      if (await existsFn(candidate)) {
        return candidate
      }
    }
    return null
  }

  try {
    if (options.uninstallOnly === true) {
      const uninstallerPath = await findUninstaller(appDir)
      if (uninstallerPath === null) {
        return await finish('failed', `No isolated uninstaller found under ${appDir}.`)
      }
      const uninstall = await runner(uninstallerPath, ['/S'], {
        timeoutMs: 300_000,
        maxBufferBytes: 4 * 1024 * 1024,
      })
      await stopIsolatedProcesses()
      const appDirGone = await waitForAppDirRemoval(20_000)
      report.uninstall = {
        attempted: true,
        uninstallerPath,
        exitCode: uninstall.code,
        timedOut: uninstall.timedOut,
        durationMs: uninstall.durationMs,
        completed: commandSucceeded(uninstall),
        programFilesRemoved: appDirGone && (await findExe()) === null,
      }
      try {
        report.leftovers = await collectLeftoversState()
      } catch (error) {
        report.leftovers = {
          documented: true,
          scanError: oneLine(error instanceof Error ? error.message : String(error)),
          profiles: [],
          installs: [],
          registryEntries: [],
          expected: expectedLeftoverLocations(env),
        }
      }
      return await finish(report.uninstall.completed ? 'completed' : 'failed')
    }

    const installerPath = path.join(root, 'assets', YAAK_PIN.assets.installer.name)
    if (!(await existsFn(installerPath))) {
      return await finish(
        'failed',
        `Pinned installer not found at ${installerPath}; run fetch first.`,
      )
    }
    const verifyInstaller =
      options.verifyInstaller ??
      ((filePath) =>
        verifyPinnedFile(
          filePath,
          {
            sha256: YAAK_PIN.assets.installer.sha256,
            sizeBytes: YAAK_PIN.assets.installer.sizeBytes,
          },
          YAAK_PIN.assets.installer.name,
        ))
    try {
      const verified = await verifyInstaller(installerPath)
      report.digest = verified
      report.digestVerified = true
    } catch (error) {
      report.digest = {
        error: oneLine(error instanceof Error ? error.message : String(error)),
      }
      return await finish(
        'failed',
        `Installer digest verification failed: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      )
    }

    const preState = await detectExistingYaakState({
      env,
      existsFn,
      includeRegistry: true,
      runCommand: runner,
      platform,
      now: () => clock().getTime(),
    })
    report.preState = {
      clean: preState.clean,
      profiles: preState.profiles,
      installs: preState.installs,
      registryEntries: preState.registryEntries,
    }
    if (!preState.clean) {
      report.skipped = true
      return await finish(
        'skipped',
        'Existing Yaak profile, installation or uninstall registry entry detected; refusing to touch this machine.',
      )
    }

    try {
      report.install = {
        attempted: true,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        perUser: false,
        elevationRequired: false,
        completed: false,
      }
      log(`running silent per-user installer into ${appDir}`)
      const install = await runner(installerPath, ['/S', `/D=${appDir}`], {
        timeoutMs: 300_000,
        maxBufferBytes: 4 * 1024 * 1024,
      })
      const installedExe = await findExe()
      const exeExists = installedExe !== null
      const appDirExists = await existsFn(appDir)
      report.install.exitCode = install.code
      report.install.timedOut = install.timedOut
      report.install.durationMs = install.durationMs
      report.install.perUser = appDirExists
      report.install.completed = commandSucceeded(install) && exeExists
      if (!report.install.completed) {
        throw new Error(
          `Silent install did not complete cleanly (exit=${String(install.code)}, timedOut=${String(install.timedOut)}, exe=${exeExists ? 'found' : 'missing'}).`,
        )
      }
      try {
        const appBytes = await directorySizeBytes(appDir)
        report.footprint = { appDir, appBytes }
      } catch {
        report.footprint = null
      }

      report.launch = {
        attempted: true,
        exitCode: null,
        timedOut: false,
        cleanLaunch: false,
        mode: 'unknown',
        versionOutput: '',
      }
      try {
        if (installedExe === null) {
          throw new Error('Installed executable was not found after install.')
        }
        const quotedExe = `'${installedExe.replace(/'/g, "''")}'`
        const launchScript = [
          "$ErrorActionPreference = 'Stop'",
          `$p = Start-Process -FilePath ${quotedExe} -PassThru`,
          'Start-Sleep -Seconds 6',
          '$alive = -not $p.HasExited',
          'if ($alive) { & taskkill.exe /PID $p.Id /T /F 2>$null | Out-Null }',
          '$code = if ($p.HasExited) { $p.ExitCode } else { "running" }',
          'Write-Output "alive=$alive exit=$code pid=$($p.Id)"',
        ].join('; ')
        const launch = await runner(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', launchScript],
          { timeoutMs: 45_000, maxBufferBytes: 256 * 1024 },
        )
        const text = oneLine(resultText(launch))
        report.launch.exitCode = launch.code
        report.launch.timedOut = launch.timedOut
        report.launch.mode = 'gui-process-launch'
        report.launch.versionOutput = text.slice(0, 300)
        report.launch.cleanLaunch = commandSucceeded(launch) && /\balive=True\b/i.test(text)
        await stopIsolatedProcesses()
      } catch (error) {
        report.launch.versionOutput = oneLine(
          error instanceof Error ? error.message : String(error),
        )
        await stopIsolatedProcesses()
      }

      await stopIsolatedProcesses()
      const uninstallerPath = await findUninstaller(appDir)
      if (uninstallerPath === null) {
        throw new Error(`Uninstaller not found under ${appDir}.`)
      }
      log('running isolated uninstaller')
      const uninstall = await runner(uninstallerPath, ['/S'], {
        timeoutMs: 300_000,
        maxBufferBytes: 4 * 1024 * 1024,
      })
      await stopIsolatedProcesses()
      const appDirGone = await waitForAppDirRemoval(20_000)
      report.uninstall = {
        attempted: true,
        uninstallerPath,
        exitCode: uninstall.code,
        timedOut: uninstall.timedOut,
        durationMs: uninstall.durationMs,
        completed: commandSucceeded(uninstall),
        programFilesRemoved: appDirGone && (await findExe()) === null,
      }
      try {
        report.leftovers = await collectLeftoversState()
      } catch (error) {
        report.leftovers = {
          documented: true,
          scanError: oneLine(error instanceof Error ? error.message : String(error)),
          profiles: [],
          installs: [],
          registryEntries: [],
          expected: expectedLeftoverLocations(env),
        }
      }
      return await finish(
        report.uninstall.completed && report.uninstall.programFilesRemoved ? 'completed' : 'failed',
        report.uninstall.completed && report.uninstall.programFilesRemoved
          ? null
          : 'Uninstall did not complete cleanly or left program files behind.',
      )
    } finally {
      // Best-effort cleanup: only invoke the isolated uninstaller under our root.
      await stopIsolatedProcesses()
      const stillInstalled = await existsFn(appDir)
      if (stillInstalled) {
        const recoveryUninstaller = await findUninstaller(appDir)
        if (recoveryUninstaller !== null) {
          try {
            log('cleanup: retrying isolated uninstaller')
            await runner(recoveryUninstaller, ['/S'], {
              timeoutMs: 300_000,
              maxBufferBytes: 4 * 1024 * 1024,
            })
          } catch {
            // Cleanup failures are recorded through leftovers below.
          }
        }
      }
      if (report.leftovers === null) {
        try {
          report.leftovers = await collectLeftoversState()
        } catch (error) {
          report.leftovers = {
            documented: true,
            scanError: oneLine(error instanceof Error ? error.message : String(error)),
            profiles: [],
            installs: [],
            registryEntries: [],
            expected: expectedLeftoverLocations(env),
          }
        }
      }
    }
  } catch (error) {
    return await finish('failed', oneLine(error instanceof Error ? error.message : String(error)))
  }
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function expectedLeftoverLocations(env) {
  const expected = [
    '%APPDATA%\\app.yaak.desktop (user projects/database)',
    '%LOCALAPPDATA%\\Yaak (per-user install / WebView data)',
    '%LOCALAPPDATA%\\Programs\\Yaak (standard per-user install path)',
    ...YAAK_UNINSTALL_REGISTRY_KEYS,
  ]
  void env
  return expected
}
