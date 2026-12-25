// @ts-check
// CLI and MCP integration checks against the real ferro.exe binary.

import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { readJsonFile, safeJoin, writeJsonFile } from '../../realworld/lib/fs-util.mjs'
import { createWorkspace, writeEnvironment } from '../../realworld/lib/workspace.mjs'
import { formatCommand, runFerro } from './exec.mjs'
import {
  createRunRoot,
  diffTrees,
  listRelativeFiles,
  removeRunRoot,
  snapshotTree,
  writeText,
} from './fs-tree.mjs'
import { spawnMcp } from './mcp-client.mjs'
import { Checker, truncate } from './report.mjs'
import { BINARY_SECRET, COOKIE_SECRET, createQaServer } from './qa-server.mjs'

const FAKE_CLI_SECRET = 'qa-cli-secret-5d2f9a'
const FAKE_LITERAL_QUERY = 'qa-literal-query-secret-71be'
const FAKE_LITERAL_HEADER = 'qa-literal-header-secret-3e8c'
const FAKE_MCP_SECRET = 'qa-mcp-secret-9c7e1b'

/**
 * @param {Checker} checker
 * @param {string} text
 * @param {string[]} secrets
 * @param {string} label
 */
function assertNoSecrets(checker, text, secrets, label) {
  for (const secret of secrets) {
    checker.check(!text.includes(secret), `${label} must not contain secret value "${secret}"`)
  }
}

/**
 * @param {Checker} checker
 * @param {string} text
 * @param {string} label
 */
