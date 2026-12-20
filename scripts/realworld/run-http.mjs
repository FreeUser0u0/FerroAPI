#!/usr/bin/env node
// @ts-check
// Exercise generated and imported requests against a local loopback HTTP and
// GraphQL server, verify secret redaction and sentinel integrity, and record
// per-request timings.

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { runCommand } from './lib/exec.mjs'
import {
  copyIntoRoot,
  fileInfo,
  median,
  pathExists,
  readJsonFile,
  safeJoin,
  sha256Text,
  writeJsonFile,
} from './lib/fs-util.mjs'
import {
  BINARY_BYTES,
  CHUNKED_CHUNKS,
  createLoopbackServer,
  DEFAULT_PREVIEW_BYTES,
  GZIP_PAYLOAD,
  JSON_PAYLOAD,
  LARGE_BODY_BYTES,
} from './lib/http-server.mjs'
import {
  buildRuntimeManifest,
  loadManifest,
  manifestPath,
  resolveCorpusRoot,
  resolveGeneratedRoot,
  verifyCorpus,
} from './lib/manifest.mjs'
import {
  createTempRunRoot,
  createWorkspace,
  removeOwnedRunRoot,
  verifySentinelFiles,
  writeEnvironment,
  writeSentinelFiles,
} from './lib/workspace.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const cargoManifest = path.join(repoRoot, 'src-tauri', 'Cargo.toml')
const testTarget = 'realworld_corpus'

const IMPORTED_ARTIFACT_IDS = [
  'swagger-petstore-openapi',
  'oas-examples-2.0-petstore',
  'oas-examples-3.0-request-examples',
  'oai-v3.0-pass-petstore',
  'newman-sample-collection',
  'newman-overrides-collection',
  'newman-multi-level-folders-v2',
  'newman-redirect-with-body',
  'newman-globals-env-data-files',
  'insomnia-v4-export',
  'bruno-migrate-to-yml-collection',
  'bruno-generate-docs-collection',
  'postman-collection-v2-http-status',
  'postman-collection-nested-v2',
  'postman-collection-nested-v2-no-names',
]

const IMPORTED_BASE_VALUES = new Map([
  ['baseUrl', 'BASE_URL'],
  ['host', 'BASE_URL'],
  ['url', 'BASE_URL'],
  ['token', 'fixture-imported-token'],
  ['apiKey', 'fixture-imported-api-key'],
  ['petId', '1'],
  ['orderId', '1'],
  ['param1', 'one'],
  ['param2', 'two'],
  ['username', 'fixture-user'],
  ['global', 'fixture-global'],
  ['env', 'fixture-env'],
  ['data', 'fixture-data'],
  ['dummyVar', 'fixture-dummy'],
  ['prsE', 'fixture-prs'],
  ['prsG', 'fixture-prs'],
])

/**
 * @typedef {Object} Check
 * @property {string} name
 * @property {boolean} pass
 * @property {any} [detail]
 */

/**
 * @typedef {Object} Options
 * @property {number} runs
 * @property {string | null} corpusRoot
 * @property {boolean} cleanup
 * @property {boolean} help
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
  /** @type {Options} */
  const options = { runs: 3, corpusRoot: null, cleanup: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--cleanup') {
      options.cleanup = true
    } else if (arg === '--corpus') {
      options.corpusRoot = requireValue(argv, ++index, '--corpus')
    } else if (arg.startsWith('--corpus=')) {
      options.corpusRoot = arg.slice('--corpus='.length)
    } else if (arg === '--runs') {
      options.runs = parseRuns(requireValue(argv, ++index, '--runs'))
    } else if (arg.startsWith('--runs=')) {
      options.runs = parseRuns(arg.slice('--runs='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

/**
 * @param {string[]} argv
 * @param {number} index
 * @param {string} flag
 * @returns {string}
 */
function requireValue(argv, index, flag) {
  const value = argv[index]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

/**
 * @param {string} raw
 * @returns {number}
 */
function parseRuns(raw) {
  const runs = Number(raw)
  if (!Number.isInteger(runs) || runs < 1 || runs > 10) {
    throw new Error('--runs must be an integer between 1 and 10')
  }
  return runs
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/realworld/run-http.mjs [options]',
      '',
      'Options:',
      '  --corpus <dir>  Corpus root (default: manifest.defaultCorpusRoot)',
      '  --runs <n>      Number of local HTTP/GraphQL measured runs, 1-10 (default: 3)',
      '  --cleanup       Remove the harness-owned temp run root after printing results',
      '  --help, -h      Show this help',
      '',
    ].join('\n'),
  )
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeRel(value) {
  return value.split(path.sep).join('/')
}

/**
 * @param {string} raw
 * @returns {string}
 */
function safeLogName(raw) {
  return raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-')
}

/**
 * @param {string} raw
 * @returns {string}
 */
function rewriteImportedUrl(raw) {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return ''
  }
  const normalized = trimmed.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, key) => {
    return `{{${String(key).trim()}}}`
  })
  /**
   * @param {string} tail
   * @returns {string}
   */
  const withBase = (tail) => {
    if (tail.length === 0) {
      return '{{base_url}}'
    }
    if (tail.startsWith('/')) {
      return `{{base_url}}${tail}`
    }
    return `{{base_url}}/${tail.replace(/^\/+/, '')}`
  }
  const absolute = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*(.*)$/.exec(normalized)
  if (absolute) {
    return withBase(absolute[1] ?? '')
  }
  const leadingTemplate = /^\{\{[^}]+\}\}(.*)$/.exec(normalized)
  if (leadingTemplate) {
    return withBase(leadingTemplate[1] ?? '')
  }
  if (normalized.startsWith('/')) {
    return withBase(normalized)
  }
  const hostLike = /^[^/?#]*(.*)$/.exec(normalized)
  return withBase(hostLike?.[1] ?? normalized)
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
   * @returns {Promise<void>}
   */
  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolute)
      } else if (entry.isFile()) {
        files.push(absolute)
      }
    }
  }
  await visit(root)
  files.sort()
  return files
}

/**
 * @param {string} text
 * @param {string} secret
 * @returns {string}
 */
function maskSecret(text, secret) {
  return text.split(secret).join('[FAKE_SECRET_MASKED]')
}

