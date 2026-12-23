// @ts-check
// P1-P4 collection: generated HTTP and GraphQL fixtures against loopback.

import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import {
  copyIntoRoot,
  readJsonFile,
  safeJoin,
  sha256Text,
  writeJsonFile,
} from '../../realworld/lib/fs-util.mjs'
import {
  BINARY_BYTES,
  CHUNKED_CHUNKS,
  DEFAULT_PREVIEW_BYTES,
  GZIP_PAYLOAD,
  JSON_PAYLOAD,
  LARGE_BODY_BYTES,
  createLoopbackServer,
} from '../../realworld/lib/http-server.mjs'
import {
  createWorkspace,
  verifySentinelFiles,
  writeEnvironment,
  writeSentinelFiles,
} from '../../realworld/lib/workspace.mjs'
import {
  auditText,
  parseJsonText,
  recordBinary,
  recordUnverified,
  runFerro,
} from './ferro-shared.mjs'

/** @type {Record<string, string>} */
const HTTP_CHECK_BY_FILE = {
  'get-json.ferro.json': 'P1.http-get-json',
  'post-json.ferro.json': 'P1.http-post-json',
  'put-text.ferro.json': 'P1.http-put-text',
  'patch-form.ferro.json': 'P1.http-patch-form',
  'delete-none.ferro.json': 'P1.http-delete-none',
  'redirect-follow.ferro.json': 'P1.http-redirect-follow',
  'redirect-no-follow.ferro.json': 'P1.http-redirect-no-follow',
  'status-404.ferro.json': 'P1.http-status-404',
  'status-500.ferro.json': 'P1.http-status-500',
  'gzip.ferro.json': 'P1.http-gzip',
  'chunked.ferro.json': 'P1.http-chunked',
  'large.ferro.json': 'P1.http-large',
  'binary.ferro.json': 'P1.http-binary',
  'multipart.ferro.json': 'P1.http-multipart',
  'timeout.ferro.json': 'P1.http-timeout',
  'secret-redaction.ferro.json': 'P1.http-secret-redaction',
}

/**
 * @param {any} report
 * @returns {Map<string, string>}
 */
