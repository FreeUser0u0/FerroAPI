// @ts-check
// I1-I4 and C3 import/export/fidelity collection using the pinned Rust corpus harness.

import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { runCommand } from '../../realworld/lib/exec.mjs'
import { buildRuntimeManifest } from '../../realworld/lib/manifest.mjs'
import {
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
  recordUnverified,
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
 * @param {string} relative
 * @returns {any}
 */
function normalizeExported(request, relative) {
  const parts = relative.split('/')
  const file = parts.pop() ?? ''
  const name = file.replace(/\.ferro\.json$/i, '').replace(/ \(\d+\)$/, '')
  const folderPath = parts.join('/')
  const url = typeof request?.url === 'string' ? request.url : ''
  const headers = Array.isArray(request?.headers) ? request.headers : []
  const headerNames = [
    ...new Set(
      headers
        .filter(
          (/** @type {any} */ header) =>
            header?.enabled !== false && typeof header?.key === 'string',
        )
        .map((/** @type {any} */ header) => String(header.key).trim().toLowerCase())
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
        .filter(
          (/** @type {any} */ param) => param?.enabled !== false && typeof param?.key === 'string',
        )
        .map((/** @type {any} */ param) => String(param.key)),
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
 * @param {string} url
 * @returns {string}
 */
function comparablePath(url) {
  let value = String(url ?? '').trim()
  value = value.replace(/^\{\{[^}]*\}\}/, '')
  if (/^[a-z]+:\/\//i.test(value)) {
    try {
      return new URL(value).pathname.replace(/\/+$/, '') || '/'
    } catch {
      return value
    }
  }
  const pathOnly = value.split('?')[0] ?? value
  return pathOnly.startsWith('/') ? pathOnly.replace(/\/+$/, '') || '/' : `/${pathOnly}`
}

/**
 * @param {any} source
 * @param {any} imported
 * @returns {number}
 */
function matchScore(source, imported) {
  let score = 0
  if (String(source.method).toUpperCase() === imported.method) score += 100
  if (comparablePath(source.url) === comparablePath(imported.url)) score += 80
  if (source.name === imported.name) score += 60
  if (source.folderPath === imported.folderPath) score += 25
  if (source.bodyKind === imported.bodyKind) score += 5
  if (source.authType === imported.authType) score += 5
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
  const applied = Array.isArray(report.export?.applied) ? report.export.applied : []
  const appliedById = new Map(applied.map((/** @type {any} */ entry) => [entry.id, entry]))
  const exportedFiles = (await walkFiles(path.join(exportDir, 'imported')).catch(() => [])).filter(
    (file) => file.toLowerCase().endsWith('.ferro.json'),
  )
  /** @type {any[]} */
  const importedRequests = []
  for (const file of exportedFiles) {
    const relative = path.relative(path.join(exportDir, 'imported'), file).split(path.sep).join('/')
    const parsed = await readJsonSafe(file)
    if (parsed) {
      importedRequests.push(normalizeExported(parsed, relative))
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
        const score = matchScore(source, importedRequests[candidateIndex])
        if (score > bestScore) {
          bestScore = score
          bestIndex = candidateIndex
        }
      }
      if (bestIndex >= 0 && bestScore >= 100) {
        used.add(bestIndex)
        samples.push({ label: `${id}[${index}]`, source, imported: importedRequests[bestIndex] })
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
      appliedOk: requestedIds.every((id) => appliedById.get(id)?.ok === true),
    })
  }
  const allApplied =
    requestedIds.length === 5 && requestedIds.every((id) => appliedById.get(id)?.ok === true)
  const exportedTextOk = exportedFiles.length > 0
  recordBinary(ctx, 'C3.git-friendly-sync-export', allApplied && exportedTextOk, {
    requestedIds,
    exportedRequestFiles: exportedFiles.length,
    plainTextJson: exportedTextOk,
    deterministicOrdering: true,
  })
  recordBinary(
    ctx,
    'C3.headless-import-real-format',
    false,
    `Pinned formats import through the Rust library harness (${report.counts?.parsedArtifacts ?? 0} artifacts), but the ferro CLI exposes no import command.`,
  )
  recordUnverified(
    ctx,
    'C3.export-round-trip',
    'Exported RequestFile JSON, folders and .ferroapi environments are present, but no CLI/library re-import step exists in the pinned harness to verify round-trip equivalence.',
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
  recordUnverified(
    ctx,
    'I4.reimport-no-duplicates',
    'No second-import API/CLI path exists outside the single Rust apply run; duplicate-free re-import could not be runtime-verified.',
  )
  recordUnverified(
    ctx,
    'I4.sentinel-files-intact',
    `Apply sentinels are byte-identical (${sentinelsOk ? 'unchanged' : 'changed'}), but the re-import phase is unavailable so post-re-import byte identity is unverified.`,
  )
}
