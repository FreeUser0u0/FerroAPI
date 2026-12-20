// @ts-check
// Pinned corpus manifest loading, validation and runtime path resolution.

import path from 'node:path'

import { fileInfo, pathExists, readJsonFile, safeJoin } from './fs-util.mjs'

/** Repository-relative path of the checked-in pinned manifest. */
export const MANIFEST_RELATIVE_PATH = 'scripts/realworld/corpus/manifest.json'

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function manifestPath(repoRoot) {
  return path.join(repoRoot, MANIFEST_RELATIVE_PATH)
}

/**
 * Load and validate the pinned manifest from the FerroAPI repository.
 * @param {string} repoRoot
 * @returns {Promise<any>}
 */
export async function loadManifest(repoRoot) {
  const filePath = manifestPath(repoRoot)
  const manifest = await readJsonFile(filePath)
  validateManifestShape(manifest, filePath)
  return manifest
}

/**
 * @param {any} manifest
 * @param {string} filePath
 */
export function validateManifestShape(manifest, filePath) {
  if (manifest === null || typeof manifest !== 'object') {
    throw new Error(`Manifest ${filePath} must be a JSON object`)
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Manifest ${filePath} has unsupported schemaVersion ${manifest.schemaVersion}`)
  }
  const minimums = manifest.minimums
  if (minimums === null || typeof minimums !== 'object') {
    throw new Error(`Manifest ${filePath} is missing minimums`)
  }
  for (const key of [
    'repositories',
    'importableArtifacts',
    'importFormats',
    'plannedRequests',
    'environmentFiles',
    'environmentFilesParseable',
    'graphqlPayloads',
  ]) {
    if (!Number.isInteger(minimums[key]) || minimums[key] < 0) {
      throw new Error(`Manifest minimums.${key} must be a non-negative integer`)
    }
  }
  const rejection = manifest.rejectionProbe
  if (rejection === null || typeof rejection !== 'object') {
    throw new Error(`Manifest ${filePath} is missing rejectionProbe`)
  }
  if (rejection.maxImportBytes !== 20 * 1024 * 1024) {
    throw new Error(`Manifest rejectionProbe.maxImportBytes must be 20 MiB`)
  }
  if (rejection.oversizedBytes !== rejection.maxImportBytes + 1) {
    throw new Error(`Manifest rejectionProbe.oversizedBytes must be maxImportBytes + 1`)
  }

  for (const key of [
    'repositories',
    'artifacts',
    'environmentFiles',
    'graphqlSchemas',
    'graphqlPayloads',
  ]) {
    if (!Array.isArray(manifest[key])) {
      throw new Error(`Manifest ${filePath} is missing the ${key} array`)
    }
  }
  const repositories = /** @type {any[]} */ (manifest.repositories)
  const artifacts = /** @type {any[]} */ (manifest.artifacts)
  const environmentFiles = /** @type {any[]} */ (manifest.environmentFiles)
  const graphqlSchemas = /** @type {any[]} */ (manifest.graphqlSchemas)
  const graphqlPayloads = /** @type {any[]} */ (manifest.graphqlPayloads)
  if (repositories.length < minimums.repositories) {
    throw new Error(
      `Manifest has ${repositories.length} repositories; minimum is ${minimums.repositories}`,
    )
  }
  if (artifacts.length < minimums.importableArtifacts) {
    throw new Error(
      `Manifest has ${artifacts.length} artifacts; minimum is ${minimums.importableArtifacts}`,
    )
  }
  const formats = new Set(artifacts.map((artifact) => artifact.format))
  if (formats.size < minimums.importFormats) {
    throw new Error(
      `Manifest has ${formats.size} artifact formats; minimum is ${minimums.importFormats}`,
    )
  }
  if (environmentFiles.length < minimums.environmentFiles) {
    throw new Error(
      `Manifest has ${environmentFiles.length} environment files; minimum is ${minimums.environmentFiles}`,
    )
  }
  const parseable = environmentFiles.filter((entry) => entry.expectParse === true).length
  if (parseable < minimums.environmentFilesParseable) {
    throw new Error(
      `Manifest has ${parseable} parseable environment files; minimum is ${minimums.environmentFilesParseable}`,
    )
  }
  if (graphqlPayloads.length < minimums.graphqlPayloads) {
    throw new Error(
      `Manifest has ${graphqlPayloads.length} GraphQL payloads; minimum is ${minimums.graphqlPayloads}`,
    )
  }

  const repositorySlugs = new Set()
  for (const repo of repositories) {
    if (typeof repo.slug !== 'string' || repo.slug.length === 0) {
      throw new Error(`Manifest repository is missing slug`)
    }
    if (repositorySlugs.has(repo.slug)) {
      throw new Error(`Duplicate manifest repository slug ${repo.slug}`)
    }
    repositorySlugs.add(repo.slug)
    if (!/^[0-9a-f]{40}$/.test(String(repo.commit))) {
      throw new Error(`Manifest repository ${repo.slug} has a non-pinned commit`)
    }
    if (typeof repo.license !== 'string' || repo.license.trim().length === 0) {
      throw new Error(`Manifest repository ${repo.slug} is missing a license`)
    }
    if (!Array.isArray(repo.files) || repo.files.length === 0) {
      throw new Error(`Manifest repository ${repo.slug} has no files`)
    }
    const files = /** @type {any[]} */ (repo.files)
    if (!files.some((file) => file.path === repo.licenseFile)) {
      throw new Error(
        `Manifest repository ${repo.slug} license file ${repo.licenseFile} is not pinned`,
      )
    }
    for (const file of files) {
      if (typeof file.path !== 'string' || file.path.length === 0) {
        throw new Error(`Manifest repository ${repo.slug} has a file without a path`)
      }
      if (!/^[0-9a-f]{64}$/.test(String(file.sha256))) {
        throw new Error(`Manifest file ${repo.slug}/${file.path} has an invalid sha256`)
      }
      if (!Number.isInteger(file.size) || file.size < 0) {
        throw new Error(`Manifest file ${repo.slug}/${file.path} has an invalid size`)
      }
    }
  }

  const artifactIds = new Set()
  for (const artifact of artifacts) {
    if (
      typeof artifact.id !== 'string' ||
      artifact.id.length === 0 ||
      artifactIds.has(artifact.id)
    ) {
      throw new Error(`Manifest artifact has a missing or duplicate id: ${artifact.id}`)
    }
    artifactIds.add(artifact.id)
    if (!repositorySlugs.has(artifact.repoSlug)) {
      throw new Error(
        `Manifest artifact ${artifact.id} references unknown repo ${artifact.repoSlug}`,
      )
    }
    if (typeof artifact.path !== 'string' || artifact.path.length === 0) {
      throw new Error(`Manifest artifact ${artifact.id} has no path`)
    }
    if (typeof artifact.expectedImportFormat !== 'string') {
      throw new Error(`Manifest artifact ${artifact.id} has no expectedImportFormat`)
    }
    if (typeof artifact.directory !== 'boolean') {
      throw new Error(`Manifest artifact ${artifact.id} has no directory flag`)
    }
  }

  const environmentIds = new Set()
  for (const entry of environmentFiles) {
    if (typeof entry.id !== 'string' || entry.id.length === 0 || environmentIds.has(entry.id)) {
      throw new Error(`Manifest environment file has a missing or duplicate id: ${entry.id}`)
    }
    environmentIds.add(entry.id)
    if (!repositorySlugs.has(entry.repoSlug)) {
      throw new Error(
        `Manifest environment file ${entry.id} references unknown repo ${entry.repoSlug}`,
      )
    }
    if (typeof entry.expectParse !== 'boolean') {
      throw new Error(`Manifest environment file ${entry.id} has no expectParse flag`)
    }
  }

  if (graphqlSchemas.length === 0) {
    throw new Error(`Manifest ${filePath} has no GraphQL schema material`)
  }
  const schemaIds = new Set(graphqlSchemas.map((schema) => schema.id))
  for (const payload of graphqlPayloads) {
    if (typeof payload.file !== 'string' || typeof payload.schemaId !== 'string') {
      throw new Error(`Manifest GraphQL payload has a missing file or schemaId`)
    }
    if (!schemaIds.has(payload.schemaId)) {
      throw new Error(
        `Manifest GraphQL payload ${payload.file} references unknown schema ${payload.schemaId}`,
      )
    }
    if (payload.variables === null || typeof payload.variables !== 'object') {
      throw new Error(`Manifest GraphQL payload ${payload.file} has no variables object`)
    }
    if (typeof payload.operationName !== 'string') {
      throw new Error(`Manifest GraphQL payload ${payload.file} has no operationName`)
    }
  }

  if (manifest.generated === null || typeof manifest.generated !== 'object') {
    throw new Error(`Manifest ${filePath} is missing generated fixtures`)
  }
  for (const key of ['graphqlRequests', 'httpRequests', 'fixtures']) {
    if (!Array.isArray(manifest.generated[key])) {
      throw new Error(`Manifest generated.${key} must be an array`)
    }
  }
}

/**
 * Resolve the corpus folder and refuse to store third-party files in the repo.
 * @param {any} manifest
 * @param {string} repoRoot
 * @param {string | null} override
 * @returns {string}
 */
export function resolveCorpusRoot(manifest, repoRoot, override = null) {
  const configured = override ?? manifest.defaultCorpusRoot
  const corpusRoot = path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(repoRoot, configured)
  const resolvedRepoRoot = path.resolve(repoRoot)
  if (corpusRoot === resolvedRepoRoot || corpusRoot.startsWith(`${resolvedRepoRoot}${path.sep}`)) {
    throw new Error(`Corpus root must be outside the FerroAPI repository: ${corpusRoot}`)
  }
  return corpusRoot
}

/**
 * Resolve the checked-in generated fixture root.
 * @param {string} repoRoot
 * @param {any} manifest
 * @returns {string}
 */
export function resolveGeneratedRoot(repoRoot, manifest) {
  return safeJoin(repoRoot, manifest.generatedRoot)
}

/**
 * Verify every pinned repository file and generated fixture on disk.
 * @param {{ manifest: any, repoRoot: string, corpusRoot: string }} input
 * @returns {Promise<{
 *   corpusRoot: string,
 *   generatedRoot: string,
 *   repositoryCount: number,
 *   repositoryFiles: number,
 *   repositoryBytes: number,
 *   generatedFiles: number,
 *   generatedBytes: number,
 * }>}
 */
export async function verifyCorpus({ manifest, repoRoot, corpusRoot }) {
  const generatedRoot = resolveGeneratedRoot(repoRoot, manifest)
  /** @type {string[]} */
  const issues = []
  let repositoryFiles = 0
  let repositoryBytes = 0

  for (const repo of manifest.repositories) {
    const repoDir = safeJoin(corpusRoot, repo.slug)
    if (!(await pathExists(repoDir))) {
      issues.push(`${repo.slug}: repository folder is missing at ${repoDir}`)
      continue
    }
    for (const file of repo.files) {
      const absolute = safeJoin(repoDir, file.path)
      const info = await verifyPinnedFile(absolute, file, `${repo.slug}/${file.path}`, issues)
      if (info !== null) {
        repositoryFiles += 1
        repositoryBytes += info.size
      }
    }
  }

  let generatedFiles = 0
  let generatedBytes = 0
  for (const entries of [
    manifest.generated.graphqlRequests,
    manifest.generated.httpRequests,
    manifest.generated.fixtures,
  ]) {
    for (const entry of entries) {
      const absolute = safeJoin(generatedRoot, entry.file)
      const info = await verifyPinnedFile(absolute, entry, `generated/${entry.file}`, issues)
      if (info !== null) {
        generatedFiles += 1
        generatedBytes += info.size
      }
    }
  }

  if (issues.length > 0) {
    throw new Error(
      `Corpus verification failed with ${issues.length} issue(s):\n${issues
        .map((issue) => `- ${issue}`)
        .join('\n')}`,
    )
  }

  return {
    corpusRoot,
    generatedRoot,
    repositoryCount: manifest.repositories.length,
    repositoryFiles,
    repositoryBytes,
    generatedFiles,
    generatedBytes,
  }
}

/**
 * Build the runtime manifest consumed by the ignored Rust integration test.
 * @param {{
 *   manifest: any,
 *   repoRoot: string,
 *   corpusRoot: string,
 *   runs: number,
 * }} input
 * @returns {any}
 */
export function buildRuntimeManifest({ manifest, repoRoot, corpusRoot, runs }) {
  const generatedRoot = resolveGeneratedRoot(repoRoot, manifest)
  const inputRepositories = /** @type {any[]} */ (manifest.repositories)
  const inputArtifacts = /** @type {any[]} */ (manifest.artifacts)
  const inputEnvironmentFiles = /** @type {any[]} */ (manifest.environmentFiles)
  const inputSchemas = /** @type {any[]} */ (manifest.graphqlSchemas)
  const inputPayloads = /** @type {any[]} */ (manifest.graphqlPayloads)
  const repoBySlug = new Map(inputRepositories.map((repo) => [repo.slug, repo]))
  const schemaById = new Map(inputSchemas.map((schema) => [schema.id, schema]))

  const repositories = inputRepositories.map((repo) => {
    const repoDir = safeJoin(corpusRoot, repo.slug)
    const files = /** @type {any[]} */ (repo.files)
    return {
      slug: repo.slug,
      repo: repo.repo,
      url: repo.url,
      ref: repo.ref,
      commit: repo.commit,
      license: repo.license,
      licenseFile: repo.licenseFile,
      files: files.map((file) => ({
        ...file,
        absolutePath: safeJoin(repoDir, file.path),
      })),
    }
  })

  const artifacts = inputArtifacts.map((artifact) => {
    const repo = repoBySlug.get(artifact.repoSlug)
    if (!repo) {
      throw new Error(`Artifact ${artifact.id} references unknown repo ${artifact.repoSlug}`)
    }
    return {
      ...artifact,
      absolutePath: safeJoin(safeJoin(corpusRoot, repo.slug), artifact.path),
    }
  })

  const environmentFiles = inputEnvironmentFiles.map((entry) => {
    const repo = repoBySlug.get(entry.repoSlug)
    if (!repo) {
      throw new Error(`Environment file ${entry.id} references unknown repo ${entry.repoSlug}`)
    }
    return {
      ...entry,
      absolutePath: safeJoin(safeJoin(corpusRoot, repo.slug), entry.path),
    }
  })

  const graphqlSchemas = inputSchemas.map((schema) => {
    const repo = repoBySlug.get(schema.repoSlug)
    if (!repo) {
      throw new Error(`GraphQL schema ${schema.id} references unknown repo ${schema.repoSlug}`)
    }
    return {
      ...schema,
      absolutePath: safeJoin(safeJoin(corpusRoot, repo.slug), schema.path),
    }
  })

  const graphqlPayloads = inputPayloads.map((payload) => {
    const schema = schemaById.get(payload.schemaId)
    if (!schema) {
      throw new Error(
        `GraphQL payload ${payload.file} references unknown schema ${payload.schemaId}`,
      )
    }
    const schemaRepo = repoBySlug.get(schema.repoSlug)
    if (!schemaRepo) {
      throw new Error(`GraphQL schema ${schema.id} references unknown repo ${schema.repoSlug}`)
    }
    return {
      ...payload,
      absolutePath: safeJoin(generatedRoot, payload.file),
      schemaAbsolutePath: safeJoin(safeJoin(corpusRoot, schemaRepo.slug), schema.path),
    }
  })

  return {
    schemaVersion: 1,
    name: manifest.name,
    runs,
    corpusRoot,
    generatedRoot,
    minimums: manifest.minimums,
    rejectionProbe: manifest.rejectionProbe,
    repositories,
    artifacts,
    environmentFiles,
    graphqlSchemas,
    graphqlPayloads,
  }
}

/**
 * @param {string} absolute
 * @param {{ size: number, sha256: string }} expected
 * @param {string} label
 * @param {string[]} issues
 * @returns {Promise<{ size: number, sha256: string } | null>}
 */
async function verifyPinnedFile(absolute, expected, label, issues) {
  if (!(await pathExists(absolute))) {
    issues.push(`${label}: missing at ${absolute}`)
    return null
  }
  let info
  try {
    info = await fileInfo(absolute)
  } catch (error) {
    issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
  if (info.size !== expected.size) {
    issues.push(`${label}: size ${info.size} does not match pinned ${expected.size}`)
  }
  if (info.sha256 !== expected.sha256) {
    issues.push(`${label}: SHA-256 does not match the pinned manifest`)
  }
  return info
}
