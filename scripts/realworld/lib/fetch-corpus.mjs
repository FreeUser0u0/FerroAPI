#!/usr/bin/env node
// @ts-check
// Download and verify the pinned third-party corpus from raw GitHub commits.
// Only data files listed in the manifest are fetched; repository code is never
// cloned or executed.

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { mkdir, writeFile } from 'node:fs/promises'

import { fileInfo, pathExists, safeJoin, sha256Buffer } from './fs-util.mjs'
import { loadManifest, manifestPath, resolveCorpusRoot, verifyCorpus } from './manifest.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/**
 * @typedef {Object} Options
 * @property {string | null} corpusRoot
 * @property {boolean} check
 * @property {boolean} force
 * @property {boolean} help
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
  /** @type {Options} */
  const options = { corpusRoot: null, check: false, force: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--check') {
      options.check = true
    } else if (arg === '--force') {
      options.force = true
    } else if (arg === '--corpus') {
      options.corpusRoot = requireValue(argv, ++index, '--corpus')
    } else if (arg.startsWith('--corpus=')) {
      options.corpusRoot = arg.slice('--corpus='.length)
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

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/realworld/lib/fetch-corpus.mjs [options]',
      '',
      'Options:',
      '  --corpus <dir>  Corpus root (default: manifest.defaultCorpusRoot)',
      '  --check         Verify local files against pinned sizes and SHA-256 only',
      '  --force         Re-download files even when the local copy matches',
      '  --help, -h      Show this help',
      '',
    ].join('\n'),
  )
}

/**
 * Build the raw GitHub URL for a pinned commit and repository-relative path.
 * @param {{ repo: string, commit: string }} repo
 * @param {string} relativePath
 * @returns {string}
 */
function rawFileUrl(repo, relativePath) {
  const encodedPath = relativePath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  return `https://raw.githubusercontent.com/${repo.repo}/${repo.commit}/${encodedPath}`
}

/**
 * Validate a downloaded buffer against the manifest before writing it.
 * @param {{ size: number, sha256: string }} expected
 * @param {Buffer} body
 * @param {string} label
 */
function assertPinnedBytes(expected, body, label) {
  if (body.length !== expected.size) {
    throw new Error(
      `Downloaded size for ${label} is ${body.length} bytes; manifest expects ${expected.size}`,
    )
  }
  const digest = sha256Buffer(body)
  if (digest !== expected.sha256) {
    throw new Error(`Downloaded SHA-256 for ${label} does not match the pinned manifest`)
  }
}

/**
 * @param {any} manifest
 * @param {string} corpusRoot
 * @param {boolean} force
 * @returns {Promise<{
 *   downloaded: number,
 *   skipped: number,
 *   bytesDownloaded: number,
 *   failures: Array<{ label: string, message: string }>,
 * }>}
 */
async function downloadCorpus(manifest, corpusRoot, force) {
  let downloaded = 0
  let skipped = 0
  let bytesDownloaded = 0
  /** @type {Array<{ label: string, message: string }>} */
  const failures = []

  for (const repo of manifest.repositories) {
    const repoDir = safeJoin(corpusRoot, repo.slug)
    for (const file of repo.files) {
      const label = `${repo.slug}/${file.path}`
      const target = safeJoin(repoDir, file.path)
      if (!force && (await pathExists(target))) {
        try {
          const existing = await fileInfo(target)
          if (existing.size === file.size && existing.sha256 === file.sha256) {
            skipped += 1
            continue
          }
        } catch {
          // Fall through and replace an unreadable or changed local file.
        }
      }

      try {
        const url = rawFileUrl(repo, file.path)
        const response = await fetch(url, {
          headers: { 'user-agent': 'ferroapi-realworld-corpus-fetcher' },
          redirect: 'follow',
        })
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} fetching ${url}`)
        }
        const body = Buffer.from(await response.arrayBuffer())
        assertPinnedBytes(file, body, label)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, body)
        downloaded += 1
        bytesDownloaded += body.length
      } catch (error) {
        failures.push({
          label,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  return { downloaded, skipped, bytesDownloaded, failures }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return 0
  }

  const manifest = await loadManifest(repoRoot)
  const corpusRoot = resolveCorpusRoot(manifest, repoRoot, options.corpusRoot)
  const base = {
    schemaVersion: 1,
    kind: 'ferroapi-realworld-fetch-corpus',
    manifestPath: manifestPath(repoRoot),
    defaultCorpusRoot: manifest.defaultCorpusRoot,
    corpusRoot,
  }

  if (options.check) {
    const verification = await verifyCorpus({ manifest, repoRoot, corpusRoot })
    const result = { ...base, ok: true, mode: 'check', verification }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }

  await mkdir(corpusRoot, { recursive: true })
  const download = await downloadCorpus(manifest, corpusRoot, options.force)
  if (download.failures.length > 0) {
    process.stdout.write(
      `${JSON.stringify({ ...base, ok: false, mode: 'download', ...download }, null, 2)}\n`,
    )
    return 1
  }
  const verification = await verifyCorpus({ manifest, repoRoot, corpusRoot })
  const result = { ...base, ok: true, mode: 'download', ...download, verification }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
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
          kind: 'ferroapi-realworld-fetch-corpus',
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