function headersMap(report) {
  const map = new Map()
  for (const header of report?.response?.headers ?? []) {
    if (header && typeof header.name === 'string' && typeof header.value === 'string') {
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
  if (typeof preview !== 'string') return null
  try {
    return JSON.parse(preview)
  } catch {
    return null
  }
}

/**
 * @param {string} relative
 * @returns {string}
 */
function resultPath(relative) {
  return `requests/generated/${relative}`
}

/**
 * @param {Map<string, any>} reportMap
 * @param {string} key
 * @param {boolean} pass
 * @param {any} detail
 */
function put(reportMap, key, pass, detail) {
  reportMap.set(key, { pass, detail })
}

/**
 * @param {any} item
 * @param {string} serverUrl
 * @returns {boolean}
 */
function usesLoopback(item, serverUrl) {
  const url = String(item?.request?.url ?? '')
  return url.startsWith(serverUrl)
}

/**
 * Evaluate one generated folder run.
 * @param {any} report
 * @param {any[]} logs
 * @param {any[]} gqlCalls
 * @param {any[]} uploads
 * @param {Map<string, any>} expectedHttp
 * @param {Map<string, any>} expectedGql
 * @param {number} uploadSize
 * @param {string} uploadSha
 * @param {string} serverUrl
 * @param {string} secretValue
 * @returns {Map<string, { pass: boolean, detail: any }>}
 */
function evaluatePass(
  report,
  logs,
  gqlCalls,
  uploads,
  expectedHttp,
  expectedGql,
  uploadSize,
  uploadSha,
  serverUrl,
  secretValue,
) {
  const results = Array.isArray(report?.results) ? report.results : []
  const byPath = new Map(
    results.map((/** @type {any} */ item) => [String(item?.path ?? '').replace(/\\/g, '/'), item]),
  )
  const out = new Map()
  const expectedGqlBySha = new Map()
  for (const [relative, expected] of expectedGql) {
    expectedGqlBySha.set(sha256Text(expected.query), { relative, ...expected })
  }
  const gqlOk = new Map()
  for (const call of gqlCalls) {
    const expected = expectedGqlBySha.get(call.querySha256)
    if (!expected) continue
    const item = byPath.get(resultPath(expected.relative))
    const body = responseJson(item)
    const expectsAuth = expected.meta.auth === 'bearer'
    const pass =
      call.operationName === expected.operationName &&
      isDeepStrictEqual(call.variables, expected.variables) &&
      call.authPresent === expectsAuth &&
      (expectsAuth ? call.authMatchesExpected === true : call.authMatchesExpected === false) &&
      item?.ok === true &&
      item?.response?.status === 200 &&
      body?.data?.__loopbackGraphql === true &&
      (body.data.operationName ?? '') === expected.operationName
    gqlOk.set(expected.relative, {
      pass,
      detail: { operationName: call.operationName, status: item?.response?.status },
    })
  }
  for (const [relative] of expectedGql) {
    const file = path.basename(relative)
    const slug = file.replace(/\.ferro\.json$/, '')
    const entry = gqlOk.get(relative) ?? { pass: false, detail: 'no GraphQL call observed' }
    put(out, `P2.${slug}`, entry.pass, entry.detail)
  }
  for (const [relative, expected] of expectedHttp) {
    const file = path.basename(relative)
    const checkId = HTTP_CHECK_BY_FILE[file]
    if (!checkId) continue
    const item = byPath.get(resultPath(relative))
    if (!item) {
      put(out, checkId, false, { missing: relative })
      continue
    }
    const response = item.response
    const headers = headersMap(item)
    const body = responseJson(item)
    const loopback = usesLoopback(item, serverUrl)
    if (file === 'get-json.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          isDeepStrictEqual(body, JSON_PAYLOAD),
        { ok: item.ok, status: response?.status },
      )
    } else if (file === 'post-json.ferro.json') {
      const raw = expected.fixture?.body?.raw ?? ''
      const entry = logs.find((c) => c.route === '/echo' && c.method === 'POST')
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          entry?.bodySha256 === sha256Text(raw) &&
          body?.bodySha256 === sha256Text(raw),
        { status: response?.status },
      )
    } else if (file === 'put-text.ferro.json') {
      const raw = expected.fixture?.body?.raw ?? ''
      const entry = logs.find((c) => c.route === '/echo' && c.method === 'PUT')
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          entry?.bodySha256 === sha256Text(raw) &&
          body?.method === 'PUT',
        { status: response?.status },
      )
    } else if (file === 'patch-form.ferro.json') {
      const entry = logs.find((c) => c.route === '/echo' && c.method === 'PATCH')
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          entry?.contentType?.startsWith('application/x-www-form-urlencoded') === true &&
          body?.formFields?.alpha === 'one' &&
          body?.formFields?.beta === 'two',
        { formFields: body?.formFields },
      )
    } else if (file === 'delete-none.ferro.json') {
      const entry = logs.find((c) => c.route === '/echo' && c.method === 'DELETE')
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          entry?.bodyBytes === 0 &&
          body?.method === 'DELETE',
        { status: response?.status },
      )
    } else if (file === 'redirect-follow.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          response?.redirected === true &&
          response?.finalUrl === `${serverUrl}/json` &&
          isDeepStrictEqual(body, JSON_PAYLOAD),
        { status: response?.status, redirected: response?.redirected },
      )
    } else if (file === 'redirect-no-follow.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 302 &&
          response?.redirected === false &&
          response?.finalUrl === `${serverUrl}/redirect`,
        { status: response?.status },
      )
    } else if (file === 'status-404.ferro.json') {
      put(
        out,
        checkId,
        loopback && item.ok === false && response?.status === 404 && body?.status === 404,
        { status: response?.status },
      )
    } else if (file === 'status-500.ferro.json') {
      put(
        out,
        checkId,
        loopback && item.ok === false && response?.status === 500 && body?.status === 500,
        { status: response?.status },
      )
    } else if (file === 'gzip.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          isDeepStrictEqual(body, GZIP_PAYLOAD),
        { status: response?.status },
      )
    } else if (file === 'chunked.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          response?.body?.preview === CHUNKED_CHUNKS.join(''),
        { status: response?.status },
      )
    } else if (file === 'large.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          response?.body?.previewTruncated === true &&
          response?.body?.totalBytes === LARGE_BODY_BYTES &&
          response?.body?.preview?.length === DEFAULT_PREVIEW_BYTES,
        { totalBytes: response?.body?.totalBytes },
      )
    } else if (file === 'binary.ferro.json') {
      const decoded =
        typeof response?.body?.preview === 'string'
          ? Buffer.from(response.body.preview, 'base64')
          : Buffer.alloc(0)
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          response?.body?.kind === 'binary' &&
          response?.body?.encoding === 'base64' &&
          response?.body?.previewTruncated === false &&
          decoded.equals(BINARY_BYTES),
        { totalBytes: response?.body?.totalBytes },
      )
    } else if (file === 'multipart.ferro.json') {
      const upload = uploads[0]
      const fields = Array.isArray(upload?.fields) ? upload.fields : []
      const note = fields.find((/** @type {any} */ f) => f.name === 'note')
      const fileField = fields.find((/** @type {any} */ f) => f.name === 'upload')
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          body?.multipart === true &&
          body?.fieldCount === 2 &&
          uploads.length === 1 &&
          note?.value === 'hello from multipart' &&
          fileField?.isFile === true &&
          fileField?.filename?.endsWith('upload.txt') === true &&
          fileField?.size === uploadSize &&
          fileField?.sha256 === uploadSha,
        { uploadCount: uploads.length },
      )
    } else if (file === 'timeout.ferro.json') {
      put(
        out,
        checkId,
        loopback &&
          item.ok === false &&
          !item.response &&
          item.error?.code === 'TIMEOUT' &&
          item.error?.message === 'Request timed out' &&
          logs.some((c) => c.route === '/slow'),
        { errorCode: item.error?.code },
      )
    } else if (file === 'secret-redaction.ferro.json') {
      const serialized = JSON.stringify(item)
      const preview = response?.body?.preview
      const secretLog = logs.find((c) => c.route === '/echo/secret')
      put(
        out,
        checkId,
        loopback &&
          item.ok === true &&
          response?.status === 200 &&
          response?.redacted === true &&
          !serialized.includes(secretValue) &&
          headers.get('x-echo-secret') === '[REDACTED]' &&
          String(headers.get('x-echo-authorization') ?? '').includes('[REDACTED]') &&
          typeof preview === 'string' &&
          preview.includes('[REDACTED]') &&
          !preview.includes(secretValue) &&
          secretLog?.authMatchesExpected === true,
        { redacted: response?.redacted, serverSawSecret: secretLog?.authMatchesExpected === true },
      )
    }
  }
  return out
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
export async function collectHttpGroup(ctx) {
  const server = await createLoopbackServer({ expectedSecretDigest: ctx.expectedSecretDigest })
  const secretValue = ctx.secrets[ctx.secrets.length - 1]?.value ?? ''
  try {
    const ws = path.join(ctx.runRoot, 'http-workspace')
    await createWorkspace(ws, {
      name: 'FerroAPI benchmark HTTP generated',
      defaultEnvironment: 'harness',
    })
    const graphqlUrl = `${server.url}/graphql`
    await writeEnvironment(ws, 'harness', {
      values: [
        { key: 'base_url', value: server.url },
        { key: 'graphql_url', value: graphqlUrl },
        { key: 'public_value', value: 'env-label' },
      ],
      secrets: [{ key: 'secret_token', value: secretValue }],
    })
    const expectedHttp = new Map()
    for (const entry of ctx.manifest.generated.httpRequests) {
      const target = `requests/generated/${entry.file}`
      await copyIntoRoot(ws, target, safeJoin(ctx.generatedRoot, entry.file))
      expectedHttp.set(entry.file, {
        meta: entry,
        fixture: await readJsonFile(safeJoin(ws, target)),
      })
    }
    const expectedGql = new Map()
    const payloadByFile = new Map(
      ctx.manifest.graphqlPayloads.map((/** @type {any} */ p) => [p.file, p]),
    )
    for (const entry of ctx.manifest.generated.graphqlRequests) {
      const target = `requests/generated/${entry.file}`
      await copyIntoRoot(ws, target, safeJoin(ctx.generatedRoot, entry.file))
      const fixture = await readJsonFile(safeJoin(ws, target))
      const rawVars =
        typeof fixture?.body?.variables === 'string' ? fixture.body.variables.trim() : ''
      const meta = payloadByFile.get(entry.file) ?? { auth: undefined }
      expectedGql.set(entry.file, {
        meta,
        fixture,
        query: typeof fixture?.body?.query === 'string' ? fixture.body.query : '',
        variables: rawVars.length > 0 ? JSON.parse(rawVars) : {},
        operationName:
          typeof fixture?.body?.operationName === 'string' ? fixture.body.operationName : '',
      })
    }
    for (const entry of ctx.manifest.generated.fixtures) {
      await copyIntoRoot(ws, entry.file, safeJoin(ctx.generatedRoot, entry.file))
    }
    const uploadFixture = safeJoin(ws, 'fixtures/upload.txt')
    const uploadBytes = await readFile(uploadFixture)
    const uploadSha = sha256Text(uploadBytes.toString('utf8'))
    const sentinels = await writeSentinelFiles(ws, [
      {
        path: 'sentinels/user-note.txt',
        content: 'Generated workspace sentinel must stay unchanged.\n',
      },
      { path: 'fixtures/sentinel.txt', content: 'Fixture folder sentinel must stay unchanged.\n' },
    ])
    const perCheck = new Map()
    for (let runIndex = 1; runIndex <= ctx.runs; runIndex += 1) {
      const logStart = server.log.length
      const gqlStart = server.graphqlCalls.length
      const uploadStart = server.multipartUploads.length
      const result = await runFerro(
        ctx,
        ['run', 'requests/generated', '--workspace', ws, '--env', 'harness', '--json'],
        { timeoutMs: 180_000 },
      )
      auditText(ctx, result.stdout, `generated pass ${runIndex} stdout`)
      auditText(ctx, result.stderr, `generated pass ${runIndex} stderr`)
      const parsed = parseJsonText(result.stdout)
      const report = parsed.ok ? parsed.value : null
      const evaluated = evaluatePass(
        report,
        server.log.slice(logStart),
        server.graphqlCalls.slice(gqlStart),
        server.multipartUploads.slice(uploadStart),
        expectedHttp,
        expectedGql,
        uploadBytes.length,
        uploadSha,
        server.url,
        secretValue,
      )
      for (const [id, value] of evaluated) {
        const previous = perCheck.get(id)
        perCheck.set(
          id,
          previous
            ? { pass: previous.pass && value.pass, detail: value.detail }
            : { pass: value.pass, detail: value.detail },
        )
      }
      auditText(ctx, JSON.stringify(report ?? {}), `generated report ${runIndex}`)
    }
    const sentinelAfter = await verifySentinelFiles(ws, sentinels)
    for (const [id, value] of perCheck) {
      recordBinary(ctx, id, value.pass, {
        checkId: id,
        pass: value.pass,
        runs: ctx.runs,
        detail: value.detail,
        sentinelsUnchanged: sentinelAfter.ok,
      })
    }

    await collectP3(ctx, ws, server, secretValue, uploadFixture)
    recordUnverified(
      ctx,
      'P4.websocket-connect-send-receive',
      'FerroAPI CLI/MCP expose HTTP and GraphQL execution only; WebSocket streaming is GUI-only and was not runtime-verified.',
    )
    recordUnverified(
      ctx,
      'P4.sse-multiple-events',
      'FerroAPI CLI/MCP expose HTTP and GraphQL execution only; SSE streaming is GUI-only and was not runtime-verified.',
    )
    recordUnverified(
      ctx,
      'P4.stream-cancel-resume',
      'Stream cancellation/resume with Last-Event-ID is not exposed through the headless CLI/MCP surface.',
    )
  } finally {
    await server.close()
  }
}