function parseJson(checker, text, label) {
  try {
    return JSON.parse(text)
  } catch (error) {
    checker.check(
      false,
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
    return null
  }
}

/**
 * @param {import('./report.mjs').QaReport} report
 * @param {unknown} result
 * @param {string} label
 */
function resultText(result) {
  if (typeof result !== 'object' || result === null) {
    return ''
  }
  const record = /** @type {Record<string, any>} */ (result)
  return truncate(
    `${record.code ?? ''} ${record.stdout ?? ''}\n${record.stderr ?? ''}`.trim(),
    8000,
  )
}

/**
 * @param {string} root
 * @param {string} name
 * @param {string} [defaultEnvironment]
 */
async function baseWorkspace(root, name, defaultEnvironment) {
  await createWorkspace(root, { name, ...(defaultEnvironment ? { defaultEnvironment } : {}) })
}

/**
 * @param {{ repo: string, ferroExe: string, packageVersion: string }} ctx
 * @param {import('./report.mjs').QaReport} report
 * @param {(id: string, title: string, fn: () => Promise<void>) => Promise<void>} runStep
 */
export async function runCliChecks(ctx, report, runStep) {
  const { ferroExe, repo, packageVersion } = ctx
  const commandText = (args) => formatCommand(ferroExe, args)

  // 1. Help, deterministic schema, usage errors.
  await runStep('cli.help-schema', 'CLI help, schema document and usage errors', async () => {
    const checker = new Checker()
    const help = await runFerro(ferroExe, ['--help'], { cwd: repo })
    checker.equal(help.code, 0, 'ferro --help exit code')
    checker.check(
      help.stdout.includes('import') && help.stdout.includes('export'),
      'help lists import and export',
    )
    checker.check(
      help.stdout.includes('schema') && help.stdout.includes('mcp'),
      'help lists schema and mcp',
    )

    const schema = await runFerro(ferroExe, ['schema'], { cwd: repo })
    const schemaJson = await runFerro(ferroExe, ['schema', '--json'], { cwd: repo })
    checker.equal(schema.code, 0, 'ferro schema exit code')
    checker.equal(schemaJson.code, 0, 'ferro schema --json exit code')
    checker.equal(schema.stderr, '', 'ferro schema stderr empty')
    checker.check(schema.stdout === schemaJson.stdout, 'ferro schema output is deterministic')
    checker.check(!schema.stdout.includes('\u001b['), 'ferro schema output has no ANSI')
    const parsed = parseJson(checker, schema.stdout, 'schema stdout')
    if (parsed) {
      checker.equal(parsed.schemaVersion, 1, 'schemaVersion')
      checker.equal(parsed.tool, 'ferro', 'schema tool')
      checker.equal(parsed.version, packageVersion, 'schema version matches package version')
      const names = Array.isArray(parsed.commands) ? parsed.commands.map((c) => c.name) : []
      checker.equal(names, ['run', 'import', 'export', 'schema', 'mcp'], 'schema command order')
      const schemaNames = Array.isArray(parsed.schemas) ? parsed.schemas.map((s) => s.name) : []
      checker.equal(
        schemaNames,
        ['runReport', 'importPreview', 'importApplyReport', 'exportReport', 'errorReport'],
        'schema report names',
      )
    }

    const usage = await runFerro(ferroExe, ['import'], { cwd: repo })
    checker.equal(usage.code, 2, 'missing source is usage error exit 2')
    checker.check(usage.stderr.includes('Usage:'), 'usage error writes usage to stderr')
    checker.equal(usage.stdout, '', 'usage error stdout empty')
    const unknown = await runFerro(ferroExe, ['definitely-not-a-command'], { cwd: repo })
    checker.equal(unknown.code, 2, 'unknown command exits 2')

    report.addStep({
      id: 'cli.help-schema',
      suite: 'cli',
      title: 'CLI help, schema document and usage errors',
      status: checker.errorText() ? 'fail' : 'pass',
      command: commandText(['schema']),
      exitCode: schema.code,
      detail: `schema version ${parsed?.version ?? '?'}; failures: ${checker.failures.length}`,
      error: checker.errorText(),
      evidence: checker.errorText() ? resultText(help, 'help') : null,
    })
  })

  // 2. Postman import and Ferro export/import round-trip.
  await runStep(
    'cli.import-export-roundtrip',
    'Postman import, canonical Ferro export and round-trip import',
    async () => {
      const checker = new Checker()
      const root = await createRunRoot('cli-export')
      try {
        // Source workspace for export.
        const wsA = path.join(root, 'ws-a')
        await baseWorkspace(wsA, 'QA Roundtrip', 'dev')
        await writeEnvironment(wsA, 'dev', {
          values: [
            { key: 'baseUrl', value: 'https://api.example.test' },
            { key: 'publicLabel', value: 'qa-public-value' },
          ],
          secrets: [{ key: 'secretToken', value: FAKE_CLI_SECRET }],
        })
        await writeJsonFile(safeJoin(wsA, 'Users/Ping.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/json',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'Ping users',
        })
        await writeJsonFile(safeJoin(wsA, 'Health.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/echo',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'Health check',
        })
        await writeText(
          path.join(wsA, 'notes', 'sentinel.txt'),
          'export must not include unrelated sentinel\n',
        )
        await writeText(path.join(wsA, 'unrelated.json'), '{"keep":true}\n')
        const beforeA = await snapshotTree(wsA)

        const dest1 = path.join(root, 'export-1')
        const export1 = await runFerro(
          ferroExe,
          ['export', '--workspace', wsA, '--destination', dest1, '--json'],
          { cwd: repo },
        )
        checker.equal(export1.code, 0, 'export exit code')
        checker.equal(export1.stderr, '', 'export stderr empty')
        const exportReport = parseJson(checker, export1.stdout, 'export report')
        const expectedFiles = [
          '.ferroapi/environments/dev.json',
          'Health.ferro.json',
          'Users/Ping.ferro.json',
        ]
        if (exportReport) {
          checker.equal(exportReport.schemaVersion, 1, 'export schemaVersion')
          checker.equal(exportReport.ok, true, 'export ok')
          checker.equal(exportReport.workspace, 'QA Roundtrip', 'export workspace name')
          checker.equal(exportReport.requestCount, 2, 'export requestCount')
          checker.equal(exportReport.folderCount, 1, 'export folderCount')
          checker.equal(exportReport.environments, ['dev'], 'export environments')
          checker.equal(exportReport.secretsIncluded, false, 'export secretsIncluded')
          checker.equal(exportReport.files, expectedFiles, 'export files list')
        }
        assertNoSecrets(checker, export1.stdout, [FAKE_CLI_SECRET], 'export report')
        const exportedFiles = await listRelativeFiles(dest1)
        checker.equal(
          exportedFiles,
          expectedFiles,
          'exported file set excludes workspace.json, secrets and sentinels',
        )
        for (const relative of exportedFiles) {
          const bytes = await readFile(path.join(dest1, ...relative.split('/')))
          const text = bytes.toString('utf8')
          checker.check(
            !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
            `${relative} has no BOM`,
          )
          checker.check(!text.includes('\r\n'), `${relative} uses LF line endings`)
          checker.check(text.endsWith('\n'), `${relative} ends with a trailing newline`)
          assertNoSecrets(checker, text, [FAKE_CLI_SECRET], `exported file ${relative}`)
          parseJson(checker, text, `exported file ${relative}`)
        }

        const dest2 = path.join(root, 'export-2')
        const export2 = await runFerro(
          ferroExe,
          ['export', '--workspace', wsA, '--destination', dest2, '--json'],
          { cwd: repo },
        )
        checker.equal(export2.code, 0, 'second export exit code')
        const export2Diff = diffTrees(await snapshotTree(dest1), await snapshotTree(dest2))
        checker.check(
          export2Diff.equal,
          `exports are byte-identical (${JSON.stringify(export2Diff)})`,
        )
        const afterExportA = await snapshotTree(wsA)
        checker.check(
          diffTrees(beforeA, afterExportA).equal,
          'export leaves source workspace unchanged',
        )

        // Round-trip import into a fresh workspace with a sentinel.
        const wsB = path.join(root, 'ws-b')
        await baseWorkspace(wsB, 'QA Roundtrip Target')
        await writeText(path.join(wsB, 'keep', 'sentinel.txt'), 'import target sentinel\n')

        const import1 = await runFerro(
          ferroExe,
          ['import', dest1, '--workspace', wsB, '--apply', '--include-environments', '--json'],
          { cwd: repo },
        )
        checker.equal(import1.code, 0, 'round-trip import exit code')
        checker.equal(import1.stderr, '', 'round-trip import stderr empty')
        const importReport = parseJson(checker, import1.stdout, 'round-trip import report')
        if (importReport) {
          checker.equal(importReport.format, 'ferro', 'round-trip import format')
          checker.equal(importReport.applied, true, 'round-trip import applied')
          checker.equal(importReport.ok, true, 'round-trip import ok')
          checker.equal(importReport.requestCount, 2, 'round-trip import requestCount')
          checker.equal(importReport.folderCount, 1, 'round-trip import folderCount')
          checker.equal(importReport.environments, ['dev'], 'round-trip import environments')
          checker.equal(
            importReport.result?.created,
            3,
            'round-trip created requests + environment',
          )
          checker.equal(importReport.result?.overwritten, 0, 'round-trip overwritten')
          checker.equal(importReport.result?.skipped, 0, 'round-trip skipped')
          checker.equal(importReport.result?.errors, [], 'round-trip errors empty')
          checker.check(
            typeof importReport.result?.firstRequest === 'string',
            'round-trip firstRequest present',
          )
        }
        assertNoSecrets(checker, import1.stdout, [FAKE_CLI_SECRET], 'round-trip import report')

        for (const relative of ['Users/Ping.ferro.json', 'Health.ferro.json']) {
          const source = await readJsonFile(safeJoin(wsA, relative))
          const imported = await readJsonFile(safeJoin(wsB, relative))
          checker.equal(imported, source, `round-trip request ${relative} matches source`)
        }
        const sourceEnv = await readJsonFile(safeJoin(wsA, '.ferroapi/environments/dev.json'))
        const importedEnv = await readJsonFile(safeJoin(wsB, '.ferroapi/environments/dev.json'))
        checker.equal(importedEnv, sourceEnv, 'round-trip public environment matches source')
        checker.check(
          !(await listRelativeFiles(wsB)).some((file) => file.endsWith('.secrets.json')),
          'round-trip import creates no secrets file',
        )
        const markerB = await readJsonFile(path.join(wsB, '.ferroapi', 'workspace.json'))
        checker.equal(
          markerB.name,
          'QA Roundtrip Target',
          'import never overwrites workspace marker',
        )
        const sentinelB = await readFile(path.join(wsB, 'keep', 'sentinel.txt'), 'utf8')
        checker.equal(sentinelB, 'import target sentinel\n', 'import preserves sentinel file')
        applySecretsCheck(
          checker,
          await snapshotTree(wsB),
          [FAKE_CLI_SECRET],
          'round-trip target workspace',
        )

        const beforeReimport = await snapshotTree(wsB)
        const import2 = await runFerro(
          ferroExe,
          ['import', dest1, '--workspace', wsB, '--apply', '--include-environments', '--json'],
          { cwd: repo },
        )
        checker.equal(import2.code, 0, 're-import exit code')
        const reimportReport = parseJson(checker, import2.stdout, 're-import report')
        if (reimportReport) {
          checker.equal(reimportReport.result?.created, 0, 're-import created 0')
          checker.equal(reimportReport.result?.overwritten, 0, 're-import overwritten 0')
          checker.equal(reimportReport.result?.skipped, 3, 're-import skipped all 3 items')
          checker.equal(reimportReport.result?.errors, [], 're-import errors empty')
        }
        checker.check(
          diffTrees(beforeReimport, await snapshotTree(wsB)).equal,
          're-import with skip changes no bytes',
        )
        checker.check(
          diffTrees(beforeA, await snapshotTree(wsA)).equal,
          'source workspace remains unchanged after import tests',
        )

        // Real-format Postman collection: preview writes nothing, apply creates files.
        const collectionPath = path.join(root, 'collection.json')
        await writeJsonFile(collectionPath, buildPostmanCollection('https://api.example.test'))
        const wsPreview = path.join(root, 'ws-preview')
        await baseWorkspace(wsPreview, 'QA Preview Target')
        await writeText(path.join(wsPreview, 'keep', 'sentinel.txt'), 'preview sentinel\n')
        const beforePreview = await snapshotTree(wsPreview)
        const preview = await runFerro(
          ferroExe,
          ['import', collectionPath, '--workspace', wsPreview, '--json'],
          { cwd: repo },
        )
        checker.equal(preview.code, 0, 'Postman preview exit code')
        checker.equal(preview.stderr, '', 'Postman preview stderr empty')
        const previewReport = parseJson(checker, preview.stdout, 'Postman preview report')
        if (previewReport) {
          checker.equal(previewReport.applied, false, 'Postman preview applied false')
          checker.equal(previewReport.format, 'postman', 'Postman preview format')
          checker.equal(previewReport.requestCount, 2, 'Postman preview requestCount')
          checker.equal(previewReport.folderCount, 1, 'Postman preview folderCount')
          checker.equal(previewReport.folders, ['Users'], 'Postman preview folders')
          checker.check(!('result' in previewReport), 'Postman preview has no result field')
        }
        checker.check(
          diffTrees(beforePreview, await snapshotTree(wsPreview)).equal,
          'import preview makes no writes',
        )

        const postmanReport = await importPostmanInto(
          ferroExe,
          repo,
          collectionPath,
          path.join(root, 'ws-postman'),
          checker,
          'Postman apply',
        )
        if (postmanReport) {
          checker.equal(postmanReport.result?.created, 2, 'Postman apply created 2')
        }
        const wsPostman = path.join(root, 'ws-postman')
        const postmanFiles = (await listRelativeFiles(wsPostman)).filter((file) =>
          file.endsWith('.ferro.json'),
        )
        checker.equal(
          postmanFiles.sort(),
          ['Create.ferro.json', 'Users/Ping.ferro.json'],
          'Postman created request paths',
        )
        const ping = await readJsonFile(path.join(wsPostman, 'Users', 'Ping.ferro.json'))
        checker.check(
          Array.isArray(ping.headers) &&
            ping.headers.some((h) => h.key === 'X-QA' && h.value === 'one'),
          'Postman preserves explicit header',
        )
        const create = await readJsonFile(path.join(wsPostman, 'Create.ferro.json'))
        checker.check(
          Array.isArray(create.headers) &&
            create.headers.some(
              (h) =>
                String(h.key).toLowerCase() === 'content-type' && h.value === 'application/json',
            ),
          'Postman preserves explicit Content-Type header',
        )

        report.addStep({
          id: 'cli.import-export-roundtrip',
          suite: 'cli',
          title: 'Postman import, canonical Ferro export and round-trip import',
          status: checker.errorText() ? 'fail' : 'pass',
          command: commandText([
            'export',
            '--workspace',
            '<ws>',
            '--destination',
            '<external>',
            '--json',
          ]),
          exitCode: export1.code,
          detail: `exported ${exportedFiles.length} files; round-trip created ${importReport?.result?.created}; re-import skipped ${reimportReport?.result?.skipped}`,
          error: checker.errorText(),
          evidence: checker.errorText()
            ? truncate(
                `export: ${export1.stdout}\nimport: ${import1.stdout}\n${export1.stderr}\n${import1.stderr}`,
                6000,
              )
            : null,
        })
      } finally {
        await removeRunRoot(root)
      }
    },
  )

  // 3. Malformed OpenAPI/Swagger inputs.
  await runStep(
    'cli.import-malformed',
    'Malformed OpenAPI and Swagger 2 inputs fail cleanly without writes',
    async () => {
      const checker = new Checker()
      const root = await createRunRoot('cli-malformed')
      try {
        const ws = path.join(root, 'ws')
        await baseWorkspace(ws, 'QA Malformed Target')
        await writeText(path.join(ws, 'keep', 'sentinel.txt'), 'malformed sentinel\n')
        const before = await snapshotTree(ws)
        const inputs = path.join(root, 'inputs')
        await writeText(path.join(inputs, 'openapi-broken.json'), '{"openapi":"3.0.0","info":')
        await writeJsonFile(path.join(inputs, 'openapi-bad-shape.json'), {
          openapi: '3.0.0',
          info: { title: 'Bad OpenAPI', version: '1.0.0' },
          paths: { '/x': { get: 'not-an-object' } },
        })
        await writeJsonFile(path.join(inputs, 'swagger-bad-shape.json'), {
          swagger: '2.0',
          info: { title: 'Bad Swagger', version: '1.0.0' },
          paths: [],
        })
        await writeText(
          path.join(inputs, 'swagger-broken.yaml'),
          'swagger: "2.0"\ninfo:\n  title: Bad\n paths: [unterminated\n',
        )

        let caseCount = 0
        const failureEvidence = []
        for (const file of [
          'openapi-broken.json',
          'openapi-bad-shape.json',
          'swagger-bad-shape.json',
          'swagger-broken.yaml',
        ]) {
          const args = ['import', path.join(inputs, file), '--workspace', ws, '--json']
          const result = await runFerro(ferroExe, args, { cwd: repo })
          caseCount += 1
          const failuresBefore = checker.failures.length
          checker.equal(result.code, 2, `${file}: setup error exit 2`)
          checker.equal(result.stderr, '', `${file}: --json stderr empty`)
          checker.check(!result.stdout.includes('\u001b['), `${file}: stdout has no ANSI`)
          checker.check(
            !/panicked at|thread 'main'/i.test(result.stdout + result.stderr),
            `${file}: no panic`,
          )
          const doc = parseJson(checker, result.stdout, `${file}: error report`)
          if (doc) {
            checker.equal(doc.schemaVersion, 1, `${file}: schemaVersion`)
            checker.equal(doc.ok, false, `${file}: ok false`)
            checker.check(
              typeof doc.error?.code === 'string' &&
                ['PARSE', 'INVALID_INPUT'].includes(doc.error.code),
              `${file}: error code is PARSE/INVALID_INPUT (got ${doc.error?.code})`,
            )
            checker.check(
              typeof doc.error?.message === 'string' && doc.error.message.length > 0,
              `${file}: message present`,
            )
          }
          checker.check(
            diffTrees(before, await snapshotTree(ws)).equal,
            `${file}: workspace unchanged after failed import`,
          )
          if (checker.failures.length > failuresBefore) {
            failureEvidence.push(`${file}: ${resultText(result)}`)
          }
        }

        const applyBroken = await runFerro(
          ferroExe,
          [
            'import',
            path.join(inputs, 'openapi-broken.json'),
            '--workspace',
            ws,
            '--apply',
            '--json',
          ],
          { cwd: repo },
        )
        checker.equal(applyBroken.code, 2, 'malformed --apply exits 2 before writing')
        checker.check(
          diffTrees(before, await snapshotTree(ws)).equal,
          'malformed --apply makes no partial writes',
        )

        // A structurally invalid operation must also be rejected on --apply.
        const applyBadShape = await runFerro(
          ferroExe,
          [
            'import',
            path.join(inputs, 'openapi-bad-shape.json'),
            '--workspace',
            ws,
            '--apply',
            '--json',
          ],
          { cwd: repo },
        )
        const failuresBeforeBadShape = checker.failures.length
        checker.equal(applyBadShape.code, 2, 'bad-shape --apply exits 2 before writing')
        checker.check(
          diffTrees(before, await snapshotTree(ws)).equal,
          'bad-shape --apply makes no partial writes',
        )
        if (checker.failures.length > failuresBeforeBadShape) {
          failureEvidence.push(`openapi-bad-shape.json --apply: ${resultText(applyBadShape)}`)
        }

        report.addStep({
          id: 'cli.import-malformed',
          suite: 'cli',
          title: 'Malformed OpenAPI and Swagger 2 inputs fail cleanly without writes',
          status: checker.errorText() ? 'fail' : 'pass',
          command: commandText(['import', '<malformed>', '--workspace', '<ws>', '--json']),
          exitCode: checker.errorText() ? applyBadShape.code : 2,
          detail: `${caseCount} malformed inputs checked; preview/apply exit 2 and workspace unchanged when all pass`,
          error: checker.errorText(),
          evidence: checker.errorText()
            ? truncate(failureEvidence.join('\n\n') || resultText(applyBroken), 8000)
            : null,
        })
      } finally {
        await removeRunRoot(root)
      }
    },
  )

  // 4. Conflict policies (skip/overwrite/rename), re-import counts and sentinels.
  await runStep(
    'cli.import-conflicts',
    'Re-import conflict policies skip/overwrite/rename and sentinel preservation',
    async () => {
      const checker = new Checker()
      const root = await createRunRoot('cli-conflicts')
      try {
        const ws = path.join(root, 'ws')
        await baseWorkspace(ws, 'QA Conflicts')
        await writeText(path.join(ws, 'keep', 'sentinel.txt'), 'conflict sentinel\n')
        await writeText(path.join(ws, 'keep', 'other.md'), '# unrelated file\n')
        const sentinelHash = (await snapshotTree(ws))['keep/sentinel.txt']
        const collectionPath = path.join(root, 'collection.json')
        await writeJsonFile(collectionPath, buildPostmanCollection('https://api.example.test'))

        const firstApply = await importPostmanInto(
          ferroExe,
          repo,
          collectionPath,
          ws,
          checker,
          'first apply',
        )
        checker.equal(firstApply?.result?.created, 2, 'first apply created 2')
        const afterFirst = await snapshotTree(ws)
        checker.equal(
          (await listRelativeFiles(ws)).filter((f) => f.endsWith('.ferro.json')).length,
          2,
          'first apply request count',
        )

        const skip = await runFerro(
          ferroExe,
          ['import', collectionPath, '--workspace', ws, '--apply', '--json'],
          { cwd: repo },
        )
        checker.equal(skip.code, 0, 'skip re-import exit code')
        const skipReport = parseJson(checker, skip.stdout, 'skip report')
        checker.equal(skipReport?.result?.created, 0, 'skip re-import created 0')
        checker.equal(skipReport?.result?.skipped, 2, 'skip re-import skipped 2')
        checker.equal(skipReport?.result?.overwritten, 0, 'skip re-import overwritten 0')
        checker.check(
          diffTrees(afterFirst, await snapshotTree(ws)).equal,
          'skip re-import changes no bytes',
        )

        // Update the collection for overwrite verification.
        await writeJsonFile(
          collectionPath,
          buildPostmanCollection('https://api.example.test', '{{baseUrl}}/slow'),
        )
        const overwrite = await runFerro(
          ferroExe,
          [
            'import',
            collectionPath,
            '--workspace',
            ws,
            '--apply',
            '--policy',
            'overwrite',
            '--json',
          ],
          { cwd: repo },
        )
        checker.equal(overwrite.code, 0, 'overwrite exit code')
        const overwriteReport = parseJson(checker, overwrite.stdout, 'overwrite report')
        checker.equal(overwriteReport?.result?.created, 0, 'overwrite created 0')
        checker.equal(overwriteReport?.result?.overwritten, 2, 'overwrite overwritten 2')
        checker.equal(overwriteReport?.result?.skipped, 0, 'overwrite skipped 0')
        const pingAfterOverwrite = await readJsonFile(path.join(ws, 'Users', 'Ping.ferro.json'))
        checker.equal(pingAfterOverwrite.url, '{{baseUrl}}/slow', 'overwrite replaced request URL')
        checker.check(
          (await listRelativeFiles(ws)).filter((f) => f.endsWith('.ferro.json')).length === 2,
          'overwrite creates no duplicate files',
        )

        const rename = await runFerro(
          ferroExe,
          ['import', collectionPath, '--workspace', ws, '--apply', '--policy', 'rename', '--json'],
          { cwd: repo },
        )
        checker.equal(rename.code, 0, 'rename exit code')
        const renameReport = parseJson(checker, rename.stdout, 'rename report')
        checker.equal(renameReport?.result?.created, 2, 'rename created 2')
        const renamedFiles = (await listRelativeFiles(ws))
          .filter((f) => f.includes(' (2).ferro.json'))
          .sort()
        checker.equal(
          renamedFiles,
          ['Create (2).ferro.json', 'Users/Ping (2).ferro.json'],
          'rename numbered copies',
        )

        const beforeSecondSkip = await snapshotTree(ws)
        const secondSkip = await runFerro(
          ferroExe,
          ['import', collectionPath, '--workspace', ws, '--apply', '--json'],
          { cwd: repo },
        )
        checker.equal(secondSkip.code, 0, 'second skip exit code')
        const secondSkipReport = parseJson(checker, secondSkip.stdout, 'second skip report')
        checker.equal(secondSkipReport?.result?.skipped, 2, 'second skip skips 2 originals')
        checker.equal(secondSkipReport?.result?.created, 0, 'second skip creates nothing')
        checker.check(
          diffTrees(beforeSecondSkip, await snapshotTree(ws)).equal,
          'skip after rename changes no bytes',
        )
        const finalSnapshot = await snapshotTree(ws)
        checker.equal(
          finalSnapshot['keep/sentinel.txt'],
          sentinelHash,
          'sentinel SHA-256 unchanged',
        )
        checker.check(finalSnapshot['keep/other.md'] !== undefined, 'unrelated file preserved')
        checker.equal(
          Object.keys(finalSnapshot).filter((f) => f.endsWith('.ferro.json')).length,
          4,
          'no unexpected duplicate request files',
        )

        // Human mode still reports preview/apply lines.
        const previewHuman = await runFerro(
          ferroExe,
          ['import', collectionPath, '--workspace', ws],
          {
            cwd: repo,
          },
        )
        checker.equal(previewHuman.code, 0, 'human preview exit code')
        checker.check(
          previewHuman.stdout.includes('Preview only'),
          'human preview prints Preview only',
        )
        const applyHuman = await runFerro(
          ferroExe,
          ['import', collectionPath, '--workspace', ws, '--apply'],
          { cwd: repo },
        )
        checker.equal(applyHuman.code, 0, 'human apply exit code')
        checker.check(applyHuman.stdout.includes('Skipped:'), 'human apply prints Skipped count')
        checker.check(applyHuman.stdout.includes('Result: OK'), 'human apply prints Result: OK')

        report.addStep({
          id: 'cli.import-conflicts',
          suite: 'cli',
          title: 'Re-import conflict policies skip/overwrite/rename and sentinel preservation',
          status: checker.errorText() ? 'fail' : 'pass',
          command: commandText([
            'import',
            '<collection>',
            '--workspace',
            '<ws>',
            '--apply',
            '--policy',
            'skip|overwrite|rename',
            '--json',
          ]),
          exitCode: 0,
          detail: `skip=${skipReport?.result?.skipped}; overwrite=${overwriteReport?.result?.overwritten}; rename=${renameReport?.result?.created}; final requests=${Object.keys(finalSnapshot).filter((f) => f.endsWith('.ferro.json')).length}`,
          error: checker.errorText(),
          evidence: checker.errorText() ? truncate(rename.stdout, 4000) : null,
        })
      } finally {
        await removeRunRoot(root)
      }
    },
  )

  // 5. Run read-only, secret redaction, bounded previews, HTTP item failure.
  await runStep(
    'cli.run-redaction',
    'ferro run read-only, secret redaction, bounded preview and item failures',
    async () => {
      const checker = new Checker()
      const server = await createQaServer()
      const root = await createRunRoot('cli-run')
      try {
        const ws = path.join(root, 'ws')
        await baseWorkspace(ws, 'QA CLI Run', 'dev')
        await writeEnvironment(ws, 'dev', {
          values: [{ key: 'baseUrl', value: server.baseUrl }],
          secrets: [
            { key: 'qaSecret', value: FAKE_CLI_SECRET },
            { key: 'binarySecret', value: BINARY_SECRET },
          ],
        })
        await writeJsonFile(safeJoin(ws, 'secret.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: `{{baseUrl}}/echo/secret?token={{qaSecret}}&literal=${FAKE_LITERAL_QUERY}`,
          params: [],
          headers: [{ key: 'x-qa-secret', value: FAKE_LITERAL_HEADER, enabled: true }],
          auth: { type: 'bearer', token: '{{qaSecret}}' },
          body: { type: 'none' },
          description: 'Secret redaction request',
        })
        await writeJsonFile(safeJoin(ws, 'large.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/large',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'Large response request',
        })
        await writeJsonFile(safeJoin(ws, 'status.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/status/404',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: '404 response request',
        })
        await writeJsonFile(safeJoin(ws, 'cookies.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/set-cookie',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'Set-Cookie filtering request',
        })
        await writeJsonFile(safeJoin(ws, 'binary.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/binary-secret',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'Binary preview redaction request',
        })
        await writeText(path.join(ws, 'keep', 'sentinel.txt'), 'run sentinel\n')
        const before = await snapshotTree(ws)
        // Known secrets per docs/cli-contract.md: environment secrets, auth
        // credentials and Authorization headers. Arbitrary non-secret query
        // values are not redacted by `ferro run`; request headers are omitted.
        // Set-Cookie headers are dropped and binary previews are redacted
        // before base64 encoding, so the cookie and binary secrets must not
        // appear anywhere in the output.
        const secrets = [FAKE_CLI_SECRET, FAKE_LITERAL_HEADER, BINARY_SECRET, COOKIE_SECRET]

        const secretRun = await runFerro(
          ferroExe,
          ['run', 'secret.ferro.json', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(secretRun.code, 0, 'secret run exit code')
        checker.equal(secretRun.stderr, '', 'secret run stderr empty')
        assertNoSecrets(checker, secretRun.stdout, secrets, 'secret run JSON report')
        const secretReport = parseJson(checker, secretRun.stdout, 'secret run report')
        if (secretReport) {
          checker.equal(secretReport.ok, true, 'secret run ok')
          checker.equal(secretReport.summary?.succeeded, 1, 'secret run succeeded 1')
          checker.equal(secretReport.results?.[0]?.response?.status, 200, 'secret run status 200')
          checker.equal(
            secretReport.results?.[0]?.response?.redacted,
            true,
            'secret run response.redacted true',
          )
          const requestUrl = String(secretReport.results?.[0]?.request?.url ?? '')
          checker.check(!requestUrl.includes(FAKE_CLI_SECRET), 'secret run request URL redacted')
          checker.check(
            requestUrl.includes('token=[REDACTED]'),
            'secret run query token is replaced with [REDACTED]',
          )
        }

        const secretHuman = await runFerro(
          ferroExe,
          ['run', 'secret.ferro.json', '--workspace', ws, '--env', 'dev'],
          { cwd: repo },
        )
        checker.equal(secretHuman.code, 0, 'secret human run exit code')
        assertNoSecrets(
          checker,
          secretHuman.stdout + secretHuman.stderr,
          secrets,
          'secret human output',
        )
        checker.check(
          secretHuman.stdout.includes('[REDACTED]') || secretHuman.stdout.includes('Redacted: yes'),
          'human output shows redaction marker',
        )

        const cookiesRun = await runFerro(
          ferroExe,
          ['run', 'cookies.ferro.json', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(cookiesRun.code, 0, 'cookies run exit code')
        checker.equal(cookiesRun.stderr, '', 'cookies run stderr empty')
        assertNoSecrets(checker, cookiesRun.stdout, secrets, 'cookies run JSON report')
        const cookiesReport = parseJson(checker, cookiesRun.stdout, 'cookies run report')
        if (cookiesReport) {
          const response = cookiesReport.results?.[0]?.response
          checker.equal(response?.status, 200, 'cookies run status 200')
          checker.equal(response?.redacted, true, 'cookies run response.redacted true')
          const headerNames = Array.isArray(response?.headers)
            ? response.headers.map((header) => String(header?.name ?? '').toLowerCase())
            : []
          checker.check(
            !headerNames.includes('set-cookie') && !headerNames.includes('set-cookie2'),
            'cookies run omits Set-Cookie headers',
          )
        }

        const binaryRun = await runFerro(
          ferroExe,
          ['run', 'binary.ferro.json', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(binaryRun.code, 0, 'binary run exit code')
        checker.equal(binaryRun.stderr, '', 'binary run stderr empty')
        assertNoSecrets(checker, binaryRun.stdout, secrets, 'binary run JSON report')
        const binaryReport = parseJson(checker, binaryRun.stdout, 'binary run report')
        let binaryPreviewRedacted = false
        if (binaryReport) {
          const response = binaryReport.results?.[0]?.response
          const body = response?.body
          checker.equal(body?.kind, 'binary', 'binary run body kind binary')
          checker.equal(body?.encoding, 'base64', 'binary run body encoding base64')
          checker.equal(response?.redacted, true, 'binary run response.redacted true')
          const decoded = Buffer.from(String(body?.preview ?? ''), 'base64').toString('latin1')
          binaryPreviewRedacted = decoded.includes('[REDACTED]') && !decoded.includes(BINARY_SECRET)
          checker.check(binaryPreviewRedacted, 'binary run preview is redacted before base64')
        }

        const largeRun = await runFerro(
          ferroExe,
          ['run', 'large.ferro.json', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(largeRun.code, 0, 'large run exit code')
        const largeReport = parseJson(checker, largeRun.stdout, 'large run report')
        if (largeReport) {
          const body = largeReport.results?.[0]?.response?.body
          checker.equal(body?.previewTruncated, true, 'large body previewTruncated')
          checker.check(
            (body?.totalBytes ?? 0) >= 1024 * 1024,
            'large body totalBytes reports full size',
          )
          checker.check(
            typeof body?.preview === 'string' && Buffer.byteLength(body.preview, 'utf8') <= 262144,
            'large body preview bounded to 256 KiB',
          )
          checker.check(largeRun.stdout.length < 1024 * 1024, 'large run stdout stays bounded')
        }

        const statusRun = await runFerro(
          ferroExe,
          ['run', 'status.ferro.json', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(statusRun.code, 1, 'HTTP 404 is item failure exit 1')
        checker.equal(statusRun.stderr, '', 'item failure stderr empty')
        const statusReport = parseJson(checker, statusRun.stdout, 'status run report')
        if (statusReport) {
          checker.equal(statusReport.ok, false, '404 report ok false')
          checker.equal(statusReport.summary?.failed, 1, '404 summary failed 1')
          checker.equal(statusReport.results?.[0]?.response?.status, 404, '404 response included')
          checker.check(
            !('error' in (statusReport.results?.[0] ?? {})),
            'HTTP failure has no error field',
          )
        }

        const folderRun = await runFerro(
          ferroExe,
          ['run', '.', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(folderRun.code, 1, 'folder run with one 404 exits 1')
        assertNoSecrets(checker, folderRun.stdout, secrets, 'folder run report')
        const folderReport = parseJson(checker, folderRun.stdout, 'folder run report')
        if (folderReport) {
          checker.equal(
            folderReport.summary,
            { total: 5, succeeded: 4, failed: 1 },
            'folder run summary',
          )
        }

        checker.check(
          diffTrees(before, await snapshotTree(ws)).equal,
          'ferro run leaves workspace byte-identical',
        )
        report.addStep({
          id: 'cli.run-redaction',
          suite: 'cli',
          title: 'ferro run read-only, secret redaction, bounded preview and item failures',
          status: checker.errorText() ? 'fail' : 'pass',
          command: commandText(['run', '.', '--workspace', '<ws>', '--env', 'dev', '--json']),
          exitCode: folderRun.code,
          detail: `secret redacted=${secretReport?.results?.[0]?.response?.redacted}; cookies set-cookie omitted=${cookiesReport?.results?.[0]?.response?.redacted}; binary preview redacted=${binaryPreviewRedacted}; preview bytes=${Buffer.byteLength(String(largeReport?.results?.[0]?.response?.body?.preview ?? ''), 'utf8')}; folder summary=${JSON.stringify(folderReport?.summary)}`,
          error: checker.errorText(),
          evidence: checker.errorText()
            ? truncate(
                `secretRun stdout: ${truncate(secretRun.stdout, 3000)}\n${secretRun.stderr}`,
                5000,
              )
            : null,
        })
      } finally {
        await server.close()
        await removeRunRoot(root)
      }
    },
  )

  // 6. MCP read-only guard, sanitized inspection and bounded redacted execution.
  await runStep(
    'cli.mcp-readonly',
    'MCP --read-only guard, sanitized inspection and redacted bounded output',
    async () => {
      const checker = new Checker()
      const server = await createQaServer()
      const root = await createRunRoot('cli-mcp')
      try {
        const ws = path.join(root, 'ws')
        await baseWorkspace(ws, 'QA MCP', 'dev')
        await writeEnvironment(ws, 'dev', {
          values: [{ key: 'baseUrl', value: server.baseUrl }],
          secrets: [
            { key: 'mcpSecret', value: FAKE_MCP_SECRET },
            { key: 'binarySecret', value: BINARY_SECRET },
          ],
        })
        await writeJsonFile(safeJoin(ws, 'secret.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: `{{baseUrl}}/echo/secret?token={{mcpSecret}}`,
          params: [],
          headers: [{ key: 'x-qa-secret', value: FAKE_LITERAL_HEADER, enabled: true }],
          auth: { type: 'bearer', token: '{{mcpSecret}}' },
          body: { type: 'none' },
          description: 'MCP secret request',
        })
        await writeJsonFile(safeJoin(ws, 'large.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/large',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'MCP large request',
        })
        await writeJsonFile(safeJoin(ws, 'cookies.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/set-cookie',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'MCP Set-Cookie filtering request',
        })
        await writeJsonFile(safeJoin(ws, 'binary.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: '{{baseUrl}}/binary-secret',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'MCP binary preview redaction request',
        })
        await writeText(path.join(ws, 'keep', 'sentinel.txt'), 'mcp sentinel\n')
        const before = await snapshotTree(ws)
        const secrets = [FAKE_MCP_SECRET, FAKE_LITERAL_HEADER, BINARY_SECRET, COOKIE_SECRET]

        const rw = await spawnMcp(ferroExe, ['mcp', '--workspace', ws], { cwd: repo })
        try {
          const init = await rw.initialize()
          checker.equal(init.message.result?.serverInfo?.name, 'ferro', 'MCP serverInfo name')
          const tools = await rw.request('tools/list', {})
          const toolNames = (tools.message.result?.tools ?? []).map((tool) => tool.name)
          checker.equal(
            toolNames,
            ['workspace_tree', 'request_get', 'environments_list', 'request_run'],
            'MCP read-write tool order',
          )
          const envList = await rw.request('tools/call', {
            name: 'environments_list',
            arguments: {},
          })
          assertNoSecrets(checker, envList.raw, secrets, 'MCP environments_list')
          const requestGet = await rw.request('tools/call', {
            name: 'request_get',
            arguments: { path: 'secret.ferro.json' },
          })
          checker.check(requestGet.message.result?.isError !== true, 'MCP request_get succeeds')
          assertNoSecrets(checker, requestGet.raw, secrets, 'MCP request_get')
          checker.check(
            !requestGet.raw.includes('"value":"qa-mcp'),
            'MCP request_get omits header values',
          )

          const runSecret = await rw.request('tools/call', {
            name: 'request_run',
            arguments: { path: 'secret.ferro.json', environment: 'dev' },
          })
          checker.check(
            runSecret.message.result?.isError !== true,
            'MCP request_run succeeds for HTTP 200',
          )
          assertNoSecrets(checker, runSecret.raw, secrets, 'MCP request_run secret')
          const runText = runSecret.message.result?.content?.[0]?.text
          checker.check(
            typeof runText === 'string' && runText.length > 0,
            'MCP request_run returns text content',
          )
          if (typeof runText === 'string') {
            const parsedRun = parseJson(checker, runText, 'MCP request_run content')
            checker.equal(
              parsedRun?.results?.[0]?.response?.redacted,
              true,
              'MCP request_run response redacted',
            )
          }

          const runLarge = await rw.request('tools/call', {
            name: 'request_run',
            arguments: { path: 'large.ferro.json', environment: 'dev' },
          })
          checker.check(runLarge.message.result?.isError !== true, 'MCP request_run large succeeds')
          checker.check(
            runLarge.raw.length < 1024 * 1024,
            'MCP large tool result bounded under 1 MiB',
          )

          const runCookies = await rw.request('tools/call', {
            name: 'request_run',
            arguments: { path: 'cookies.ferro.json', environment: 'dev' },
          })
          checker.check(
            runCookies.message.result?.isError !== true,
            'MCP request_run cookies succeeds',
          )
          assertNoSecrets(checker, runCookies.raw, secrets, 'MCP request_run cookies')
          const cookiesResponse =
            runCookies.message.result?.structuredContent?.results?.[0]?.response
          const cookiesContent = parseJson(
            checker,
            String(runCookies.message.result?.content?.[0]?.text ?? ''),
            'MCP request_run cookies content',
          )
          const cookiesTextResponse = cookiesContent?.results?.[0]?.response
          for (const [label, response] of [
            ['structuredContent', cookiesResponse],
            ['text content', cookiesTextResponse],
          ]) {
            const headerNames = Array.isArray(response?.headers)
              ? response.headers.map((header) => String(header?.name ?? '').toLowerCase())
              : []
            checker.check(
              !headerNames.includes('set-cookie') && !headerNames.includes('set-cookie2'),
              `MCP request_run omits Set-Cookie headers (${label})`,
            )
          }
          checker.equal(cookiesResponse?.redacted, true, 'MCP cookies response.redacted true')

          const runBinary = await rw.request('tools/call', {
            name: 'request_run',
            arguments: { path: 'binary.ferro.json', environment: 'dev' },
          })
          checker.check(
            runBinary.message.result?.isError !== true,
            'MCP request_run binary succeeds',
          )
          assertNoSecrets(checker, runBinary.raw, secrets, 'MCP request_run binary')
          const binaryResponse = runBinary.message.result?.structuredContent?.results?.[0]?.response
          const binaryDecoded = Buffer.from(
            String(binaryResponse?.body?.preview ?? ''),
            'base64',
          ).toString('latin1')
          checker.check(
            binaryResponse?.body?.kind === 'binary' &&
              binaryDecoded.includes('[REDACTED]') &&
              !binaryDecoded.includes(BINARY_SECRET),
            'MCP request_run binary preview is redacted before base64',
          )

          const badPath = await rw.request('tools/call', {
            name: 'request_get',
            arguments: { path: '../secret.ferro.json' },
          })
          checker.check(
            badPath.message.result?.isError === true,
            'MCP request_get rejects traversal path',
          )
          checker.check(
            !/panicked at/i.test(rw.lines.join('\n') + rw.stderr),
            'MCP read-write server has no panic output',
          )
        } finally {
          await rw.close()
        }

        const ro = await spawnMcp(ferroExe, ['mcp', '--workspace', ws, '--read-only'], {
          cwd: repo,
        })
        try {
          const init = await ro.initialize()
          checker.equal(init.message.result?.serverInfo?.name, 'ferro', 'MCP read-only initialize')
          const tools = await ro.request('tools/list', {})
          const toolNames = (tools.message.result?.tools ?? []).map((tool) => tool.name)
          checker.equal(
            toolNames,
            ['workspace_tree', 'request_get', 'environments_list'],
            'MCP --read-only hides request_run',
          )
          const rejected = await ro.request('tools/call', {
            name: 'request_run',
            arguments: { path: 'secret.ferro.json', environment: 'dev' },
          })
          checker.equal(
            rejected.message.error?.code,
            -32602,
            'MCP --read-only rejects request_run with -32602',
          )
          checker.equal(
            rejected.message.error?.message,
            'Unknown tool: request_run',
            'MCP --read-only rejection message',
          )
          checker.check(
            !JSON.stringify(rejected.message).includes('result'),
            'MCP --read-only rejection has no result',
          )
          const envList = await ro.request('tools/call', {
            name: 'environments_list',
            arguments: {},
          })
          checker.check(
            envList.message.result?.isError !== true,
            'MCP read-only inspection still works',
          )
          assertNoSecrets(
            checker,
            `${envList.raw}\n${rejected.raw}`,
            secrets,
            'MCP read-only output',
          )
          checker.check(
            ro.lines.every((line) => line.startsWith('{')),
            'MCP read-only emits only JSON lines',
          )
        } finally {
          await ro.close()
        }

        checker.check(
          diffTrees(before, await snapshotTree(ws)).equal,
          'MCP sessions leave workspace byte-identical',
        )
        report.addStep({
          id: 'cli.mcp-readonly',
          suite: 'cli',
          title: 'MCP --read-only guard, sanitized inspection and redacted bounded output',
          status: checker.errorText() ? 'fail' : 'pass',
          command: formatCommand(ferroExe, ['mcp', '--workspace', '<ws>', '--read-only']),
          exitCode: 0,
          detail:
            'read-write exposes 4 tools; read-only hides/rejects request_run; no secrets in raw JSON lines',
          error: checker.errorText(),
          evidence: checker.errorText() ? truncate(checker.errorText(), 4000) : null,
        })
      } finally {
        await server.close()
        await removeRunRoot(root)
      }
    },
  )

  // 7. Streaming capability honesty and corrupted workspace/request input.
  await runStep(
    'cli.capability-corrupt',
    'Streaming capability honesty and corrupted workspace/request handling',
    async () => {
      const checker = new Checker()
      const server = await createQaServer()
      const root = await createRunRoot('cli-capability')
      try {
        const ws = path.join(root, 'ws')
        await baseWorkspace(ws, 'QA Capability', 'dev')
        await writeEnvironment(ws, 'dev', { values: [{ key: 'baseUrl', value: server.baseUrl }] })
        await writeJsonFile(safeJoin(ws, 'sse.ferro.json'), {
          version: 1,
          transport: 'sse',
          method: 'GET',
          url: '{{baseUrl}}/sse',
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'SSE request',
        })
        await writeJsonFile(safeJoin(ws, 'ws.ferro.json'), {
          version: 1,
          transport: 'websocket',
          method: 'GET',
          url: `ws://127.0.0.1:${server.port}/socket`,
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          description: 'WebSocket request',
        })
        await writeText(path.join(ws, 'broken.ferro.json'), '{ "version": 1, "method": ')
        await writeText(path.join(ws, 'keep', 'sentinel.txt'), 'capability sentinel\n')
        const before = await snapshotTree(ws)

        let streamingSummary = ''
        for (const file of ['sse.ferro.json', 'ws.ferro.json']) {
          const result = await runFerro(
            ferroExe,
            ['run', file, '--workspace', ws, '--env', 'dev', '--json'],
            { cwd: repo },
          )
          checker.check(
            result.code === 0 || result.code === 1,
            `${file}: headless run completes with 0 or 1 (got ${result.code})`,
          )
          const reportDoc = parseJson(checker, result.stdout, `${file}: output JSON`)
          const item = reportDoc?.results?.[0]
          let outcome = 'unknown'
          if (reportDoc?.ok === true && item?.response?.status === 200) {
            outcome = 'implemented'
          } else {
            const error = item?.error ?? reportDoc?.error
            const message = String(error?.message ?? '')
            const code = String(error?.code ?? '')
            const explicitUnsupported =
              code === 'INVALID_INPUT' &&
              /(sse|websocket)/i.test(message) &&
              /(unsupported|not supported|headless)/i.test(message)
            checker.check(
              explicitUnsupported,
              `${file}: either verified implemented or explicit unsupported INVALID_INPUT (got ${outcome}: ${truncate(JSON.stringify(error ?? item), 500)})`,
            )
            outcome = explicitUnsupported ? 'explicitly unsupported' : 'unclear'
          }
          streamingSummary += `${file}=${outcome}; `
        }
        checker.check(!/panicked at/i.test(streamingSummary), 'streaming check has no panic')

        const broken = await runFerro(
          ferroExe,
          ['run', 'broken.ferro.json', '--workspace', ws, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.check(
          broken.code === 1 || broken.code === 2,
          `broken request exits 1 or 2 (got ${broken.code})`,
        )
        checker.equal(broken.stderr, '', 'broken request --json stderr empty')
        checker.check(
          !/panicked at|thread 'main'/i.test(broken.stdout + broken.stderr),
          'broken request no panic',
        )
        const brokenReport = parseJson(checker, broken.stdout, 'broken request error report')
        checker.check(brokenReport?.ok === false, 'broken request report ok false')

        const badMetaWs = path.join(root, 'bad-meta')
        await mkdir(path.join(badMetaWs, '.ferroapi'), { recursive: true })
        await writeText(
          path.join(badMetaWs, '.ferroapi', 'workspace.json'),
          '{"version": 1, "name": ',
        )
        await writeText(path.join(badMetaWs, 'keep', 'sentinel.txt'), 'bad meta sentinel\n')
        const beforeBad = await snapshotTree(badMetaWs)
        const badMeta = await runFerro(ferroExe, ['run', '.', '--workspace', badMetaWs, '--json'], {
          cwd: repo,
        })
        checker.equal(badMeta.code, 2, 'corrupted workspace marker exits 2')
        checker.equal(badMeta.stderr, '', 'corrupted workspace marker --json stderr empty')
        checker.check(
          !/panicked at/i.test(badMeta.stdout + badMeta.stderr),
          'corrupted marker no panic',
        )
        const badMetaReport = parseJson(checker, badMeta.stdout, 'bad workspace error report')
        checker.equal(badMetaReport?.ok, false, 'bad workspace report ok false')
        checker.check(
          typeof badMetaReport?.error?.code === 'string',
          'bad workspace error code present',
        )
        checker.check(
          diffTrees(beforeBad, await snapshotTree(badMetaWs)).equal,
          'corrupted workspace stays unchanged',
        )

        const badEnvWs = path.join(root, 'bad-env')
        await baseWorkspace(badEnvWs, 'QA Bad Env', 'dev')
        await writeText(
          path.join(badEnvWs, '.ferroapi', 'environments', 'dev.json'),
          '{ broken env json',
        )
        await writeJsonFile(safeJoin(badEnvWs, 'req.ferro.json'), {
          version: 1,
          transport: 'http',
          method: 'GET',
          url: `${server.baseUrl}/json`,
          params: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
        })
        const badEnv = await runFerro(
          ferroExe,
          ['run', 'req.ferro.json', '--workspace', badEnvWs, '--env', 'dev', '--json'],
          { cwd: repo },
        )
        checker.equal(badEnv.code, 2, 'corrupted environment file exits 2')
        checker.equal(badEnv.stderr, '', 'corrupted environment --json stderr empty')
        checker.check(
          !/panicked at/i.test(badEnv.stdout + badEnv.stderr),
          'corrupted environment no panic',
        )
        const badEnvReport = parseJson(checker, badEnv.stdout, 'bad environment error report')
        checker.equal(badEnvReport?.ok, false, 'bad environment report ok false')

        checker.check(
          diffTrees(before, await snapshotTree(ws)).equal,
          'capability checks leave workspace unchanged',
        )

        report.addStep({
          id: 'cli.capability-corrupt',
          suite: 'cli',
          title: 'Streaming capability honesty and corrupted workspace/request handling',
          status: checker.errorText() ? 'fail' : 'pass',
          command: commandText(['run', '<request>', '--workspace', '<ws>', '--json']),
          exitCode: broken.code,
          detail:
            streamingSummary.trim() +
            `; corrupted marker=${badMetaReport?.error?.code}; corrupted env code=${badEnvReport?.error?.code}`,
          error: checker.errorText(),
          evidence: checker.errorText()
            ? truncate(`badMeta: ${badMeta.stdout}\nbadEnv: ${badEnv.stdout}`, 4000)
            : null,
        })
      } finally {
        await server.close()
        await removeRunRoot(root)
      }
    },
  )
}

/**
 * @param {Checker} checker
 * @param {Record<string, string>} snapshot
 * @param {string[]} secrets
 * @param {string} label
 */
function applySecretsCheck(checker, snapshot, secrets, label) {
  // File names are checked for secret leaks; file contents are read separately.
  for (const secret of secrets) {
    checker.check(
      !Object.keys(snapshot).some((file) => file.includes(secret)),
      `${label} file names must not contain secret values`,
    )
  }
}

/**
 * @param {string} baseUrl
 * @param {string} [pingUrl]
 */
function buildPostmanCollection(baseUrl, pingUrl = '{{baseUrl}}/json') {
  return {
    info: {
      name: 'QA Demo API',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: [
      {
        name: 'Users',
        item: [
          {
            name: 'Ping',
            request: {
              method: 'GET',
              header: [{ key: 'X-QA', value: 'one' }],
              url: { raw: pingUrl },
            },
          },
        ],
      },
      {
        name: 'Create',
        request: {
          method: 'POST',
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: { mode: 'raw', raw: '{"name":"qa"}' },
          url: { raw: `${baseUrl}/echo` },
        },
      },
    ],
  }
}

/**
 * @param {string} ferroExe
 * @param {string} repo
 * @param {string} collectionPath
 * @param {string} ws
 * @param {Checker} checker
 * @param {string} label
 */
async function importPostmanInto(ferroExe, repo, collectionPath, ws, checker, label) {
  let exists = true
  try {
    await readFile(path.join(ws, '.ferroapi', 'workspace.json'))
  } catch {
    exists = false
  }
  if (!exists) {
    await baseWorkspace(ws, `${label} Target`)
    await writeText(path.join(ws, 'keep', 'sentinel.txt'), `${label} sentinel\n`)
  }
  const before = await snapshotTree(ws)
  const apply = await runFerro(
    ferroExe,
    ['import', collectionPath, '--workspace', ws, '--apply', '--json'],
    { cwd: repo },
  )
  checker.equal(apply.code, 0, `${label} exit code`)
  checker.equal(apply.stderr, '', `${label} stderr empty`)
  const parsed = parseJson(checker, apply.stdout, `${label} report`)
  if (parsed) {
    checker.equal(parsed.format, 'postman', `${label} format`)
    checker.equal(parsed.applied, true, `${label} applied true`)
    checker.equal(parsed.result?.errors, [], `${label} errors empty`)
  }
  const after = await snapshotTree(ws)
  checker.check(
    after['keep/sentinel.txt'] === before['keep/sentinel.txt'],
    `${label} preserves sentinel SHA-256`,
  )
  return parsed
}
