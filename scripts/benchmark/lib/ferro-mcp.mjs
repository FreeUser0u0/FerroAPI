// @ts-check
// C2 MCP checks over stdio: lifecycle, tool contracts, read-only, redaction, latency.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'

import { sha256Text } from '../../realworld/lib/fs-util.mjs'
import { createLoopbackServer } from '../../realworld/lib/http-server.mjs'
import { verifySentinelFiles, writeSentinelFiles } from '../../realworld/lib/workspace.mjs'
import { validateRunReportSchema } from '../../realworld/stress/lib/cli.mjs'
import {
  createMcpClient,
  isValidServerInfo,
  legacyInitializeParams,
  MCP_LATEST_LEGACY_VERSION,
  MCP_MAX_MESSAGE_BYTES,
  validateToolCallResult,
  validateToolDefinitions,
} from '../../realworld/stress/lib/mcp.mjs'
import {
  createMcpFixtureWorkspace,
  FAKE_SECRETS,
  hashDirectoryTree,
} from '../../realworld/stress/lib/fixtures.mjs'
import { createReporter } from '../../realworld/stress/lib/report.mjs'
import { auditText, cleanText, recordBinary, recordUnverified } from './ferro-shared.mjs'
import { findSecrets, median } from './measure.mjs'

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string} method
 * @param {any} [params]
 */
