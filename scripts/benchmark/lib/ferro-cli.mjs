// @ts-check
// C1/C3/U1/U2 CLI checks: non-interactive CLI behavior, error paths, metrics.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { sha256File, sha256Text } from '../../realworld/lib/fs-util.mjs'
import { createLoopbackServer } from '../../realworld/lib/http-server.mjs'
import { createWorkspace, writeEnvironment } from '../../realworld/lib/workspace.mjs'
import {
  allocateClosedPort,
  createCliFixtureWorkspace,
  createStressFixtureServer,
  FAKE_SECRETS,
} from '../../realworld/stress/lib/fixtures.mjs'
import {
  validateErrorReportSchema,
  validateRunReportSchema,
} from '../../realworld/stress/lib/cli.mjs'
import {
  auditText,
  parseJsonText,
  recordBinary,
  recordMetric,
  recordUnverified,
  runFerro,
} from './ferro-shared.mjs'
import { median } from './measure.mjs'

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} relative
 * @param {any} body
 * @param {any} [options]
 */
async function jsonRun(ctx, relative, body, options = {}) {
  const result = await runFerro(
    ctx,
    ['run', relative, '--json', '--workspace', body.root, ...(options.args ?? [])],
    { cwd: body.cwd ?? body.root, timeoutMs: options.timeoutMs ?? 60_000 },
  )
  const parsed = parseJsonText(result.stdout)
  auditText(ctx, result.stdout, `cli ${relative}`)
  return { result, parsed, value: parsed.ok ? parsed.value : null }
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
export async function collectCliGroup(ctx) {
  const server = await createLoopbackServer({
    expectedSecretDigest: sha256Text(FAKE_SECRETS.fixtureDefault),
  })
  const stress = await createStressFixtureServer()
  const closedPort = await allocateClosedPort()
  try {
    const root = path.join(ctx.runRoot, 'cli-fixture')
    const fixture = await createCliFixtureWorkspace(root, {
      serverUrl: server.url,
      closedPort,
      oversizeUrl: stress.oversizeUrl,
    })

    // Single non-interactive request
    const single = await jsonRun(ctx, 'single/ok.ferro.json', { root })
    const singleSchema = single.value
      ? validateRunReportSchema(single.value)
      : { ok: false, errors: ['no JSON'] }
    const promptText = `${single.result.stdout}\n${single.result.stderr}`
    recordBinary(
      ctx,
      'C1.non-interactive-single-request',
      single.result.code === 0 &&
        singleSchema.ok &&
        single.value?.summary?.total === 1 &&
        single.value?.summary?.succeeded === 1 &&
        !/\b(press|enter|password|login|sign[ -]?in)\b/i.test(promptText),
      { exitCode: single.result.code, summary: single.value?.summary, schemaOk: singleSchema.ok },
    )
    recordBinary(
      ctx,
      'C1.machine-readable-output',
      single.result.code === 0 &&
        singleSchema.ok &&
        single.result.stderr.trim().length === 0 &&
        single.parsed.ok,
      { schemaErrors: singleSchema.errors?.slice(0, 4), stdoutJson: single.parsed.ok },
    )

    // Folder batch with a partial failure and deterministic ordering
    const folderOne = await jsonRun(ctx, 'folder', { root })
    const folderTwo = await jsonRun(ctx, 'folder', { root })
    const pathsOne = Array.isArray(folderOne.value?.results)
      ? folderOne.value.results.map((/** @type {any} */ item) => String(item?.path ?? ''))
      : []
    const pathsTwo = Array.isArray(folderTwo.value?.results)
      ? folderTwo.value.results.map((/** @type {any} */ item) => String(item?.path ?? ''))
      : []
    const expectedPaths = [
      'folder/a-ok.ferro.json',
      'folder/b-missing.ferro.json',
      'folder/c-ok.ferro.json',
    ]
    const folderOk =
      folderOne.result.code === 1 &&
      folderOne.value?.summary?.total === 3 &&
      folderOne.value?.summary?.succeeded === 2 &&
      folderOne.value?.summary?.failed === 1 &&
      JSON.stringify(pathsOne) === JSON.stringify(expectedPaths)
    recordBinary(ctx, 'C1.folder-batch-run', folderOk, {
      exitCode: folderOne.result.code,
      summary: folderOne.value?.summary,
      paths: pathsOne,
    })
    recordBinary(
      ctx,
      'C1.deterministic-ordering',
      folderOk &&
        folderTwo.value?.summary?.total === 3 &&
        JSON.stringify(pathsOne) === JSON.stringify(pathsTwo) &&
        folderOne.parsed.ok &&
        folderTwo.parsed.ok &&
        folderOne.result.stderr.trim().length === 0,
      { pathsOne, pathsTwo, jsonOnly: folderOne.parsed.ok && folderTwo.parsed.ok },
    )

    const failedItem = Array.isArray(folderOne.value?.results)
      ? folderOne.value.results.find((/** @type {any} */ item) => item?.ok === false)
      : null
    recordBinary(
      ctx,
      'U2.partial-batch-failure-report',
      folderOk &&
        folderOne.value?.ok === false &&
        failedItem?.error?.code === 'INVALID_INPUT' &&
        single.result.code === 0,
      {
        exitCode: folderOne.result.code,
        failedError: failedItem?.error,
        summary: folderOne.value?.summary,
      },
    )

    // Fail-fast control
    const ff = await runFerro(
      ctx,
      ['run', 'folder', '--fail-fast', '--json', '--workspace', root],
      {
        cwd: root,
        timeoutMs: 60_000,
      },
    )
    const ffValue = parseJsonText(ff.stdout)
    const ffResults =
      ffValue.ok && Array.isArray(ffValue.value?.results) ? ffValue.value.results : []
    const ffPaths = ffResults.map((/** @type {any} */ item) => String(item?.path ?? ''))
    recordBinary(
      ctx,
      'C1.parallel-or-fail-fast',
      ff.code === 1 &&
        ffValue.ok &&
        ffValue.value?.summary?.total === 2 &&
        JSON.stringify(ffPaths) === JSON.stringify(expectedPaths.slice(0, 2)),
      { exitCode: ff.code, summary: ffValue.ok ? ffValue.value?.summary : null, paths: ffPaths },
    )

    // Missing environment and exit-code separation
    const missingEnv = await jsonRun(
      ctx,
      'single/ok.ferro.json',
      { root },
      { args: ['--env', 'no-such-env'] },
    )
    const errSchema = missingEnv.value
      ? validateErrorReportSchema(missingEnv.value)
      : { ok: false, errors: ['no JSON'] }
    const distinctCodes =
      single.result.code === 0 && folderOne.result.code === 1 && missingEnv.result.code === 2
    const readme = await readFile(path.join(ctx.repoRoot, 'README.md'), 'utf8').catch(() => '')
    recordBinary(
      ctx,
      'C1.distinct-exit-codes',
      distinctCodes &&
        /exit codes/i.test(readme) &&
        /`0`/.test(readme) &&
        /`1`/.test(readme) &&
        /`2`/.test(readme),
      {
        success: single.result.code,
        requestFailure: folderOne.result.code,
        setupError: missingEnv.result.code,
      },
    )
    recordBinary(
      ctx,
      'U2.missing-env-error',
      missingEnv.result.code === 2 &&
        errSchema.ok &&
        missingEnv.value?.error?.code === 'NOT_FOUND' &&
        /environment|no-such-env/i.test(JSON.stringify(missingEnv.value?.error ?? {})),
      { exitCode: missingEnv.result.code, error: missingEnv.value?.error, schemaOk: errSchema.ok },
    )

    // Timeout and connection-refused errors
    const timeout = await jsonRun(ctx, 'single/timeout.ferro.json', { root }, { timeoutMs: 30_000 })
    const timeoutItem = Array.isArray(timeout.value?.results) ? timeout.value.results[0] : null
    recordBinary(
      ctx,
      'U2.timeout-error',
      timeout.result.code === 1 &&
        timeout.value?.summary?.failed === 1 &&
        timeoutItem?.error?.code === 'TIMEOUT' &&
        timeoutItem?.error?.message === 'Request timed out' &&
        !timeout.result.timedOut,
      {
        exitCode: timeout.result.code,
        error: timeoutItem?.error,
        durationMs: timeout.result.durationMs,
      },
    )
    const refused = await jsonRun(ctx, 'single/connect.ferro.json', { root }, { timeoutMs: 30_000 })
    const refusedItem = Array.isArray(refused.value?.results) ? refused.value.results[0] : null
    recordBinary(
      ctx,
      'U2.connection-refused-error',
      refused.result.code === 1 &&
        refused.value?.summary?.failed === 1 &&
        typeof refusedItem?.error?.code === 'string' &&
        typeof refusedItem?.error?.message === 'string' &&
        refusedItem.error.message.length > 0 &&
        !refused.result.timedOut,
      { exitCode: refused.result.code, error: refusedItem?.error },
    )

    // Malformed workspace marker
    const badRoot = path.join(ctx.runRoot, 'cli-bad-workspace')
    await mkdir(path.join(badRoot, '.ferroapi'), { recursive: true })
    const badMarker = path.join(badRoot, '.ferroapi', 'workspace.json')
    const badRequest = path.join(badRoot, 'req.ferro.json')
    await writeFile(badMarker, '{ not valid json', 'utf8')
    await writeFile(
      badRequest,
      JSON.stringify({ version: 1, method: 'GET', url: 'http://127.0.0.1:1/x' }),
      'utf8',
    )
    const markerBefore = await sha256File(badMarker)
    const requestBefore = await sha256File(badRequest)
    const bad = await runFerro(ctx, ['run', 'req.ferro.json', '--json', '--workspace', badRoot], {
      cwd: badRoot,
      timeoutMs: 30_000,
    })
    const badText = `${bad.stdout}\n${bad.stderr}`
    recordBinary(
      ctx,
      'U2.malformed-workspace-rejected',
      bad.code === 2 &&
        /workspace|invalid|parse|json/i.test(badText) &&
        (await sha256File(badMarker)) === markerBefore &&
        (await sha256File(badRequest)) === requestBefore,
      { exitCode: bad.code, message: badText.trim().slice(0, 300), filesUnchanged: true },
    )

    // Repeated batch stability
    /** @type {number[]} */
    const repeatCodes = []
    for (let index = 0; index < 3; index += 1) {
      const run = await jsonRun(ctx, 'single/ok.ferro.json', { root })
      repeatCodes.push(run.result.code ?? -1)
    }
    recordBinary(
      ctx,
      'U2.repeated-batch-no-failures',
      repeatCodes.every((code) => code === 0) &&
        repeatCodes.length === 3 &&
        folderOne.value?.summary?.succeeded === 2 &&
        folderTwo.value?.summary?.succeeded === 2,
      {
        singleCodes: repeatCodes,
        folderSucceeded: [folderOne.value?.summary?.succeeded, folderTwo.value?.summary?.succeeded],
      },
    )

    // CLI help/version/workspace docs
    const version = await runFerro(ctx, ['--version'], { cwd: ctx.repoRoot, timeoutMs: 15_000 })
    const rootHelp = await runFerro(ctx, ['--help'], { cwd: ctx.repoRoot, timeoutMs: 15_000 })
    const runHelp = await runFerro(ctx, ['run', '--help'], { cwd: ctx.repoRoot, timeoutMs: 15_000 })
    const importHelp = await runFerro(ctx, ['import', '--help'], {
      cwd: ctx.repoRoot,
      timeoutMs: 15_000,
    })
    recordBinary(
      ctx,
      'C1.docs-install-version-help-workspace',
      version.code === 0 &&
        /ferro\s+\d+\.\d+\.\d+/.test(version.stdout) &&
        rootHelp.code === 0 &&
        /\brun\b/.test(rootHelp.stdout) &&
        /\bmcp\b/.test(rootHelp.stdout) &&
        runHelp.code === 0 &&
        /--workspace/.test(runHelp.stdout) &&
        /--env/.test(runHelp.stdout) &&
        /--json/.test(runHelp.stdout) &&
        /--fail-fast/.test(runHelp.stdout) &&
        /--workspace/.test(readme) &&
        /--version/.test(readme),
      { version: version.stdout.trim(), rootHelpExit: rootHelp.code, runHelpExit: runHelp.code },
    )
    recordBinary(
      ctx,
      'C3.cli-import-export',
      false,
      `CLI exposes only run and mcp; import/export subcommands are absent (ferro import --help exit ${importHelp.code}).`,
    )
    recordBinary(
      ctx,
      'C3.cli-help-schema-introspection',
      false,
      'CLI help documents run and mcp only; no CLI import/export commands or schema introspection exist.',
    )
    const automationDocs =
      /ferro\s+mcp/.test(readme) &&
      /ferro\.exe\s+run/.test(readme) &&
      /--json/.test(readme) &&
      (await readFile(path.join(ctx.repoRoot, 'docs', 'mcp-contract.md'), 'utf8').catch(() => ''))
        .length > 100
    recordBinary(
      ctx,
      'C3.agent-automation-docs',
      automationDocs,
      'README and docs/mcp-contract.md document CLI JSON and MCP stdio automation commands.',
      { evidenceLabel: 'docs-verified', evidenceRef: 'README.md; docs/mcp-contract.md' },
    )

    await measureCliPerformance(ctx, fixture.root)
  } finally {
    await server.close()
    await stress.close()
  }
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 * @param {string} root
 */
async function measureCliPerformance(ctx, root) {
  /** @type {number[]} */
  const samples = []
  for (let index = 0; index < 10; index += 1) {
    const run = await runFerro(
      ctx,
      ['run', 'single/ok.ferro.json', '--json', '--workspace', root],
      {
        cwd: root,
        timeoutMs: 60_000,
      },
    )
    if (run.code !== 0) {
      samples.push(Number.NaN)
    } else {
      samples.push(run.durationMs)
    }
  }
  const finite = samples.filter((value) => Number.isFinite(value))
  const medianMs = median(samples)
  const medianSeconds = finite.length === 10 && medianMs !== null ? medianMs / 1000 : 999
  recordMetric(ctx, 'U1.cold-cli-single-request', medianSeconds, {
    samplesMs: samples,
    medianMs,
    runs: 10,
    loopback: true,
  })

  const batchRoot = path.join(ctx.runRoot, 'cli-batch-100')
  await createWorkspace(batchRoot, {
    name: 'FerroAPI benchmark batch 100',
    defaultEnvironment: 'default',
  })
  const server = await createLoopbackServer()
  try {
    await writeEnvironment(batchRoot, 'default', {
      values: [{ key: 'base_url', value: server.url }],
      secrets: [],
    })
    await mkdir(path.join(batchRoot, 'batch'), { recursive: true })
    for (let index = 0; index < 100; index += 1) {
      const name = `req-${String(index).padStart(3, '0')}.ferro.json`
      await writeFile(
        path.join(batchRoot, 'batch', name),
        JSON.stringify({ version: 1, method: 'GET', url: '{{base_url}}/json' }),
        'utf8',
      )
    }
    const batch = await runFerro(ctx, ['run', 'batch', '--json', '--workspace', batchRoot], {
      cwd: batchRoot,
      timeoutMs: 120_000,
    })
    const parsed = parseJsonText(batch.stdout)
    const ok =
      batch.code === 0 &&
      parsed.ok &&
      parsed.value?.summary?.total === 100 &&
      parsed.value?.summary?.succeeded === 100
    recordMetric(ctx, 'U1.batch-100-loopback', ok ? batch.durationMs / 1000 : 999, {
      exitCode: batch.code,
      summary: parsed.ok ? parsed.value?.summary : null,
      requests: 100,
    })
    ctx.artifacts.push({ kind: 'batch-100-workspace', root: batchRoot })
  } finally {
    await server.close()
  }
  void recordUnverified
}