/**
 * @param {any} report
 * @returns {Array<{ name: string, value: string }>}
 */
function reportHeaders(report) {
  const headers = report?.response?.headers
  return Array.isArray(headers) ? headers : []
}

/**
 * @param {any} report
 * @returns {Map<string, string>}
 */
function headerMap(report) {
  const map = new Map()
  for (const header of reportHeaders(report)) {
    if (typeof header?.name === 'string' && typeof header?.value === 'string') {
      map.set(header.name.toLowerCase(), header.value)
    }
  }
  return map
}

/**
 * @param {any} report
 * @returns {any}
 */
function responseJson(report) {
  const preview = report?.response?.body?.preview
  if (typeof preview !== 'string') {
    return null
  }
  try {
    return JSON.parse(preview)
  } catch {
    return null
  }
}

/**
 * @param {any} report
 * @returns {string}
 */
function normalizedResultPath(report) {
  return typeof report?.path === 'string' ? normalizeRel(report.path) : ''
}

/**
 * @param {any} report
 * @param {string} serverUrl
 * @returns {boolean}
 */
function reportUsesLoopback(report, serverUrl) {
  if (report?.request?.url && !report.request.url.startsWith(serverUrl)) {
    return false
  }
  if (report?.response?.finalUrl && !report.response.finalUrl.startsWith(serverUrl)) {
    return false
  }
  return true
}