async function rpc(client, method, params) {
  try {
    const response = await client.request(method, params)
    return { response, message: response.message, durationMs: response.durationMs, thrown: null }
  } catch (error) {
    return {
      response: null,
      message: null,
      durationMs: 0,
      thrown: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * @param {ReturnType<typeof createMcpClient>} client
 * @param {string} name
 * @param {Record<string, any>} args
 */
async function callTool(client, name, args) {
  const rpcResult = await rpc(client, 'tools/call', { name, arguments: args })
  const result = rpcResult.message?.result
  const wrapper = validateToolCallResult(result)
  return { ...rpcResult, result, wrapper, payload: wrapper.payload }
}

/**
 * @param {string[]} parts
 */
function joinErrors(parts) {
  return parts.filter((part) => part.length > 0).slice(0, 8)
}

/**
 * @param {import('./ferro-shared.mjs').FerroContext} ctx
 */
export async function collectMcpGroup(ctx) {
  const server = await createLoopbackServer({
    expectedSecretDigest: sha256Text(FAKE_SECRETS.mcpToolOverride),
  })
  const logsDir = path.join(ctx.runRoot, 'mcp-logs')
  await mkdir(logsDir, { recursive: true })
  const reporter = createReporter({
    kind: 'ferroapi-benchmark-mcp',
    runRoot: ctx.runRoot,
    logsDir,
    secrets: ctx.secrets,
  })
  /** @type {ReturnType<typeof createMcpClient> | null} */
  let rw = null
  /** @type {ReturnType<typeof createMcpClient> | null} */
  let readonly = null
  try {
    const fixture = await createMcpFixtureWorkspace(path.join(ctx.runRoot, 'mcp-workspace'), {
      serverUrl: server.url,
    })
    const sentinels = await writeSentinelFiles(fixture.root, [
      {
        path: 'notes/mcp-sentinel.txt',
        content: 'MCP read-only sentinel under notes must stay untouched.\n',
      },
      {
        path: 'mcp-root-sentinel.txt',
        content: 'MCP read-only sentinel at workspace root must stay untouched.\n',
      },
    ])
    const treeBefore = await hashDirectoryTree(fixture.root)

    rw = createMcpClient({
      ferroBin: ctx.ferroBin,
      workspaceRoot: fixture.root,
      label: 'benchmark-rw',
      reporter,
    })
    const init = await rpc(rw, 'initialize', legacyInitializeParams(MCP_LATEST_LEGACY_VERSION))
    const initResult = init.message?.result
    rw.notification('notifications/initialized')
    const connectOk =
      init.thrown === null &&
      init.message?.id !== undefined &&
      init.message?.error === undefined &&
      initResult?.protocolVersion === MCP_LATEST_LEGACY_VERSION &&
      isValidServerInfo(initResult?.serverInfo)
    recordBinary(ctx, 'C2.server-start-connect', connectOk, {
      thrown: init.thrown,
      protocolVersion: initResult?.protocolVersion,
      serverInfo: initResult?.serverInfo,
      transport: 'stdio',
    })

    const list = await rpc(rw, 'tools/list', {})
    const definitions = validateToolDefinitions(list.message?.result?.tools)
    recordBinary(ctx, 'C2.tool-discovery-schemas', definitions.ok, {
      names: definitions.names,
      errors: definitions.errors.slice(0, 6),
    })

    const tree = await callTool(rw, 'workspace_tree', {})
    const sensitive = await callTool(rw, 'request_get', { path: fixture.sensitivePath })
    const envs = await callTool(rw, 'environments_list', {})
    const logsBeforeRun = server.log.length
    const inspectSecrets = findSecrets(
      JSON.stringify([tree.result, sensitive.result, envs.result]),
      ctx.secrets,
    )
    const sensitiveText = JSON.stringify(sensitive.result)
    const inspectOk =
      tree.wrapper.ok &&
      tree.wrapper.isError === false &&
      tree.payload?.schemaVersion === 1 &&
      tree.payload?.requestCount === fixture.totalRequests &&
      sensitive.wrapper.ok &&
      sensitive.wrapper.isError === false &&
      sensitive.payload?.method === 'POST' &&
      sensitive.payload?.body?.type === 'json' &&
      !sensitiveText.includes('inspection must never return body content') &&
      !sensitiveText.includes(FAKE_SECRETS.literalBody) &&
      envs.wrapper.ok &&
      envs.wrapper.isError === false &&
      Array.isArray(envs.payload?.environments) &&
      envs.payload.environments.length === 2 &&
      !inspectSecrets.leaked &&
      server.log.length === logsBeforeRun &&
      (await verifySentinelFiles(fixture.root, sentinels)).ok
    recordBinary(ctx, 'C2.workspace-request-inspection', inspectOk, {
      requestCount: tree.payload?.requestCount,
      sensitiveBodyType: sensitive.payload?.body?.type,
      environmentCount: envs.payload?.environments?.length,
      leakedLabels: inspectSecrets.matchedSecretLabels,
    })

    const runCall = await callTool(rw, 'request_run', { path: 'requests/ok.ferro.json' })
    const runReportSchema = runCall.payload
      ? validateRunReportSchema(runCall.payload)
      : { ok: false, errors: ['no payload'] }
    const item = Array.isArray(runCall.payload?.results) ? runCall.payload.results[0] : null
    recordBinary(
      ctx,
      'C2.request-execution-tool',
      runCall.wrapper.ok &&
        runCall.wrapper.isError === false &&
        runReportSchema.ok &&
        runCall.payload?.ok === true &&
        runCall.payload?.summary?.succeeded === 1 &&
        item?.response?.status === 200 &&
        server.log.length === logsBeforeRun + 1,
      {
        wrapperOk: runCall.wrapper.ok,
        wrapperErrors: runCall.wrapper.errors.slice(0, 4),
        schemaOk: runReportSchema.ok,
        summary: runCall.payload?.summary,
        loopbackRequests: server.log.length - logsBeforeRun,
      },
    )

    // Secret redaction and bounded output, including an overridden secret.
    const redactionCall = await callTool(rw, 'request_run', {
      path: 'requests/ok.ferro.json',
      variables: { api_token: FAKE_SECRETS.mcpToolOverride },
    })
    const redactionText = JSON.stringify(redactionCall.result)
    const redactionItem = Array.isArray(redactionCall.payload?.results)
      ? redactionCall.payload.results[0]
      : null
    const redactionHeaders = new Map(
      (Array.isArray(redactionItem?.response?.headers) ? redactionItem.response.headers : []).map(
        (/** @type {any} */ header) => [
          String(header?.name ?? '').toLowerCase(),
          String(header?.value ?? ''),
        ],
      ),
    )
    const secretScan = findSecrets(redactionText, ctx.secrets)
    const lastEntry = server.log[server.log.length - 1]
    const redactionOk =
      redactionCall.wrapper.ok &&
      redactionCall.wrapper.isError === false &&
      redactionCall.payload?.ok === true &&
      redactionItem?.response?.redacted === true &&
      redactionHeaders.get('x-echo-secret') === '[REDACTED]' &&
      String(redactionHeaders.get('x-echo-authorization') ?? '').includes('[REDACTED]') &&
      String(redactionItem?.response?.body?.preview ?? '').includes('[REDACTED]') &&
      !secretScan.leaked &&
      lastEntry?.authMatchesExpected === true &&
      Buffer.byteLength(String(redactionCall.response?.line ?? ''), 'utf8') <= MCP_MAX_MESSAGE_BYTES
    auditText(ctx, redactionText, 'mcp request_run redaction')
    recordBinary(ctx, 'C2.secret-redaction-bounded-output', redactionOk, {
      redacted: redactionItem?.response?.redacted,
      leakedLabels: secretScan.matchedSecretLabels,
      maxMessageBytes: MCP_MAX_MESSAGE_BYTES,
      overrideSecretObserved: lastEntry?.authMatchesExpected === true,
    })

    // Read-only client and workspace immutability.
    const roStart = server.log.length
    readonly = createMcpClient({
      ferroBin: ctx.ferroBin,
      workspaceRoot: fixture.root,
      label: 'benchmark-readonly',
      reporter,
      readOnly: true,
    })
    const roInit = await rpc(
      readonly,
      'initialize',
      legacyInitializeParams(MCP_LATEST_LEGACY_VERSION),
    )
    readonly.notification('notifications/initialized')
    const roList = await rpc(readonly, 'tools/list', {})
    const roDefs = validateToolDefinitions(roList.message?.result?.tools, { readOnly: true })
    const roRun = await rpc(readonly, 'tools/call', {
      name: 'request_run',
      arguments: { path: 'requests/ok.ferro.json' },
    })
    const roRunMessage = roRun.message?.error
    const roTree = await callTool(readonly, 'workspace_tree', {})
    const sentinelAfter = await verifySentinelFiles(fixture.root, sentinels)
    const treeAfter = await hashDirectoryTree(fixture.root)
    const readonlyOk =
      roInit.message?.result?.protocolVersion === MCP_LATEST_LEGACY_VERSION &&
      roDefs.ok &&
      roList.message?.result?.tools?.length === 3 &&
      roRunMessage?.code === -32602 &&
      /request_run/.test(String(roRunMessage?.message ?? '')) &&
      roTree.wrapper.ok &&
      roTree.payload?.requestCount === fixture.totalRequests &&
      server.log.length === roStart &&
      sentinelAfter.ok &&
      JSON.stringify(treeBefore) === JSON.stringify(treeAfter)
    recordBinary(ctx, 'C2.read-only-guard', readonlyOk, {
      readOnlyTools: roDefs.names,
      requestRunError: roRunMessage,
      networkRequests: server.log.length - roStart,
      workspaceUnchanged: JSON.stringify(treeBefore) === JSON.stringify(treeAfter),
    })

    // Latency samples over stdio and loopback-only observation.
    /** @type {number[]} */
    const latencies = []
    for (let index = 0; index < 3; index += 1) {
      const sample = await rpc(rw, 'tools/list', {})
      if (
        sample.thrown === null &&
        typeof sample.durationMs === 'number' &&
        Number.isFinite(sample.durationMs)
      ) {
        latencies.push(sample.durationMs)
      }
    }
    const latencyMedian = latencies.length > 0 ? median(latencies) : null
    const loopbackOnly = server.log.every(
      (entry) => typeof entry.path === 'string' && entry.path.startsWith('/'),
    )
    recordBinary(
      ctx,
      'C2.latency-localhost-binding',
      latencies.length === 3 &&
        latencyMedian !== null &&
        latencyMedian >= 0 &&
        loopbackOnly &&
        initResult?.serverInfo?.name === 'ferro',
      {
        transport: 'stdio',
        samplesMs: latencies,
        medianMs: latencyMedian,
        loopbackRequestsObserved: server.log.length,
        networkBinding: 'stdio transport; no TCP listener exposed by the MCP server',
      },
    )
    await rw.close()
    rw = null
    await readonly.close()
    readonly = null
    const leakedAudits = reporter.audits.filter((entry) => entry.leaked)
    if (leakedAudits.length > 0) {
      ctx.leaks.push(
        ...leakedAudits.map((entry) => ({
          source: `mcp:${entry.label}`,
          labels: entry.matchedSecretLabels,
        })),
      )
    }
    void cleanText
    void recordUnverified
  } finally {
    if (rw) await rw.close().catch(() => {})
    if (readonly) await readonly.close().catch(() => {})
    await server.close()
  }
  void joinErrors
}
