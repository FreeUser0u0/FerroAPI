// @ts-check
// I1-I4 and C3 import/export/fidelity collection using the pinned Rust corpus harness.

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { runCommand } from '../../realworld/lib/exec.mjs'
import { sha256File } from '../../realworld/lib/fs-util.mjs'
import { buildRuntimeManifest } from '../../realworld/lib/manifest.mjs'
import { createWorkspace } from '../../realworld/lib/workspace.mjs'
import {
  canonicalBodyKind,
  canonicalDisplayName,
  comparablePath,
  compareFidelityField,
  extractBrunoRequests,
  extractInsomniaRequests,
  extractOpenApiJsonRequests,
  extractOpenApiYamlRequests,
  extractPostmanRequests,
  FIDELITY_FIELDS,
  sampleFidelityArtifacts,
  selectFidelityRequests,
} from './yaak-driver.mjs'
import {
  auditText,
  parseJsonText,
  readJsonSafe,
  recordBinary,
  recordFidelity,
  recordMetric,
  runFerro,
} from './ferro-shared.mjs'

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @returns {any}
 */
function runtimeManifestFor(ctx) {
  return buildRuntimeManifest({
    manifest: ctx.manifest,
    repoRoot: ctx.repoRoot,
    corpusRoot: ctx.corpusRoot,
    runs: ctx.runs,
  })
}

/**
 * @param {any} ctx
 * @returns {string[]}
 */
function fidelityIds(ctx) {
  return sampleFidelityArtifacts(ctx.manifest).map((/** @type {any} */ artifact) =>
    String(artifact.id),
  )
}

/**
 * @param {string} directory
 * @returns {Promise<string[]>}
 */
async function walkFiles(directory) {
  /** @type {string[]} */
  const files = []
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(absolute)))
    } else if (entry.isFile()) {
      files.push(absolute)
    }
  }
  return files
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function templateVariables(value) {
  const found = new Set()
  for (const match of value.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
    if (match[1]) found.add(match[1])
  }
  return [...found].sort()
}

/**
 * @param {string} url
 * @returns {string[]}
 */
function queryNamesFromUrl(url) {
  const names = new Set()
  const queryIndex = url.indexOf('?')
  if (queryIndex >= 0) {
    const query = url.slice(queryIndex + 1).split('#')[0] ?? ''
    for (const pair of query.split('&')) {
      const key = pair.split('=')[0]
      if (key) names.add(decodeURIComponent(key.replace(/\+/g, ' ')))
    }
  }
  const templateMatch = /\{\{\s*([^}]+)\s*\}\}/.exec(url.split('?')[0] ?? '')
  if (templateMatch && /[?&]/.test(url)) {
    // No explicit query name can be derived from a templated query string.
  }
  return [...names].sort()
}

/**
 * @param {any} body
 * @returns {string}
 */
function bodyKindOf(body) {
  const type = typeof body?.type === 'string' ? body.type : 'none'
  if (type === 'formUrlEncoded') return 'form'
  if (type === 'xml') return 'text'
  if (type === 'json') return 'json'
  if (type === 'text') return 'text'
  if (type === 'graphql') return 'graphql'
  if (type === 'multipart') return 'multipart'
  if (type === 'binary') return 'binary'
  return 'none'
}

/**
 * @param {any} body
 * @returns {string}
 */
function bodyTextOf(body) {
  if (!body || typeof body !== 'object') return ''
  if (typeof body.raw === 'string') return body.raw
  if (typeof body.query === 'string') return `${body.query}\n${body.variables ?? ''}`
  const fields = Array.isArray(body.fields) ? body.fields : []
  return fields
    .filter((/** @type {any} */ field) => field?.enabled !== false)
    .map(
      (/** @type {any} */ field) => `${field?.key ?? ''}=${field?.value ?? field?.filePath ?? ''}`,
    )
    .join('&')
}

/**
 * Normalize one exported RequestFile into the ImportedRequest shape.
 * @param {any} request
 * @param {string} relative Relative path under the export root.
 * @param {{ isolated?: boolean, artifactId?: string }} [options]
 * @returns {any}
 */