async function resolveFerroBinary() {
  const configured = process.env.FERRO_BIN
  if (configured) {
    if (!(await pathExists(configured))) {
      throw new Error(`FERRO_BIN does not exist: ${configured}`)
    }
    return path.resolve(configured)
  }
  const executable = process.platform === 'win32' ? 'ferro.exe' : 'ferro'
  const candidate = path.join(repoRoot, 'src-tauri', 'target', 'debug', executable)
  if (await pathExists(candidate)) {
    return candidate
  }
  const cargo = process.env.CARGO ?? 'cargo'
  const build = await runCommand(
    cargo,
    ['build', '--manifest-path', cargoManifest, '--bin', 'ferro'],
    { cwd: repoRoot, timeoutMs: 15 * 60 * 1000 },
  )
  if (build.code !== 0) {
    throw new Error(`Failed to build ferro binary: ${build.stderr.slice(-2000)}`)
  }
  if (!(await pathExists(candidate))) {
    throw new Error(`ferro binary was not produced at ${candidate}`)
  }
  return candidate
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return 0
  }

  const manifest = await loadManifest(repoRoot)
  const corpusRoot = resolveCorpusRoot(manifest, repoRoot, options.corpusRoot)
  const generatedRoot = resolveGeneratedRoot(repoRoot, manifest)
  const verification = await verifyCorpus({ manifest, repoRoot, corpusRoot })
  const runRoot = await createTempRunRoot('http')
  const logsDir = path.join(runRoot, 'logs')
  await mkdir(logsDir, { recursive: true })
  const fakeSecret = `ferro_fake_secret_${randomBytes(24).toString('hex')}`
  const expectedSecretDigest = sha256Text(fakeSecret)
  const server = await createLoopbackServer({ expectedSecretDigest })
  const serverUrl = server.url
  const graphqlUrl = `${server.url}/graphql`
  const ferroBin = await resolveFerroBinary()
  const cargo = process.env.CARGO ?? 'cargo'

  /** @type {Check[]} */
  const checks = []
  /**
   * @param {string} name
   * @param {boolean} pass
   * @param {any} [detail]
   */
  const check = (name, pass, detail) => {
    /** @type {Check} */
    const item = { name, pass: Boolean(pass) }
    if (!pass && detail !== undefined) {
      item.detail = detail
    }
    checks.push(item)
    return Boolean(pass)
  }

  /** @type {Array<{ label: string, stdoutLeak: boolean, stderrLeak: boolean }>} */
  const capturedOutputs = []
  /**
   * @param {string} label
   * @param {string} command
   * @param {string[]} args
   * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [extra]
   */
  const invoke = async (label, command, args, extra = {}) => {
    const result = await runCommand(command, args, {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: '1', ...(extra.env ?? {}) },
      timeoutMs: extra.timeoutMs ?? 5 * 60 * 1000,
    })
    const stdoutLeak = result.stdout.includes(fakeSecret)
    const stderrLeak = result.stderr.includes(fakeSecret)
    capturedOutputs.push({ label, stdoutLeak, stderrLeak })
    const logName = safeLogName(label)
    await writeFile(
      path.join(logsDir, `${logName}.stdout.log`),
      maskSecret(result.stdout, fakeSecret),
      'utf8',
    )
    await writeFile(
      path.join(logsDir, `${logName}.stderr.log`),
      maskSecret(result.stderr, fakeSecret),
      'utf8',
    )
    return { ...result, stdoutLeak, stderrLeak }
  }

  /**
   * @param {Awaited<ReturnType<typeof invoke>>} result
   * @param {string} label
   * @returns {any}
   */
  const parseCliReport = (result, label) => {
    const text = result.stdout.trim()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(
        `CLI output for ${label} was not a JSON report (exit ${result.code}): ${maskSecret(
          result.stderr,
          fakeSecret,
        ).slice(-600)}`,
      )
    }
  }

  // --- Generated workspace -------------------------------------------------
  const workspaceGenerated = path.join(runRoot, 'workspace-generated')
  await createWorkspace(workspaceGenerated, {
    name: 'FerroAPI realworld HTTP generated',
    defaultEnvironment: 'harness',
  })
  await writeEnvironment(workspaceGenerated, 'harness', {
    values: [
      { key: 'base_url', value: serverUrl },
      { key: 'graphql_url', value: graphqlUrl },
    ],
    secrets: [{ key: 'secret_token', value: fakeSecret }],
  })
  await writeEnvironment(workspaceGenerated, 'override-check', {
    values: [
      { key: 'base_url', value: 'http://127.0.0.1:9' },
      { key: 'graphql_url', value: 'http://127.0.0.1:9/graphql' },
    ],
    secrets: [{ key: 'secret_token', value: fakeSecret }],
  })
  await writeEnvironment(workspaceGenerated, 'empty-env', {
    values: [{ key: 'unrelated', value: 'value' }],
  })
  for (const entry of manifest.generated.graphqlRequests) {
    await copyIntoRoot(
      workspaceGenerated,
      `requests/generated/${entry.file}`,
      safeJoin(generatedRoot, entry.file),
    )
  }
  for (const entry of manifest.generated.httpRequests) {
    await copyIntoRoot(
      workspaceGenerated,
      `requests/generated/${entry.file}`,
      safeJoin(generatedRoot, entry.file),
    )
  }
  for (const entry of manifest.generated.fixtures) {
    await copyIntoRoot(workspaceGenerated, entry.file, safeJoin(generatedRoot, entry.file))
  }
  const generatedSentinels = await writeSentinelFiles(workspaceGenerated, [
    {
      path: 'sentinels/user-note.txt',
      content: 'Generated workspace sentinel must stay unchanged.\n',
    },
    {
      path: 'fixtures/sentinel.txt',
      content: 'Fixture folder sentinel must stay unchanged.\n',
    },
  ])
  const uploadFixturePath = safeJoin(workspaceGenerated, 'fixtures/upload.txt')
  const uploadFixtureInfo = await fileInfo(uploadFixturePath)

  /** @type {Map<string, { meta: any, fixture: any }>} */
  const expectedHttp = new Map()
  for (const meta of manifest.generated.httpRequests) {
    const relative = `requests/generated/${meta.file}`
    expectedHttp.set(relative, {
      meta,
      fixture: await readJsonFile(safeJoin(workspaceGenerated, relative)),
    })
  }
  /** @type {Map<string, { meta: any, fixture: any, query: string, variables: any, operationName: string }>} */
  const expectedGraphql = new Map()
  for (const meta of manifest.graphqlPayloads) {
    const relative = `requests/generated/${meta.file}`
    const fixture = await readJsonFile(safeJoin(workspaceGenerated, relative))
    const query = typeof fixture?.body?.query === 'string' ? fixture.body.query : ''
    const rawVariables =
      typeof fixture?.body?.variables === 'string' ? fixture.body.variables.trim() : ''
    const variables = rawVariables.length > 0 ? JSON.parse(rawVariables) : {}
    expectedGraphql.set(relative, {
      meta,
      fixture,
      query,
      variables,
      operationName:
        typeof fixture?.body?.operationName === 'string' ? fixture.body.operationName : '',
    })
  }
  const expectedGeneratedCount = expectedHttp.size + expectedGraphql.size

  // --- Full generated folder runs -----------------------------------------
  /** @type {any[]} */
  const generatedPasses = []
  /** @type {Map<string, { category: string, totalMs: number[], ttfbMs: number[] }>} */
  const timingSamples = new Map()
  /** @type {Map<string, number[]>} */
  const categoryTotalSamples = new Map([
    ['http', []],
    ['graphql', []],
  ])
  /** @type {Map<string, number[]>} */
  const categoryTtfbSamples = new Map([
    ['http', []],
    ['graphql', []],
  ])

  for (let runIndex = 1; runIndex <= options.runs; runIndex += 1) {
    const prefix = `generated-pass-${runIndex}`
    const logStart = server.log.length
    const gqlStart = server.graphqlCalls.length
    const multipartStart = server.multipartUploads.length
    const result = await invoke(prefix, ferroBin, [
      'run',
      'requests/generated',
      '--workspace',
      workspaceGenerated,
      '--env',
      'harness',
      '--json',
    ])
    const report = parseCliReport(result, prefix)
    const newLogs = server.log.slice(logStart)
    const newGraphqlCalls = server.graphqlCalls.slice(gqlStart)
    const newMultipartUploads = server.multipartUploads.slice(multipartStart)
    const results = /** @type {any[]} */ (Array.isArray(report?.results) ? report.results : [])
    /** @type {Map<string, any>} */
    const byPath = new Map()
    for (const item of results) {
      const key = normalizedResultPath(item)
      byPath.set(key, item)
    }

    check(`${prefix}/exit-code`, result.code === 1, { exitCode: result.code })
    check(`${prefix}/report-schema`, report?.schemaVersion === 1, {
      schemaVersion: report?.schemaVersion,
    })
    check(`${prefix}/report-not-ok`, report?.ok === false, { ok: report?.ok })
    check(`${prefix}/workspace-name`, report?.workspace === 'FerroAPI realworld HTTP generated', {
      workspace: report?.workspace,
    })
    check(`${prefix}/environment`, report?.environment === 'harness', {
      environment: report?.environment,
    })
    check(
      `${prefix}/summary-counts`,
      report?.summary?.total === expectedGeneratedCount &&
        report.summary.succeeded === expectedGeneratedCount - 3 &&
        report.summary.failed === 3,
      report?.summary,
    )
    check(`${prefix}/result-count`, results.length === expectedGeneratedCount, {
      total: results.length,
    })
    check(
      `${prefix}/expected-paths`,
      [...expectedHttp.keys(), ...expectedGraphql.keys()].every((relative) => byPath.has(relative)),
      {
        missing: [...expectedHttp.keys(), ...expectedGraphql.keys()].filter(
          (relative) => !byPath.has(relative),
        ),
      },
    )
    check(
      `${prefix}/all-loopback`,
      results.every((item) => reportUsesLoopback(item, serverUrl)),
      {
        offenders: results
          .filter((item) => !reportUsesLoopback(item, serverUrl))
          .map((item) => normalizedResultPath(item)),
      },
    )
    check(`${prefix}/server-log-count`, newLogs.length >= expectedGeneratedCount, {
      logEntries: newLogs.length,
    })

    // Collect timing samples for successful responses.
    for (const relative of [...expectedHttp.keys(), ...expectedGraphql.keys()]) {
      const item = byPath.get(relative)
      const timing = item?.response?.timing
      if (!timing || typeof timing.totalMs !== 'number') {
        continue
      }
      const category = relative.includes('/graphql/') ? 'graphql' : 'http'
      let sample = timingSamples.get(relative)
      if (!sample) {
        sample = { category, totalMs: [], ttfbMs: [] }
        timingSamples.set(relative, sample)
      }
      sample.totalMs.push(timing.totalMs)
      if (typeof timing.ttfbMs === 'number') {
        sample.ttfbMs.push(timing.ttfbMs)
      }
      categoryTotalSamples.get(category)?.push(timing.totalMs)
      if (typeof timing.ttfbMs === 'number') {
        categoryTtfbSamples.get(category)?.push(timing.ttfbMs)
      }
    }

    // GraphQL payload validation against server-side observed calls.
    const expectedGraphqlBySha = new Map()
    for (const [relative, expected] of expectedGraphql) {
      expectedGraphqlBySha.set(sha256Text(expected.query), { relative, ...expected })
    }
    const matchedGraphqlShas = new Set()
    check(`${prefix}/graphql-call-count`, newGraphqlCalls.length === expectedGraphql.size, {
      calls: newGraphqlCalls.length,
      expected: expectedGraphql.size,
    })
    for (const [index, call] of newGraphqlCalls.entries()) {
      const expected = expectedGraphqlBySha.get(call.querySha256)
      check(`${prefix}/graphql-call-${index + 1}/known-query`, Boolean(expected), {
        operationName: call.operationName,
        queryLength: call.queryLength,
      })
      if (!expected) {
        continue
      }
      matchedGraphqlShas.add(call.querySha256)
      check(
        `${prefix}/graphql/${expected.relative}/operation-name`,
        call.operationName === expected.operationName,
        {
          expected: expected.operationName,
          actual: call.operationName,
        },
      )
      check(
        `${prefix}/graphql/${expected.relative}/variables`,
        isDeepStrictEqual(call.variables, expected.variables),
        { expected: expected.variables, actual: call.variables },
      )
      const expectsAuth = expected.meta.auth === 'bearer'
      check(
        `${prefix}/graphql/${expected.relative}/auth`,
        call.authPresent === expectsAuth &&
          (expectsAuth ? call.authMatchesExpected === true : call.authMatchesExpected === false),
        {
          expectedBearer: expectsAuth,
          authPresent: call.authPresent,
          authMatchesExpected: call.authMatchesExpected,
        },
      )
      const item = byPath.get(expected.relative)
      check(
        `${prefix}/graphql/${expected.relative}/ok`,
        item?.ok === true && item?.response?.status === 200,
        {
          ok: item?.ok,
          status: item?.response?.status,
        },
      )
      check(
        `${prefix}/graphql/${expected.relative}/method-url`,
        item?.request?.method === 'POST' && item?.request?.url === graphqlUrl,
        { method: item?.request?.method, url: item?.request?.url },
      )
      const body = responseJson(item)
      check(
        `${prefix}/graphql/${expected.relative}/response`,
        body?.data?.__loopbackGraphql === true &&
          (body.data.operationName ?? '') === expected.operationName,
        { data: body?.data },
      )
    }
    check(`${prefix}/graphql-all-matched`, matchedGraphqlShas.size === expectedGraphql.size, {
      matched: matchedGraphqlShas.size,
      expected: expectedGraphql.size,
    })

    // HTTP fixture validation.
    for (const [relative, expected] of expectedHttp) {
      const name = path.basename(relative)
      const item = byPath.get(relative)
      const prefixPath = `${prefix}/http/${name}`
      check(`${prefixPath}/present`, Boolean(item))
      if (!item) {
        continue
      }
      const response = item.response
      const headers = headerMap(item)
      const body = responseJson(item)
      if (name === 'get-json.ferro.json') {
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            response?.body?.kind === 'text' &&
            response?.body?.encoding === 'utf8' &&
            isDeepStrictEqual(body, JSON_PAYLOAD) &&
            newLogs.some((entry) => entry.route === '/json' && entry.method === 'GET'),
          { ok: item.ok, status: response?.status, bodyKind: response?.body?.kind },
        )
      } else if (name === 'post-json.ferro.json') {
        const raw = expected.fixture?.body?.raw ?? ''
        const entry = newLogs.find(
          (candidate) => candidate.route === '/echo' && candidate.method === 'POST',
        )
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            entry?.bodySha256 === sha256Text(raw) &&
            body?.echo === true &&
            body?.method === 'POST' &&
            body?.bodySha256 === sha256Text(raw),
          {
            ok: item.ok,
            status: response?.status,
            serverSawDigest: entry?.bodySha256 === sha256Text(raw),
            echoDigest: body?.bodySha256 === sha256Text(raw),
          },
        )
      } else if (name === 'put-text.ferro.json') {
        const raw = expected.fixture?.body?.raw ?? ''
        const entry = newLogs.find(
          (candidate) => candidate.route === '/echo' && candidate.method === 'PUT',
        )
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            entry?.bodySha256 === sha256Text(raw) &&
            body?.method === 'PUT' &&
            body?.bodyBytes === Buffer.byteLength(raw, 'utf8'),
          {
            ok: item.ok,
            status: response?.status,
            serverDigestMatches: entry?.bodySha256 === sha256Text(raw),
          },
        )
      } else if (name === 'patch-form.ferro.json') {
        const entry = newLogs.find(
          (candidate) => candidate.route === '/echo' && candidate.method === 'PATCH',
        )
        const formFields = body?.formFields
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            entry?.contentType?.startsWith('application/x-www-form-urlencoded') === true &&
            formFields?.alpha === 'one' &&
            formFields?.beta === 'two',
          { ok: item.ok, status: response?.status, contentType: entry?.contentType, formFields },
        )
      } else if (name === 'delete-none.ferro.json') {
        const entry = newLogs.find(
          (candidate) => candidate.route === '/echo' && candidate.method === 'DELETE',
        )
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            entry?.bodyBytes === 0 &&
            body?.method === 'DELETE',
          { ok: item.ok, status: response?.status, bodyBytes: entry?.bodyBytes },
        )
      } else if (name === 'redirect-follow.ferro.json') {
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            response?.redirected === true &&
            response?.finalUrl === `${serverUrl}/json` &&
            isDeepStrictEqual(body, JSON_PAYLOAD) &&
            newLogs.some((entry) => entry.route === '/redirect' && entry.status === 302),
          {
            ok: item.ok,
            status: response?.status,
            redirected: response?.redirected,
            finalUrl: response?.finalUrl,
          },
        )
      } else if (name === 'redirect-no-follow.ferro.json') {
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 302 &&
            response?.redirected === false &&
            response?.finalUrl === `${serverUrl}/redirect`,
          {
            ok: item.ok,
            status: response?.status,
            redirected: response?.redirected,
            finalUrl: response?.finalUrl,
          },
        )
      } else if (name === 'status-404.ferro.json') {
        check(prefixPath, item.ok === false && response?.status === 404 && body?.status === 404, {
          ok: item.ok,
          status: response?.status,
        })
      } else if (name === 'status-500.ferro.json') {
        check(prefixPath, item.ok === false && response?.status === 500 && body?.status === 500, {
          ok: item.ok,
          status: response?.status,
        })
      } else if (name === 'gzip.ferro.json') {
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            isDeepStrictEqual(body, GZIP_PAYLOAD) &&
            newLogs.some((entry) => entry.route === '/gzip' && entry.status === 200),
          {
            ok: item.ok,
            status: response?.status,
            contentEncoding: headers.get('content-encoding') ?? null,
            decodedMatches: isDeepStrictEqual(body, GZIP_PAYLOAD),
          },
        )
      } else if (name === 'chunked.ferro.json') {
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            response?.body?.preview === CHUNKED_CHUNKS.join('') &&
            newLogs.some((entry) => entry.route === '/chunked' && entry.status === 200),
          {
            ok: item.ok,
            status: response?.status,
            previewLength: response?.body?.preview?.length,
          },
        )
      } else if (name === 'large.ferro.json') {
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            response?.body?.kind === 'text' &&
            response?.body?.previewTruncated === true &&
            response?.body?.totalBytes === LARGE_BODY_BYTES &&
            response?.body?.preview?.length === DEFAULT_PREVIEW_BYTES,
          {
            ok: item.ok,
            status: response?.status,
            kind: response?.body?.kind,
            previewTruncated: response?.body?.previewTruncated,
            totalBytes: response?.body?.totalBytes,
            previewLength: response?.body?.preview?.length,
          },
        )
      } else if (name === 'binary.ferro.json') {
        const decoded =
          typeof response?.body?.preview === 'string'
            ? Buffer.from(response.body.preview, 'base64')
            : Buffer.alloc(0)
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            response?.body?.kind === 'binary' &&
            response?.body?.encoding === 'base64' &&
            response?.body?.previewTruncated === false &&
            response?.body?.totalBytes === BINARY_BYTES.length &&
            decoded.equals(BINARY_BYTES),
          {
            ok: item.ok,
            status: response?.status,
            kind: response?.body?.kind,
            encoding: response?.body?.encoding,
            totalBytes: response?.body?.totalBytes,
            decodedLength: decoded.length,
          },
        )
      } else if (name === 'multipart.ferro.json') {
        const upload = newMultipartUploads[0]
        const uploadFields = /** @type {any[]} */ (
          Array.isArray(upload?.fields) ? upload.fields : []
        )
        const noteField = uploadFields.find((field) => field.name === 'note')
        const fileField = uploadFields.find((field) => field.name === 'upload')
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            body?.multipart === true &&
            body?.fieldCount === 2 &&
            newMultipartUploads.length === 1 &&
            noteField?.value === 'hello from multipart' &&
            fileField?.isFile === true &&
            typeof fileField?.filename === 'string' &&
            fileField.filename.endsWith('upload.txt') &&
            fileField?.size === uploadFixtureInfo.size &&
            fileField?.sha256 === uploadFixtureInfo.sha256,
          {
            ok: item.ok,
            status: response?.status,
            uploadCount: newMultipartUploads.length,
            noteMatches: noteField?.value === 'hello from multipart',
            fileIsFile: fileField?.isFile,
            fileSizeMatches: fileField?.size === uploadFixtureInfo.size,
            fileHashMatches: fileField?.sha256 === uploadFixtureInfo.sha256,
          },
        )
      } else if (name === 'timeout.ferro.json') {
        check(
          prefixPath,
          item.ok === false &&
            !item.response &&
            item.error?.code === 'TIMEOUT' &&
            item.error?.message === 'Request timed out' &&
            newLogs.some((entry) => entry.route === '/slow' && entry.method === 'GET'),
          {
            ok: item.ok,
            hasResponse: Boolean(item.response),
            errorCode: item.error?.code,
            errorMessage: item.error?.message,
            serverSawSlow: newLogs.some((entry) => entry.route === '/slow'),
          },
        )
      } else if (name === 'secret-redaction.ferro.json') {
        const serialized = JSON.stringify(item)
        const secretLog = newLogs.find((entry) => entry.route === '/echo/secret')
        const preview = response?.body?.preview
        const echoedSecretHeader = headers.get('x-echo-secret')
        const echoedAuthorizationHeader = headers.get('x-echo-authorization')
        check(
          prefixPath,
          item.ok === true &&
            response?.status === 200 &&
            response?.redacted === true &&
            !serialized.includes(fakeSecret) &&
            echoedSecretHeader === '[REDACTED]' &&
            typeof echoedAuthorizationHeader === 'string' &&
            echoedAuthorizationHeader.includes('[REDACTED]') &&
            !echoedAuthorizationHeader.includes(fakeSecret) &&
            typeof preview === 'string' &&
            preview.includes('[REDACTED]') &&
            !preview.includes(fakeSecret) &&
            secretLog?.authPresent === true &&
            secretLog?.authMatchesExpected === true,
          {
            ok: item.ok,
            status: response?.status,
            redactedFlag: response?.redacted,
            reportContainsSecret: serialized.includes(fakeSecret),
            secretHeaderRedacted: echoedSecretHeader === '[REDACTED]',
            authHeaderRedacted:
              typeof echoedAuthorizationHeader === 'string' &&
              echoedAuthorizationHeader.includes('[REDACTED]'),
            previewContainsRedactedMarker:
              typeof preview === 'string' && preview.includes('[REDACTED]'),
            previewContainsSecret: typeof preview === 'string' && preview.includes(fakeSecret),
            serverSawSecret: secretLog?.authMatchesExpected === true,
          },
        )
      } else {
        check(`${prefixPath}/known-fixture`, false, { name })
      }
    }

    generatedPasses.push({
      run: runIndex,
      exitCode: result.code,
      durationMs: result.durationMs,
      summary: report?.summary ?? null,
      stdoutLog: path.join(logsDir, `${safeLogName(prefix)}.stdout.log`),
      stderrLog: path.join(logsDir, `${safeLogName(prefix)}.stderr.log`),
    })
  }

  const generatedSentinelsAfter = await verifySentinelFiles(workspaceGenerated, generatedSentinels)
  check('generated/sentinels-unchanged', generatedSentinelsAfter.ok, generatedSentinelsAfter.files)

  // --- Targeted workspace and environment resolution checks ----------------
  const targetedRuns = []

  {
    const label = 'target-default-env'
    const result = await invoke(label, ferroBin, [
      'run',
      'requests/generated/http/get-json.ferro.json',
      '--workspace',
      workspaceGenerated,
      '--json',
    ])
    const report = parseCliReport(result, label)
    const item = report?.results?.[0]
    const body = responseJson(item)
    check(
      `${label}/result`,
      result.code === 0 &&
        report?.ok === true &&
        report?.environment === 'harness' &&
        item?.ok === true &&
        item?.response?.status === 200 &&
        isDeepStrictEqual(body, JSON_PAYLOAD),
      {
        exitCode: result.code,
        ok: report?.ok,
        environment: report?.environment,
        status: item?.response?.status,
      },
    )
    targetedRuns.push({ name: label, exitCode: result.code, durationMs: result.durationMs })
  }

  {
    const label = 'target-var-override'
    const result = await invoke(label, ferroBin, [
      'run',
      'requests/generated/http/get-json.ferro.json',
      '--workspace',
      workspaceGenerated,
      '--env',
      'override-check',
      '--var',
      `base_url=${serverUrl}`,
      '--json',
    ])
    const report = parseCliReport(result, label)
    const item = report?.results?.[0]
    check(
      `${label}/result`,
      result.code === 0 &&
        report?.ok === true &&
        report?.environment === 'override-check' &&
        item?.ok === true &&
        item?.response?.status === 200 &&
        item?.request?.url === `${serverUrl}/json`,
      {
        exitCode: result.code,
        ok: report?.ok,
        environment: report?.environment,
        status: item?.response?.status,
        requestUrlIsLoopback: item?.request?.url === `${serverUrl}/json`,
      },
    )
    targetedRuns.push({ name: label, exitCode: result.code, durationMs: result.durationMs })
  }

  {
    const label = 'target-missing-variables'
    const result = await invoke(label, ferroBin, [
      'run',
      'requests/generated/http/get-json.ferro.json',
      '--workspace',
      workspaceGenerated,
      '--env',
      'empty-env',
      '--json',
    ])
    const report = parseCliReport(result, label)
    const item = report?.results?.[0]
    check(
      `${label}/result`,
      result.code === 1 &&
        report?.ok === false &&
        report?.summary?.failed === 1 &&
        !item?.response &&
        item?.error?.code === 'INVALID_INPUT' &&
        item?.error?.message === 'Missing environment variables' &&
        item?.error?.detail === 'base_url',
      {
        exitCode: result.code,
        ok: report?.ok,
        summary: report?.summary,
        errorCode: item?.error?.code,
        errorMessage: item?.error?.message,
        errorDetail: item?.error?.detail,
      },
    )
    targetedRuns.push({ name: label, exitCode: result.code, durationMs: result.durationMs })
  }

  // --- Imported workspace derived from the corpus --------------------------
  const runtimeManifestPath = path.join(runRoot, 'runtime-manifest.json')
  await writeJsonFile(
    runtimeManifestPath,
    buildRuntimeManifest({ manifest, repoRoot, corpusRoot, runs: 1 }),
  )
  const workspaceImported = path.join(runRoot, 'workspace-imported')
  await createWorkspace(workspaceImported, {
    name: 'FerroAPI realworld HTTP imported',
    defaultEnvironment: 'harness',
  })
  const importedSentinels = await writeSentinelFiles(workspaceImported, [
    {
      path: 'sentinels/imported-note.txt',
      content: 'Imported workspace sentinel must stay unchanged.\n',
    },
    {
      path: 'notes/keep-me.txt',
      content: 'User note file must stay unchanged after import and run.\n',
    },
  ])
  const exportResultsPath = path.join(runRoot, 'export-results.json')
  const exportCommand = await invoke(
    'cargo-export-imported',
    cargo,
    [
      'test',
      '--manifest-path',
      cargoManifest,
      '--test',
      testTarget,
      '--',
      '--ignored',
      '--nocapture',
    ],
    {
      env: {
        FERRO_REALWORLD_RUNTIME_MANIFEST: runtimeManifestPath,
        FERRO_REALWORLD_RESULTS: exportResultsPath,
        FERRO_REALWORLD_RUN_ROOT: runRoot,
        FERRO_REALWORLD_APPLY: '0',
        FERRO_REALWORLD_EXPORT_DIR: workspaceImported,
        FERRO_REALWORLD_EXPORT_IDS: IMPORTED_ARTIFACT_IDS.join(','),
      },
      timeoutMs: 15 * 60 * 1000,
    },
  )
  check('imported/export-command', exportCommand.code === 0, {
    exitCode: exportCommand.code,
    stderrTail: exportCommand.stderr.slice(-1000),
  })
  let exportReport = null
  try {
    exportReport = await readJsonFile(exportResultsPath)
  } catch (error) {
    check('imported/export-results-readable', false, {
      message: error instanceof Error ? error.message : String(error),
    })
  }
  const exportApplied = /** @type {any[]} */ (
    Array.isArray(exportReport?.export?.applied) ? exportReport.export.applied : []
  )
  check(
    'imported/export-report',
    exportReport?.ok === true &&
      Array.isArray(exportReport?.export?.ids) &&
      exportReport.export.ids.length === IMPORTED_ARTIFACT_IDS.length &&
      exportApplied.every((entry) => entry.ok === true),
    {
      ok: exportReport?.ok,
      applied: exportApplied.map((entry) => ({ id: entry.id, ok: entry.ok })),
    },
  )

  const importedRoot = path.join(workspaceImported, 'imported')
  const importedFiles = (await pathExists(importedRoot))
    ? (await listFilesRecursive(importedRoot)).filter((file) => file.endsWith('.ferro.json'))
    : []
  check('imported/request-files', importedFiles.length > 0, { count: importedFiles.length })

  /** @type {Set<string>} */
  const placeholderKeys = new Set()
  /** @type {string[]} */
  const emptyUrlFiles = []
  /** @type {string[]} */
  const invalidUrlFiles = []
  let rewrittenUrls = 0
  const placeholderPattern = /\{\{\s*([^{}]+?)\s*\}\}/g
  for (const file of importedFiles) {
    const request = await readJsonFile(file)
    const rawUrl = typeof request?.url === 'string' ? request.url : ''
    const rewrittenUrl = rewriteImportedUrl(rawUrl)
    request.url = rewrittenUrl
    if (typeof rewrittenUrl === 'string' && rewrittenUrl.length > 0) {
      rewrittenUrls += 1
      if (!rewrittenUrl.startsWith('{{base_url}}')) {
        invalidUrlFiles.push(normalizeRel(path.relative(importedRoot, file)))
      }
    } else {
      emptyUrlFiles.push(normalizeRel(path.relative(importedRoot, file)))
    }
    const serialized = `${JSON.stringify(request, null, 2)}\n`
    for (const match of serialized.matchAll(placeholderPattern)) {
      const key = (match[1] ?? '').trim()
      if (key.length > 0) {
        placeholderKeys.add(key)
      }
    }
    await writeFile(file, serialized, 'utf8')
  }
  check('imported/all-urls-rewritten-to-loopback', invalidUrlFiles.length === 0, {
    invalid: invalidUrlFiles,
    rewrittenUrls,
    emptyUrls: emptyUrlFiles,
  })

  const placeholderValues = new Map()
  for (const key of [...placeholderKeys].sort()) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      continue
    }
    if (key === 'base_url' || key === 'graphql_url' || key === 'secret_token') {
      continue
    }
    const configured = IMPORTED_BASE_VALUES.get(key)
    placeholderValues.set(
      key,
      configured === 'BASE_URL' ? serverUrl : (configured ?? `fixture-${key}`),
    )
  }
  await writeEnvironment(workspaceImported, 'harness', {
    values: [
      { key: 'base_url', value: serverUrl },
      { key: 'graphql_url', value: graphqlUrl },
      ...[...placeholderValues.entries()].map(([key, value]) => ({ key, value })),
    ],
    secrets: [{ key: 'secret_token', value: fakeSecret }],
  })

  const importedRunStart = server.log.length
  const importedResult = await invoke('imported-run', ferroBin, [
    'run',
    'imported',
    '--workspace',
    workspaceImported,
    '--env',
    'harness',
    '--json',
  ])
  const importedReport = parseCliReport(importedResult, 'imported-run')
  const importedLogs = server.log.slice(importedRunStart)
  const importedResults = /** @type {any[]} */ (
    Array.isArray(importedReport?.results) ? importedReport.results : []
  )
  const importedResponses = importedResults.filter((item) => item?.response)
  const importedErrors = importedResults.filter((item) => !item?.response)
  const importedFailures = importedResults.filter((item) => item?.ok !== true)
  const importedNonLoopback = importedResults.filter((item) => !reportUsesLoopback(item, serverUrl))
  const importedSerialized = JSON.stringify(importedReport)
  const externalUrlPattern = new RegExp(
    `https?:\\/\\/(?!127\\.0\\.0\\.1:${server.port}(?![0-9]))`,
    'g',
  )
  const externalUrlMatches = importedSerialized.match(externalUrlPattern) ?? []
  check('imported/run-report-schema', importedReport?.schemaVersion === 1, {
    schemaVersion: importedReport?.schemaVersion,
  })
  check('imported/run-environment', importedReport?.environment === 'harness', {
    environment: importedReport?.environment,
  })
  check('imported/run-total', importedReport?.summary?.total === importedFiles.length, {
    summary: importedReport?.summary,
    expected: importedFiles.length,
  })
  check('imported/run-all-loopback', importedNonLoopback.length === 0, {
    offenders: importedNonLoopback.map(normalizedResultPath),
  })
  check('imported/run-no-external-hosts', externalUrlMatches.length === 0, {
    externalUrlCount: externalUrlMatches.length,
  })
  check(
    'imported/server-requests',
    importedLogs.length >= importedResponses.length && importedResponses.length > 0,
    {
      fcServerEntries: importedLogs.length,
      responseCount: importedResponses.length,
      errorCount: importedErrors.length,
    },
  )
  check(
    'imported/http-executed',
    importedResponses.length >= Math.max(1, importedFiles.length - 5),
    {
      responseCount: importedResponses.length,
      total: importedFiles.length,
      errors: importedErrors.slice(0, 5).map((item) => ({
        path: normalizedResultPath(item),
        code: item?.error?.code,
        message: item?.error?.message,
      })),
    },
  )
  check(
    'imported/responses-succeeded-locally',
    importedResponses.every(
      (item) =>
        item?.ok === true &&
        typeof item?.response?.status === 'number' &&
        item.response.status >= 200 &&
        item.response.status < 400,
    ),
    {
      failingResponses: importedResponses
        .filter(
          (item) =>
            item?.ok !== true ||
            typeof item?.response?.status !== 'number' ||
            item.response.status < 200 ||
            item.response.status >= 400,
        )
        .map((item) => ({
          path: normalizedResultPath(item),
          status: item?.response?.status,
        })),
    },
  )
  const importedSentinelsAfter = await verifySentinelFiles(workspaceImported, importedSentinels)
  check('imported/sentinels-unchanged', importedSentinelsAfter.ok, importedSentinelsAfter.files)

  // --- Secret audit --------------------------------------------------------
  const logFiles = await listFilesRecursive(logsDir)
  const leakedLogFiles = []
  for (const file of logFiles) {
    const text = await readFile(file, 'utf8')
    if (text.includes(fakeSecret)) {
      leakedLogFiles.push(normalizeRel(path.relative(runRoot, file)))
    }
  }
  const leakedOutputLabels = capturedOutputs
    .filter((entry) => entry.stdoutLeak || entry.stderrLeak)
    .map((entry) => entry.label)
  const serverMemoryText = JSON.stringify({
    log: server.log,
    graphqlCalls: server.graphqlCalls,
    multipartUploads: server.multipartUploads,
  })
  const serverMemoryLeak = serverMemoryText.includes(fakeSecret)
  const secretAudit = {
    fakeSecretGenerated: true,
    fakeSecretLength: fakeSecret.length,
    fakeSecretPrinted: false,
    scannedOutputCount: capturedOutputs.length,
    scannedOutputLabels: capturedOutputs.map((entry) => entry.label),
    leakedOutputLabels,
    scannedLogFileCount: logFiles.length,
    scannedLogFiles: logFiles.map((file) => normalizeRel(path.relative(runRoot, file))),
    leakedLogFiles,
    serverMemoryContainsSecret: serverMemoryLeak,
    serverSawSecret: checks.some(
      (item) => item.name.endsWith('/http/secret-redaction.ferro.json') && item.pass === true,
    ),
  }
  check('secret/redaction-outputs', leakedOutputLabels.length === 0, {
    leakedOutputLabels,
  })
  check('secret/redaction-logs', leakedLogFiles.length === 0, { leakedLogFiles })
  check('secret/server-memory', !serverMemoryLeak, { serverMemoryLeak })

  await server.close()

  // --- Timing aggregation --------------------------------------------------
  const perRequestTimings = [...timingSamples.entries()]
    .map(([relative, sample]) => ({
      path: relative,
      category: sample.category,
      samples: sample.totalMs.length,
      totalMsMedian: median(sample.totalMs),
      ttfbMsMedian: median(sample.ttfbMs),
    }))
    .sort((left, right) => left.path.localeCompare(right.path))

  const timings = {
    generated: {
      runs: generatedPasses.map((pass) => ({
        run: pass.run,
        wallMs: pass.durationMs,
        summary: pass.summary,
      })),
      wallMsMedian: median(generatedPasses.map((pass) => pass.durationMs)),
      httpResponseTotalMsMedian: median(categoryTotalSamples.get('http') ?? []),
      graphqlResponseTotalMsMedian: median(categoryTotalSamples.get('graphql') ?? []),
      httpTtfbMsMedian: median(categoryTtfbSamples.get('http') ?? []),
      graphqlTtfbMsMedian: median(categoryTtfbSamples.get('graphql') ?? []),
      perRequest: perRequestTimings,
    },
    imported: {
      wallMs: importedResult.durationMs,
      requestCount: importedFiles.length,
      responseCount: importedResponses.length,
    },
    export: {
      wallMs: exportCommand.durationMs,
    },
    targeted: targetedRuns,
  }

  const failedChecks = checks.filter((item) => !item.pass)
  const ok =
    failedChecks.length === 0 &&
    leakedOutputLabels.length === 0 &&
    leakedLogFiles.length === 0 &&
    !serverMemoryLeak
  const summaryPath = path.join(runRoot, 'summary.json')
  const summary = {
    schemaVersion: 1,
    kind: 'ferroapi-realworld-http',
    ok,
    generatedAt: new Date().toISOString(),
    repoRoot,
    manifestPath: manifestPath(repoRoot),
    corpusRoot,
    generatedRoot,
    verification,
    runRoot,
    runtimeManifestPath,
    summaryPath,
    logsDir,
    resultFiles: {
      summary: summaryPath,
      generatedPassLogs: generatedPasses.flatMap((pass) => [pass.stdoutLog, pass.stderrLog]),
      exportResults: exportResultsPath,
      logs: logFiles,
    },
    server: {
      url: serverUrl,
      host: server.host,
      port: server.port,
      loopbackOnly: true,
      requestLogEntries: server.log.length,
      graphqlCalls: server.graphqlCalls.length,
      multipartUploads: server.multipartUploads.length,
    },
    ferroBinary: ferroBin,
    runs: options.runs,
    counts: {
      generatedRequests: expectedGeneratedCount,
      generatedGraphqlRequests: expectedGraphql.size,
      generatedHttpRequests: expectedHttp.size,
      generatedPasses: generatedPasses.length,
      importedSelectedArtifacts: IMPORTED_ARTIFACT_IDS.length,
      importedRequestFiles: importedFiles.length,
      importedResponses: importedResponses.length,
      importedErrors: importedErrors.length,
      importedFailures: importedFailures.length,
      importedEmptyUrlFiles: emptyUrlFiles.length,
      importedRewrittenUrls: rewrittenUrls,
      importedPlaceholderKeys: [...placeholderKeys].sort(),
      checks: checks.length,
      failedChecks: failedChecks.length,
    },
    workspaces: {
      generated: workspaceGenerated,
      imported: workspaceImported,
    },
    generatedPasses,
    targetedRuns,
    imported: {
      artifactIds: IMPORTED_ARTIFACT_IDS,
      exportReport: exportReport?.export ?? null,
      exportExitCode: exportCommand.code,
      runExitCode: importedResult.code,
      durationMs: importedResult.durationMs,
      reportSummary: importedReport?.summary ?? null,
      reportEnvironment: importedReport?.environment ?? null,
      responseCount: importedResponses.length,
      errorCount: importedErrors.length,
      failureCount: importedFailures.length,
      emptyUrlFiles,
      placeholderValues: [...placeholderValues.entries()].map(([key, value]) => ({
        key,
        value,
      })),
      sentinels: importedSentinelsAfter,
    },
    generatedSentinels: generatedSentinelsAfter,
    secretAudit,
    timings,
    checks,
    cleanup: {
      requested: options.cleanup,
      removed: false,
      runRoot,
    },
  }

  if (options.cleanup) {
    summary.cleanup.removed = true
    await removeOwnedRunRoot(runRoot)
  } else {
    await writeFile(
      summaryPath,
      `${maskSecret(JSON.stringify(summary, null, 2), fakeSecret)}\n`,
      'utf8',
    )
  }
  process.stdout.write(`${maskSecret(JSON.stringify(summary, null, 2), fakeSecret)}\n`)
  if (options.cleanup) {
    process.stderr.write(`Removed harness-owned temp run root: ${runRoot}\n`)
  }
  return ok ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stdout.write(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'ferroapi-realworld-http',
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          },
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = 1
  })