/**
 * P3 environment, missing variable, auth injection and secret hygiene checks.
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} ws
 * @param {Awaited<ReturnType<typeof createLoopbackServer>>} server
 * @param {string} secretValue
 * @param {string} uploadFixture
 */
async function collectP3(ctx, ws, server, secretValue, uploadFixture) {
  void uploadFixture
  await writeJsonFile(safeJoin(ws, 'requests/extra/env-body.ferro.json'), {
    version: 1,
    method: 'POST',
    url: '{{base_url}}/echo',
    headers: [{ key: 'X-Public', value: '{{public_value}}', enabled: true }],
    body: { type: 'json', raw: '{"token":"{{secret_token}}","label":"{{public_value}}"}' },
  })
  const logStart = server.log.length
  const envResult = await runFerro(ctx, [
    'run',
    'requests/extra/env-body.ferro.json',
    '--workspace',
    ws,
    '--env',
    'harness',
    '--json',
  ])
  const envReport = parseJsonText(envResult.stdout)
  const envItem = envReport.ok ? envReport.value?.results?.[0] : null
  const expectedBody = `{"token":"${secretValue}","label":"env-label"}`
  const echoLog = server.log.slice(logStart).find((e) => e.route === '/echo' && e.method === 'POST')
  recordBinary(
    ctx,
    'P3.env-substitution',
    envResult.code === 0 &&
      envItem?.ok === true &&
      envItem?.request?.url === `${server.url}/echo` &&
      echoLog?.bodySha256 === sha256Text(expectedBody),
    {
      status: envItem?.response?.status,
      bodySubstituted: echoLog?.bodySha256 === sha256Text(expectedBody),
    },
  )

  await writeJsonFile(safeJoin(ws, 'requests/extra/missing-var.ferro.json'), {
    version: 1,
    method: 'GET',
    url: '{{base_url}}/json?x={{missing_benchmark_variable}}',
  })
  const beforeMissing = server.log.length
  const missingResult = await runFerro(ctx, [
    'run',
    'requests/extra/missing-var.ferro.json',
    '--workspace',
    ws,
    '--env',
    'harness',
    '--json',
  ])
  const missingReport = parseJsonText(missingResult.stdout)
  const missingItem = missingReport.ok ? missingReport.value?.results?.[0] : null
  recordBinary(
    ctx,
    'P3.missing-variable-error',
    missingResult.code === 1 &&
      missingItem?.ok === false &&
      missingItem?.error?.code === 'INVALID_INPUT' &&
      /missing environment variables/i.test(String(missingItem?.error?.message ?? '')) &&
      server.log.length === beforeMissing,
    { exitCode: missingResult.code, error: missingItem?.error },
  )

  await collectAuthModes(ctx, ws, secretValue)

  const redactionItem = findResult(
    await replayGenerated(ctx, ws, 'requests/generated/http/secret-redaction.ferro.json'),
    'secret-redaction',
  )
  const serialized = JSON.stringify(redactionItem)
  recordBinary(
    ctx,
    'P3.secret-redaction-output',
    redactionItem?.ok === true &&
      redactionItem?.response?.redacted === true &&
      !serialized.includes(secretValue) &&
      serialized.includes('[REDACTED]'),
    {
      redacted: redactionItem?.response?.redacted,
      containsMarker: serialized.includes('[REDACTED]'),
    },
  )
  recordBinary(
    ctx,
    'P3.secret-absent-logs-evidence',
    ctx.leaks.length === 0 && !serialized.includes(secretValue),
    { auditLeaks: ctx.leaks.length },
  )
}