function normalizeExported(request, relative, options = {}) {
  const isolated = options.isolated === true
  const parts = relative.split('/')
  let artifactId = options.artifactId ?? ''
  if (isolated && parts.length > 0) {
    artifactId = artifactId || (parts.shift() ?? '')
  }
  const file = parts.pop() ?? ''
  const name = isolated
    ? file.replace(/\.ferro\.json$/i, '')
    : file.replace(/\.ferro\.json$/i, '').replace(/ \(\d+\)$/, '')
  const folderPath = parts.join('/')
  const url = typeof request?.url === 'string' ? request.url : ''
  const headers = Array.isArray(request?.headers) ? request.headers : []
  const headerNames = [
    ...new Set(
      headers
        .map((/** @type {any} */ header) =>
          typeof header?.key === 'string' ? String(header.key).trim().toLowerCase() : '',
        )
        .filter((/** @type {string} */ key) => key.length > 0),
    ),
  ].sort()
  const headerValues = headers
    .map((/** @type {any} */ header) => String(header?.value ?? ''))
    .join('\n')
  const params = Array.isArray(request?.params) ? request.params : []
  const queryNames = [
    ...new Set([
      ...params
        .map((/** @type {any} */ param) =>
          typeof param?.key === 'string' ? String(param.key) : '',
        )
        .filter((/** @type {string} */ key) => key.length > 0),
      ...queryNamesFromUrl(url),
    ]),
  ].sort()
  const bodyKind = bodyKindOf(request?.body)
  const bodyText = bodyTextOf(request?.body)
  const auth = request?.auth && typeof request.auth === 'object' ? request.auth : { type: 'none' }
  const rawAuth = typeof auth.type === 'string' ? auth.type.toLowerCase() : 'none'
  const authType = rawAuth === 'apikey' ? 'apikey' : rawAuth
  const authText = JSON.stringify(auth)
  const variables = templateVariables(`${url}\n${bodyText}\n${headerValues}\n${authText}`)
  const transport =
    typeof request?.transport === 'string' ? request.transport.toLowerCase() : 'http'
  const protocol = transport === 'graphql' || bodyKind === 'graphql' ? 'graphql' : 'http'
  return {
    artifactId,
    name,
    folderPath,
    method: typeof request?.method === 'string' ? request.method.toUpperCase() : 'GET',
    url,
    headerNames,
    queryNames,
    bodyKind,
    bodyText,
    authType,
    authPresent: authType !== 'none',
    variables,
    environmentRefs: variables,
    examplesCount: 0,
    protocol,
  }
}

/**
 * @param {any} artifact
 * @param {string} artifactPath
 * @returns {Promise<any[] | null>}
 */
async function extractSourceRequests(artifact, artifactPath) {
  const format = artifact.expectedImportFormat ?? ''
  const info = await stat(artifactPath)
  if (format === 'Bruno') {
    return info.isDirectory() ? extractBrunoRequests(artifactPath) : null
  }
  const text = await readFile(artifactPath, 'utf8')
  if (format === 'Postman') {
    const parsed = parseJsonText(text)
    return parsed.ok ? extractPostmanRequests(parsed.value) : null
  }
  if (format === 'Insomnia') {
    const parsed = parseJsonText(text)
    return parsed.ok && parsed.value && typeof parsed.value === 'object'
      ? extractInsomniaRequests(parsed.value.resources)
      : null
  }
  if (format === 'OpenApi' || format === 'Swagger') {
    if (/\.ya?ml$/i.test(artifactPath)) {
      return extractOpenApiYamlRequests(text)
    }
    const parsed = parseJsonText(text)
    return parsed.ok ? extractOpenApiJsonRequests(parsed.value) : null
  }
  return null
}

/**
 * @param {any} source
 * @param {any} imported
 * @returns {number}
 */
function matchScore(source, imported) {
  let score = 0
  if (String(source.method).toUpperCase() === imported.method) score += 100
  if (
    comparablePath(source.url, source.basePath) === comparablePath(imported.url, source.basePath)
  ) {
    score += 80
  }
  if (canonicalDisplayName(source.name) === canonicalDisplayName(imported.name)) score += 60
  if (canonicalDisplayName(source.folderPath) === canonicalDisplayName(imported.folderPath)) {
    score += 25
  }
  if (canonicalBodyKind(source.bodyKind) === canonicalBodyKind(imported.bodyKind)) score += 5
  if (canonicalBodyKind(source.authType) === canonicalBodyKind(imported.authType)) score += 5
  return score
}

/**
 * @param {any} field
 * @param {any[]} samples
 * @returns {{ passed: number, detail: any[] }}
 */