/**
 * @param {any} parsed
 * @param {string} label
 * @returns {any}
 */
function findResult(parsed, label) {
  void label
  return parsed?.results?.[0] ?? null
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} ws
 * @param {string} target
 * @returns {Promise<any>}
 */
async function replayGenerated(ctx, ws, target) {
  const result = await runFerro(ctx, [
    'run',
    target,
    '--workspace',
    ws,
    '--env',
    'harness',
    '--json',
  ])
  const parsed = parseJsonText(result.stdout)
  auditText(ctx, result.stdout, 'replay stdout')
  return parsed.ok ? parsed.value : null
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} ws
 * @param {string} secretValue
 */
async function collectAuthModes(ctx, ws, secretValue) {
  const capture = await startAuthCaptureServer()
  try {
    const authDir = path.join(ws, 'requests/auth')
    const basicUser = 'bench-user'
    const basicPass = 'bench-pass-fake'
    await writeJsonFile(safeJoin(authDir, 'bearer.ferro.json'), {
      version: 1,
      method: 'GET',
      url: `${capture.url}/bearer`,
      auth: { type: 'bearer', token: '{{secret_token}}' },
    })
    await writeJsonFile(safeJoin(authDir, 'basic.ferro.json'), {
      version: 1,
      method: 'GET',
      url: `${capture.url}/basic`,
      auth: { type: 'basic', username: basicUser, password: basicPass },
    })
    await writeJsonFile(safeJoin(authDir, 'api-key.ferro.json'), {
      version: 1,
      method: 'GET',
      url: `${capture.url}/api-key`,
      auth: { type: 'apiKey', key: 'X-Api-Key', value: '{{secret_token}}', in: 'header' },
    })
    const result = await runFerro(ctx, [
      'run',
      'requests/auth',
      '--workspace',
      ws,
      '--env',
      'harness',
      '--json',
    ])
    const parsed = parseJsonText(result.stdout)
    const expectedBasic = `Basic ${Buffer.from(`${basicUser}:${basicPass}`).toString('base64')}`
    const seen = capture.requests
    const pass =
      result.code === 0 &&
      parsed.ok &&
      parsed.value?.summary?.succeeded === 3 &&
      seen.get('/bearer')?.authorization === `Bearer ${secretValue}` &&
      seen.get('/basic')?.authorization === expectedBasic &&
      seen.get('/api-key')?.['x-api-key'] === secretValue
    recordBinary(ctx, 'P3.auth-header-injection', pass, {
      exitCode: result.code,
      bearerOk: seen.get('/bearer')?.authorization === `Bearer ${secretValue}`,
      basicOk: seen.get('/basic')?.authorization === expectedBasic,
      apiKeyOk: seen.get('/api-key')?.['x-api-key'] === secretValue,
    })
  } finally {
    await capture.close()
  }
}

/**
 * @returns {Promise<{ url: string, requests: Map<string, http.IncomingHttpHeaders>, close: () => Promise<void> }>}
 */
async function startAuthCaptureServer() {
  const requests = new Map()
  const server = http.createServer((req, res) => {
    requests.set(new URL(req.url ?? '/', 'http://127.0.0.1').pathname, req.headers)
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('auth capture server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve(undefined))
        server.closeAllConnections()
      })
    },
  }
}