function evaluateFidelityField(field, samples) {
  let passed = 0
  const failures = []
  for (const sample of samples) {
    if (!sample.imported) {
      failures.push(
        `${sample.label}: no exported request matched (${sample.source.name || sample.source.method})`,
      )
      continue
    }
    const compared = compareFidelityField(field, sample.source, sample.imported)
    if (compared.passed) {
      passed += 1
    } else {
      failures.push(`${sample.label}: ${compared.reason}`)
    }
  }
  return { passed, detail: failures }
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {any} report
 * @param {string} exportDir
 * @param {string[]} requestedIds
 */
async function collectFidelity(ctx, report, exportDir, requestedIds) {
  const runtimeManifest = runtimeManifestFor(ctx)
  const artifactsById = new Map(
    runtimeManifest.artifacts.map((/** @type {any} */ artifact) => [artifact.id, artifact]),
  )
  const isolated = report.export?.isolated === true
  const exportedRoot = path.join(exportDir, 'imported')
  const exportedFiles = (await walkFiles(exportedRoot).catch(() => [])).filter((file) =>
    file.toLowerCase().endsWith('.ferro.json'),
  )
  /** @type {any[]} */
  const importedRequests = []
  for (const file of exportedFiles) {
    const relative = path.relative(exportedRoot, file).split(path.sep).join('/')
    const parsed = await readJsonSafe(file)
    if (parsed) {
      importedRequests.push(
        isolated
          ? normalizeExported(parsed, relative, { isolated: true })
          : normalizeExported(parsed, relative),
      )
    }
  }
  /** @type {Array<{ label: string, source: any, imported: any }>} */
  const samples = []
  /** @type {Set<number>} */
  const used = new Set()
  for (const id of requestedIds) {
    const artifact = artifactsById.get(id)
    if (!artifact) continue
    const sourceRequests = await extractSourceRequests(artifact, artifact.absolutePath).catch(
      () => null,
    )
    if (!sourceRequests) {
      for (let index = 0; index < 3; index += 1) {
        samples.push({
          label: `${id}[${index}]: source uninspectable`,
          source: {
            name: '',
            folderPath: '',
            method: '',
            url: '',
            headerNames: [],
            queryNames: [],
            bodyKind: '',
            authType: '',
            authPresent: false,
            variables: [],
            examplesCount: 0,
            protocol: '',
          },
          imported: null,
        })
      }
      continue
    }
    const selected = selectFidelityRequests(sourceRequests).slice(0, 3)
    for (let index = 0; index < 3; index += 1) {
      const source = selected[index]
      if (!source) {
        samples.push({
          label: `${id}[${index}]: source unavailable`,
          source: {
            name: '',
            folderPath: '',
            method: '',
            url: '',
            headerNames: [],
            queryNames: [],
            bodyKind: '',
            authType: '',
            authPresent: false,
            variables: [],
            examplesCount: 0,
            protocol: '',
          },
          imported: null,
        })
        continue
      }
      let bestIndex = -1
      let bestScore = -1
      for (let candidateIndex = 0; candidateIndex < importedRequests.length; candidateIndex += 1) {
        if (used.has(candidateIndex)) continue
        const candidate = importedRequests[candidateIndex]
        if (isolated && candidate?.artifactId !== id) continue
        const score = matchScore(source, candidate)
        if (score > bestScore) {
          bestScore = score
          bestIndex = candidateIndex
        }
      }
      const best = bestIndex >= 0 ? importedRequests[bestIndex] : null
      const strongMatch =
        best !== null &&
        (bestScore >= 100 ||
          (canonicalDisplayName(source.name) === canonicalDisplayName(best.name) &&
            canonicalDisplayName(source.folderPath) === canonicalDisplayName(best.folderPath)))
      if (best !== null && strongMatch) {
        used.add(bestIndex)
        samples.push({ label: `${id}[${index}]`, source, imported: best })
      } else {
        samples.push({ label: `${id}[${index}]`, source, imported: null })
      }
    }
  }
  for (const field of FIDELITY_FIELDS) {
    const result = evaluateFidelityField(field, samples)
    recordFidelity(ctx, `I2.${field}`, result.passed, {
      passed: result.passed,
      total: 15,
      sampledRequests: samples.length,
      exportedRequests: importedRequests.length,
      failures: result.detail.slice(0, 6),
      isolated,
    })
  }
}

/**
 * Hash every file under a directory keyed by POSIX relative path.
 * @param {string} directory
 * @returns {Promise<Map<string, string>>}
 */
async function directoryHashMap(directory) {
  const map = new Map()
  for (const file of await walkFiles(directory).catch(() => [])) {
    const relative = path.relative(directory, file).split(path.sep).join('/')
    map.set(relative, await sha256File(file))
  }
  return map
}

/**
 * @param {Map<string, string>} left
 * @param {Map<string, string>} right
 * @returns {boolean}
 */
function sameHashMap(left, right) {
  if (left.size !== right.size) return false
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false
  }
  return true
}

/**
 * Verify exported files are canonical UTF-8 plain-text JSON without timestamps.
 * @param {string[]} files
 * @returns {Promise<{ ok: boolean, failures: string[] }>}
 */
async function canonicalExportTextCheck(files) {
  const failures = []
  for (const file of files) {
    const bytes = await readFile(file)
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      failures.push(`${path.basename(file)}: UTF-8 BOM`)
      continue
    }
    const text = bytes.toString('utf8')
    if (text.includes('\r')) {
      failures.push(`${path.basename(file)}: CR line ending`)
      continue
    }
    if (!text.endsWith('\n')) {
      failures.push(`${path.basename(file)}: missing trailing newline`)
      continue
    }
    try {
      const parsed = JSON.parse(text)
      if (
        parsed &&
        typeof parsed === 'object' &&
        ('generatedAt' in parsed || 'exportedAt' in parsed || 'timestamp' in parsed)
      ) {
        failures.push(`${path.basename(file)}: generated timestamp`)
      }
    } catch {
      failures.push(`${path.basename(file)}: invalid JSON`)
    }
  }
  return { ok: failures.length === 0, failures: failures.slice(0, 5) }
}

/**
 * Run the real release CLI on a real corpus artifact to verify headless import.
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
async function verifyHeadlessCliImport(ctx) {
  const runtimeManifest = runtimeManifestFor(ctx)
  const artifact =
    runtimeManifest.artifacts.find(
      (/** @type {any} */ entry) => entry.id === 'swagger-petstore-openapi',
    ) ??
    runtimeManifest.artifacts.find(
      (/** @type {any} */ entry) => entry.expectedImportFormat === 'OpenApi',
    )
  if (!artifact) {
    recordBinary(
      ctx,
      'C3.headless-import-real-format',
      false,
      'No OpenAPI corpus artifact available.',
    )
    return
  }
  const evidenceDir = path.join(ctx.runRoot, 'cli-import-evidence')
  const workspace = path.join(evidenceDir, 'workspace')
  await createWorkspace(workspace, { name: 'FerroAPI benchmark CLI import' })
  await mkdir(path.join(workspace, 'imported'), { recursive: true })
  const common = [
    'import',
    String(artifact.absolutePath),
    '--workspace',
    workspace,
    '--destination',
    'imported',
  ]
  const previewResult = await runFerro(ctx, [...common, '--json'], {
    cwd: ctx.repoRoot,
    timeoutMs: 120_000,
  })
  const previewParsed = parseJsonText(previewResult.stdout)
  const preview = previewParsed.ok ? previewParsed.value : null
  const applyResult = await runFerro(
    ctx,
    [...common, '--apply', '--include-environments', '--json'],
    { cwd: ctx.repoRoot, timeoutMs: 120_000 },
  )
  const applyParsed = parseJsonText(applyResult.stdout)
  const apply = applyParsed.ok ? applyParsed.value : null
  const result = apply?.result ?? null
  const requestCount = Number(preview?.requestCount ?? 0)
  const folderCount = Number(preview?.folderCount ?? 0)
  const envCount = Array.isArray(preview?.environments) ? preview.environments.length : 0
  const created = Number(result?.created ?? -1)
  const errorCount = Array.isArray(result?.errors) ? result.errors.length : -1
  const requestFiles = (await walkFiles(path.join(workspace, 'imported')).catch(() => [])).filter(
    (file) => file.toLowerCase().endsWith('.ferro.json'),
  )
  const envFiles = (
    await walkFiles(path.join(workspace, '.ferroapi', 'environments')).catch(() => [])
  ).filter(
    (file) => file.toLowerCase().endsWith('.json') && !file.toLowerCase().endsWith('.secrets.json'),
  )
  const ok =
    previewResult.code === 0 &&
    previewParsed.ok &&
    preview?.schemaVersion === 1 &&
    preview?.ok === true &&
    preview?.applied === false &&
    preview?.format === 'openapi' &&
    requestCount >= 1 &&
    folderCount >= 1 &&
    applyResult.code === 0 &&
    applyParsed.ok &&
    apply?.schemaVersion === 1 &&
    apply?.ok === true &&
    apply?.applied === true &&
    apply?.format === 'openapi' &&
    Number(apply?.requestCount) === requestCount &&
    created === requestCount + envCount &&
    errorCount === 0 &&
    requestFiles.length === requestCount &&
    envCount >= 1 &&
    envFiles.length === envCount
  await writeFile(
    path.join(evidenceDir, 'headless-import.json'),
    `${JSON.stringify(
      {
        artifactId: artifact.id,
        artifactPath: artifact.absolutePath,
        previewExit: previewResult.code,
        applyExit: applyResult.code,
        preview,
        apply,
        requestFiles: requestFiles.length,
        envFiles: envFiles.length,
        ok,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  recordBinary(ctx, 'C3.headless-import-real-format', ok, {
    artifactId: artifact.id,
    format: preview?.format ?? null,
    requests: requestCount,
    folders: folderCount,
    created,
    environments: envCount,
    previewExit: previewResult.code,
    applyExit: applyResult.code,
    errorCount,
  })
}

/**
 * Export the harness workspace with the release CLI and re-import the export.
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {any} report
 * @param {string} exportDir
 * @param {string[]} requestedIds
 */
async function verifyExportRoundTrip(ctx, report, exportDir, requestedIds) {
  const evidenceDir = path.join(ctx.runRoot, 'cli-export-evidence')
  const exportOut = path.join(evidenceDir, 'roundtrip-export')
  const exportRepeat = path.join(evidenceDir, 'roundtrip-export-repeat')
  const reimportRoot = path.join(evidenceDir, 'roundtrip-reimport-workspace')
  await mkdir(evidenceDir, { recursive: true })
  const applied = Array.isArray(report.export?.applied) ? report.export.applied : []
  const allApplied =
    requestedIds.length === 5 &&
    requestedIds.every((/** @type {string} */ id) => {
      const entry = applied.find((/** @type {any} */ item) => item?.id === id)
      return entry?.ok === true && (entry?.errors?.length ?? 0) === 0 && Number(entry?.created) >= 1
    })

  const firstExport = await runFerro(
    ctx,
    ['export', '--workspace', exportDir, '--destination', exportOut, '--json'],
    { cwd: ctx.repoRoot, timeoutMs: 180_000 },
  )
  const firstParsed = parseJsonText(firstExport.stdout)
  const firstReport = firstParsed.ok ? firstParsed.value : null
  const repeatExport = await runFerro(
    ctx,
    ['export', '--workspace', exportDir, '--destination', exportRepeat, '--json'],
    { cwd: ctx.repoRoot, timeoutMs: 180_000 },
  )
  const repeatParsed = parseJsonText(repeatExport.stdout)
  const repeatReport = repeatParsed.ok ? repeatParsed.value : null

  const exportedFiles = await walkFiles(exportOut).catch(() => [])
  const exportedRequestFiles = exportedFiles.filter((file) =>
    file.toLowerCase().endsWith('.ferro.json'),
  )
  const exportedPublicEnvFiles = exportedFiles.filter((file) => {
    const normalized = file.split(path.sep).join('/').toLowerCase()
    return (
      normalized.includes('/.ferroapi/environments/') &&
      normalized.endsWith('.json') &&
      !normalized.endsWith('.secrets.json')
    )
  })
  const secretFiles = exportedFiles.filter((file) => file.toLowerCase().endsWith('.secrets.json'))
  const plainText = await canonicalExportTextCheck(exportedFiles)
  const deterministic =
    firstExport.code === 0 &&
    repeatExport.code === 0 &&
    (await directoryHashMap(exportOut).then(async (left) =>
      sameHashMap(left, await directoryHashMap(exportRepeat)),
    ))

  const environments = Array.isArray(firstReport?.environments)
    ? firstReport.environments.map((/** @type {any} */ name) => String(name))
    : []
  const exportReportOk =
    firstExport.code === 0 &&
    firstParsed.ok &&
    firstReport?.schemaVersion === 1 &&
    firstReport?.ok === true &&
    firstReport?.secretsIncluded === false &&
    Number(firstReport?.requestCount) === exportedRequestFiles.length &&
    exportedRequestFiles.length > 0 &&
    environments.length === exportedPublicEnvFiles.length &&
    environments.length > 0 &&
    Array.isArray(firstReport?.files) &&
    firstReport.files.length === exportedRequestFiles.length + environments.length &&
    secretFiles.length === 0 &&
    repeatReport?.ok === true

  recordBinary(
    ctx,
    'C3.git-friendly-sync-export',
    allApplied && exportReportOk && plainText.ok && deterministic && secretFiles.length === 0,
    {
      requestedIds,
      exportedRequestFiles: exportedRequestFiles.length,
      exportedEnvironments: environments.length,
      secretsIncluded: firstReport?.secretsIncluded ?? null,
      secretFiles: secretFiles.length,
      plainTextCanonical: plainText.ok,
      plainTextFailures: plainText.failures,
      deterministicRepeatExport: deterministic,
      exportExit: firstExport.code,
      repeatExit: repeatExport.code,
    },
  )

  let roundTripOk = false
  let roundTripDetail = {}
  if (!exportReportOk) {
    roundTripDetail = {
      reason: 'export failed or produced no plain-text files',
      exportExit: firstExport.code,
      repeatExit: repeatExport.code,
    }
  } else {
    await createWorkspace(reimportRoot, { name: 'FerroAPI benchmark round-trip import' })
    const importResult = await runFerro(
      ctx,
      [
        'import',
        exportOut,
        '--workspace',
        reimportRoot,
        '--apply',
        '--include-environments',
        '--json',
      ],
      { cwd: ctx.repoRoot, timeoutMs: 180_000 },
    )
    const importParsed = parseJsonText(importResult.stdout)
    const importReport = importParsed.ok ? importParsed.value : null
    const result = importReport?.result ?? null
    const reimportRequestFiles = (await walkFiles(reimportRoot).catch(() => [])).filter((file) =>
      file.toLowerCase().endsWith('.ferro.json'),
    )
    const reimportPublicEnvFiles = (
      await walkFiles(path.join(reimportRoot, '.ferroapi', 'environments')).catch(() => [])
    ).filter(
      (file) =>
        file.toLowerCase().endsWith('.json') && !file.toLowerCase().endsWith('.secrets.json'),
    )
    const reimportSecretFiles = (await walkFiles(reimportRoot).catch(() => [])).filter((file) =>
      file.toLowerCase().endsWith('.secrets.json'),
    )
    const exportedRequestMap = new Map()
    for (const file of exportedRequestFiles) {
      const relative = path.relative(exportOut, file).split(path.sep).join('/')
      exportedRequestMap.set(relative, await sha256File(file))
    }
    const reimportRequestMap = new Map()
    for (const file of reimportRequestFiles) {
      const relative = path.relative(reimportRoot, file).split(path.sep).join('/')
      if (relative.toLowerCase().startsWith('.ferroapi/')) continue
      reimportRequestMap.set(relative, await sha256File(file))
    }
    const envEquivalent = await (async () => {
      if (exportedPublicEnvFiles.length !== reimportPublicEnvFiles.length) return false
      const byName = new Map()
      for (const file of reimportPublicEnvFiles) {
        byName.set(path.basename(file), await readJsonSafe(file))
      }
      for (const file of exportedPublicEnvFiles) {
        const left = await readJsonSafe(file)
        const right = byName.get(path.basename(file))
        if (JSON.stringify(left) !== JSON.stringify(right)) return false
      }
      return true
    })()
    const sameRequests = sameHashMap(exportedRequestMap, reimportRequestMap)
    const sameFolders = Number(importReport?.folderCount) === Number(firstReport?.folderCount)
    const sameEnvironments =
      JSON.stringify(importReport?.environments ?? []) === JSON.stringify(environments)
    const createdExpected = Number(firstReport?.requestCount) + environments.length
    roundTripOk =
      importResult.code === 0 &&
      importParsed.ok &&
      importReport?.schemaVersion === 1 &&
      importReport?.ok === true &&
      importReport?.applied === true &&
      importReport?.format === 'ferro' &&
      Number(importReport?.requestCount) === exportedRequestFiles.length &&
      sameFolders &&
      sameEnvironments &&
      Number(result?.created) === createdExpected &&
      Array.isArray(result?.errors) &&
      result.errors.length === 0 &&
      sameRequests &&
      envEquivalent &&
      reimportSecretFiles.length === 0
    roundTripDetail = {
      exportedRequests: exportedRequestFiles.length,
      exportedEnvironments: environments.length,
      exportedFolders: firstReport?.folderCount ?? null,
      reimportExit: importResult.code,
      reimportRequests: importReport?.requestCount ?? null,
      reimportFolders: importReport?.folderCount ?? null,
      reimportEnvironments: Array.isArray(importReport?.environments)
        ? importReport.environments.length
        : null,
      reimportCreated: result?.created ?? null,
      reimportErrors: Array.isArray(result?.errors) ? result.errors.length : null,
      sameRequests,
      sameFolders,
      sameEnvironments,
      envEquivalent,
      reimportSecretFiles: reimportSecretFiles.length,
    }
  }
  recordBinary(ctx, 'C3.export-round-trip', roundTripOk, roundTripDetail)
  await writeFile(
    path.join(evidenceDir, 'roundtrip.json'),
    `${JSON.stringify(
      {
        exportExit: firstExport.code,
        repeatExit: repeatExport.code,
        exportReport: firstReport,
        plainText,
        deterministic,
        roundTripOk,
        roundTripDetail,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
export async function collectImportGroup(ctx) {
  const runtimeManifest = runtimeManifestFor(ctx)
  const runtimeManifestPath = path.join(ctx.runRoot, 'import-runtime-manifest.json')
  await writeFile(runtimeManifestPath, JSON.stringify(runtimeManifest, null, 2), 'utf8')
  const resultsPath = path.join(ctx.runRoot, 'import-results.json')
  const exportDir = path.join(ctx.runRoot, 'export-workspace')
  const requestedIds = fidelityIds(ctx)
  const cargo = process.env.CARGO ?? 'cargo'
  const cargoResult = await runCommand(
    cargo,
    [
      'test',
      '--manifest-path',
      path.join(ctx.repoRoot, 'src-tauri', 'Cargo.toml'),
      '--test',
      'realworld_corpus',
      '--',
      '--ignored',
      '--nocapture',
    ],
    {
      cwd: ctx.repoRoot,
      env: {
        ...process.env,
        FERRO_REALWORLD_RUNTIME_MANIFEST: runtimeManifestPath,
        FERRO_REALWORLD_RESULTS: resultsPath,
        FERRO_REALWORLD_RUN_ROOT: ctx.runRoot,
        FERRO_REALWORLD_APPLY: '1',
        FERRO_REALWORLD_EXPORT_DIR: exportDir,
        FERRO_REALWORLD_EXPORT_IDS: requestedIds.join(','),
        FERRO_REALWORLD_EXPORT_ISOLATION: '1',
      },
      timeoutMs: 10 * 60 * 1000,
      maxBufferBytes: 16 * 1024 * 1024,
    },
  )
  auditText(ctx, cargoResult.stdout, 'import cargo stdout')
  auditText(ctx, cargoResult.stderr, 'import cargo stderr')
  const report = await readJsonSafe(resultsPath)
  if (!report) {
    throw new Error(
      `Rust realworld corpus harness produced no results (exit ${cargoResult.code}${cargoResult.timedOut ? ', timed out' : ''})`,
    )
  }

  const artifacts = Array.isArray(report.artifacts) ? report.artifacts : []
  const artifactsById = new Map(
    artifacts.map((/** @type {any} */ artifact) => [artifact.id, artifact]),
  )
  const planApplies = new Map(
    (Array.isArray(report.apply?.planApplies) ? report.apply.planApplies : []).map(
      (/** @type {any} */ entry) => [entry.id, entry],
    ),
  )
  for (const artifact of ctx.manifest.artifacts) {
    const observed = artifactsById.get(artifact.id)
    const applied = planApplies.get(artifact.id)
    const pass =
      observed?.ok === true &&
      Number(observed?.requests) >= 1 &&
      applied?.ok === true &&
      (applied?.errors?.length ?? 0) === 0
    recordBinary(ctx, `I1.${artifact.id}`, pass, {
      format: observed?.format ?? artifact.expectedImportFormat,
      requests: observed?.requests ?? 0,
      folders: observed?.folders ?? 0,
      environments: observed?.environments ?? 0,
      parseMs: observed?.parseMs ?? null,
      applyCreated: applied?.created ?? null,
      applyErrors: applied?.errors?.length ?? null,
    })
  }

  await collectFidelity(ctx, report, exportDir, requestedIds)
  await verifyHeadlessCliImport(ctx)
  await verifyExportRoundTrip(ctx, report, exportDir, requestedIds)
  ctx.artifacts.push({
    kind: 'import-export',
    exportDir,
    requestedIds,
    applied: Array.isArray(report.export?.applied) ? report.export.applied : [],
    counts: report.counts ?? null,
    timingsMs: report.timingsMs ?? null,
    planApplies: Array.isArray(report.apply?.planApplies) ? report.apply.planApplies : [],
  })

  const largestArtifact = [...ctx.manifest.artifacts].sort(
    (left, right) => Number(right.size ?? 0) - Number(left.size ?? 0),
  )[0]
  const largestId = String(largestArtifact?.id ?? 'openapi-directory-github-1.1.4')
  const largestObserved = artifactsById.get(largestId)
  const largestApply = planApplies.get(largestId)
  const largestSeconds =
    typeof largestObserved?.parseMs === 'number' && typeof largestApply?.applyMs === 'number'
      ? (largestObserved.parseMs + largestApply.applyMs) / 1000
      : 999
  const largestOk =
    largestObserved?.ok === true &&
    largestApply?.ok === true &&
    largestSeconds <= 300 &&
    cargoResult.code === 0
  recordMetric(ctx, 'U1.largest-spec-import', largestOk ? largestSeconds : 999, {
    artifactId: largestId,
    sizeBytes: largestArtifact?.size ?? null,
    parseMs: largestObserved?.parseMs ?? null,
    applyMs: largestApply?.applyMs ?? null,
    seconds: largestSeconds,
  })
  recordBinary(ctx, 'I3.largest-spec-import-under-300s', largestOk, {
    artifactId: largestId,
    seconds: largestSeconds,
    under300s: largestSeconds <= 300,
  })

  const rejection = report.rejection ?? {}
  const rejectionOk =
    rejection.ok === true &&
    rejection.rejected === true &&
    rejection.code === 'INVALID_INPUT' &&
    rejection.limitBytes === 20 * 1024 * 1024 &&
    rejection.probeBytes === 20 * 1024 * 1024 + 1
  recordBinary(ctx, 'I3.oversized-probe-rejected', rejectionOk, {
    code: rejection.code,
    limitBytes: rejection.limitBytes,
    probeBytes: rejection.probeBytes,
    rejected: rejection.rejected,
  })
  recordBinary(
    ctx,
    'I3.clear-error-reported',
    rejection.message === 'The import file is too large' &&
      rejection.detail === 'Limit: 20 MiB' &&
      rejection.code === 'INVALID_INPUT',
    { code: rejection.code, message: rejection.message, detail: rejection.detail },
  )
  recordBinary(
    ctx,
    'I3.no-crash',
    cargoResult.code === 0 &&
      !cargoResult.timedOut &&
      !cargoResult.overflow &&
      cargoResult.signal === null &&
      rejection.ok === true &&
      typeof rejection.parseMs === 'number' &&
      rejection.parseMs < 5000,
    {
      exitCode: cargoResult.code,
      timedOut: cargoResult.timedOut,
      overflow: cargoResult.overflow,
      rejectionMs: rejection.parseMs ?? null,
    },
  )
  const sentinels = Array.isArray(report.apply?.sentinels) ? report.apply.sentinels : []
  const sentinelsOk =
    sentinels.length >= 2 &&
    sentinels.every(
      (/** @type {any} */ entry) =>
        entry?.unchanged === true &&
        typeof entry?.sha256Before === 'string' &&
        entry.sha256Before === entry.sha256After,
    )
  recordBinary(ctx, 'I3.workspace-sentinel-unchanged', sentinelsOk, {
    sentinelCount: sentinels.length,
    paths: sentinels.map((/** @type {any} */ entry) => entry.path),
    unchanged: sentinelsOk,
  })

  const envFiles = Array.isArray(report.environmentFiles) ? report.environmentFiles : []
  const envApplies = Array.isArray(report.apply?.environmentApplies)
    ? report.apply.environmentApplies
    : []
  const expectedEnvFiles = envFiles.filter(
    (/** @type {any} */ entry) => entry?.expectedParse !== false,
  )
  const postmanApplied = envApplies.some(
    (/** @type {any} */ entry) =>
      String(entry?.id ?? '').startsWith('newman-env-') && entry?.ok === true,
  )
  const brunoApplied = envApplies.some(
    (/** @type {any} */ entry) =>
      String(entry?.id ?? '').startsWith('bruno-env-') && entry?.ok === true,
  )
  const reload = report.apply?.workspaceReload ?? {}
  const envOk =
    expectedEnvFiles.length >= 10 &&
    expectedEnvFiles.every((/** @type {any} */ entry) => entry.ok === true) &&
    envApplies.length >= 10 &&
    envApplies.every((/** @type {any} */ entry) => entry?.ok === true) &&
    postmanApplied &&
    brunoApplied &&
    Number(report.counts?.appliedEnvironments) >= 10 &&
    Number(reload.environmentCount) >= 10 &&
    reload.resolvedEnvironment === 'Local' &&
    reload.resolvedHost === 'http://localhost:8081' &&
    reload.overrideHost === 'http://127.0.0.1:65535'
  recordBinary(ctx, 'I4.environment-parse-apply', envOk, {
    expectedEnvironmentFiles: expectedEnvFiles.length,
    parsedOk: expectedEnvFiles.filter((/** @type {any} */ entry) => entry.ok === true).length,
    appliedEnvironmentFiles: envApplies.length,
    appliedEnvironments: report.counts?.appliedEnvironments ?? null,
    workspaceEnvironmentCount: reload.environmentCount ?? null,
    resolvedEnvironment: reload.resolvedEnvironment ?? null,
    resolvedHost: reload.resolvedHost ?? null,
    overrideHost: reload.overrideHost ?? null,
  })
  const reimport = report.apply?.reimport ?? {}
  const reimportPlans = Array.isArray(reimport.planApplies) ? reimport.planApplies : []
  const plannedRequests = Number(report.counts?.plannedRequests ?? 0)
  const requestFilesBefore = Number(reimport.requestFilesBefore ?? -1)
  const requestFilesAfter = Number(reimport.requestFilesAfter ?? -1)
  const environmentFilesBefore = Number(reimport.environmentFilesBefore ?? -1)
  const environmentFilesAfter = Number(reimport.environmentFilesAfter ?? -1)
  const reimportOk =
    reimport.enabled === true &&
    Number(reimport.created ?? -1) === 0 &&
    Number(reimport.overwritten ?? -1) === 0 &&
    Number(reimport.skipped ?? 0) > 0 &&
    reimport.noDuplicates === true &&
    reimportPlans.length === artifacts.length &&
    reimportPlans.every(
      (/** @type {any} */ entry) =>
        entry?.ok === true &&
        Number(entry?.created ?? -1) === 0 &&
        Number(entry?.overwritten ?? -1) === 0 &&
        (entry?.errors?.length ?? 0) === 0,
    ) &&
    requestFilesAfter === plannedRequests &&
    requestFilesBefore === requestFilesAfter &&
    environmentFilesBefore === environmentFilesAfter
  recordBinary(ctx, 'I4.reimport-no-duplicates', reimportOk, {
    appliedArtifacts: artifacts.length,
    reimportPlans: reimportPlans.length,
    created: reimport.created ?? null,
    overwritten: reimport.overwritten ?? null,
    skipped: reimport.skipped ?? null,
    requestFilesBefore,
    requestFilesAfter,
    plannedRequests,
    environmentFilesBefore,
    environmentFilesAfter,
    noDuplicates: reimport.noDuplicates === true,
  })
  const reimportSentinels = Array.isArray(reimport.sentinels)
    ? reimport.sentinels
    : Array.isArray(report.apply?.sentinels)
      ? report.apply.sentinels
      : []
  const reimportSentinelsOk =
    reimport.enabled === true &&
    reimportSentinels.length >= 2 &&
    reimportSentinels.every(
      (/** @type {any} */ entry) =>
        entry?.unchanged === true &&
        typeof entry?.sha256Before === 'string' &&
        entry.sha256Before === entry.sha256After,
    )
  recordBinary(ctx, 'I4.sentinel-files-intact', reimportSentinelsOk, {
    sentinelCount: reimportSentinels.length,
    paths: reimportSentinels.map((/** @type {any} */ entry) => entry.path),
    unchangedAfterReimport: reimportSentinelsOk,
    reimportSkipped: reimport.skipped ?? null,
  })
}
