// @vitest-environment node
// @ts-check

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  FIDELITY_FIELDS,
  canonicalBodyKind,
  canonicalDisplayName,
  collectMcp,
  comparablePath,
  compareFidelityField,
  createFakeSecrets,
  createRedactor,
  evaluateHttpCheck,
  extractBrunoRequests,
  extractInsomniaRequests,
  extractOpenApiJsonRequests,
  extractOpenApiYamlRequests,
  extractPostmanRequests,
  flattenYaakExport,
  listSecretValues,
  measurePeakRssInvocation,
  parseSseJsonMessages,
  sampleFidelityArtifacts,
  scanFilesForSecrets,
  scanTextForSecrets,
  selectFidelityRequests,
  toYaakRequestPayload,
} from './yaak-driver.mjs'
import { BINARY_BYTES, JSON_PAYLOAD } from '../../realworld/lib/http-server.mjs'

/** @typedef {import('../../realworld/lib/exec.mjs').CommandResult} CommandResult */

/** @type {string[]} */
const tempDirs = []

/**
 * @param {string} prefix
 * @returns {Promise<string>}
 */
async function makeTempDir(prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

/**
 * @param {Partial<CommandResult>} overrides
 * @returns {CommandResult}
 */
function commandResult(overrides = {}) {
  return {
    command: overrides.command ?? 'mock',
    args: overrides.args ?? [],
    code: overrides.code ?? 0,
    signal: overrides.signal ?? null,
    stdout: overrides.stdout ?? '',
    stderr: overrides.stderr ?? '',
    durationMs: overrides.durationMs ?? 1,
    timedOut: overrides.timedOut ?? false,
    overflow: overrides.overflow ?? false,
    error: overrides.error ?? null,
  }
}

describe('fake secrets, redaction and scanning', () => {
  it('generates unique prefixed secrets and lists base64 basic credentials', () => {
    const first = createFakeSecrets()
    const second = createFakeSecrets()
    expect(first.token).toMatch(/^yaak-bench-token-[0-9a-f]{36}$/)
    expect(first.token).not.toBe(second.token)
    expect(first.basicUser).not.toBe(first.basicPassword)
    const values = listSecretValues(first)
    const labels = values.map((entry) => entry.label)
    expect(labels).toEqual([
      'token',
      'basicUser',
      'basicPassword',
      'basicBase64',
      'apiKey',
      'envValue',
    ])
    expect(values.find((entry) => entry.label === 'basicBase64')?.value).toBe(
      Buffer.from(`${first.basicUser}:${first.basicPassword}`, 'utf8').toString('base64'),
    )
  })

  it('redacts every secret value and reports scanned labels', () => {
    const secrets = createFakeSecrets()
    const redact = createRedactor(secrets)
    const text = `token=${secrets.token} user=${secrets.basicUser} pass=${secrets.basicPassword} key=${secrets.apiKey} env=${secrets.envValue}`
    const redacted = redact(text)
    expect(redacted).not.toContain(secrets.token)
    expect(redacted).not.toContain(secrets.basicUser)
    expect(redacted).not.toContain(secrets.apiKey)
    expect(redacted).toContain('[REDACTED]')
    expect(scanTextForSecrets(text, secrets)).toEqual(
      expect.arrayContaining(['token', 'basicUser', 'basicPassword', 'apiKey', 'envValue']),
    )
    expect(scanTextForSecrets(redacted, secrets)).toEqual([])
    const basicOnly = Buffer.from(`${secrets.basicUser}:${secrets.basicPassword}`, 'utf8').toString(
      'base64',
    )
    expect(scanTextForSecrets(`Authorization: Basic ${basicOnly}`, secrets)).toContain(
      'basicBase64',
    )
  })

  it('scans temp files and ignores missing files', async () => {
    const dir = await makeTempDir('ferro-yaak-scan-')
    const secrets = createFakeSecrets()
    const clean = path.join(dir, 'clean.txt')
    const dirty = path.join(dir, 'dirty.txt')
    await writeFile(clean, 'nothing secret here')
    await writeFile(dirty, `leaked ${secrets.envValue}`)
    const violations = await scanFilesForSecrets(
      [clean, dirty, path.join(dir, 'missing.txt')],
      secrets,
    )
    expect(violations).toEqual([dirty])
  })
})

describe('fidelity sampling and deterministic selection', () => {
  it('samples the five formats first-per-format in manifest order then fills', () => {
    const manifest = {
      artifacts: [
        { id: 'a1', expectedImportFormat: 'Swagger' },
        { id: 'a2', expectedImportFormat: 'OpenApi' },
        { id: 'a3', expectedImportFormat: 'Swagger' },
        { id: 'a4', expectedImportFormat: 'Postman' },
        { id: 'a5', expectedImportFormat: 'Insomnia' },
        { id: 'a6', expectedImportFormat: 'Bruno' },
        { id: 'a7', expectedImportFormat: 'OpenApi' },
      ],
    }
    const picked = sampleFidelityArtifacts(manifest)
    expect(picked.map((entry) => entry.id)).toEqual(['a1', 'a2', 'a4', 'a5', 'a6'])
    const short = sampleFidelityArtifacts({
      artifacts: [
        { id: 'only-swagger', expectedImportFormat: 'Swagger' },
        { id: 'other', expectedImportFormat: 'Postman' },
      ],
    })
    expect(short.map((entry) => entry.id)).toEqual(['only-swagger', 'other'])
  })

  it('selects indices 0, middle and last in folder/name code-unit order', () => {
    const requests = [
      { name: 'zeta', folderPath: 'b' },
      { name: 'beta', folderPath: 'a' },
      { name: 'alpha', folderPath: 'a' },
      { name: 'gamma', folderPath: 'a' },
    ]
    expect(selectFidelityRequests(requests).map((entry) => entry.name)).toEqual([
      'alpha',
      'gamma',
      'zeta',
    ])
    expect(selectFidelityRequests([{ name: 'one', folderPath: '' }])).toHaveLength(1)
    expect(
      selectFidelityRequests([
        { name: 'b', folderPath: 'a' },
        { name: 'a', folderPath: 'a' },
      ]).map((entry) => entry.name),
    ).toEqual(['a', 'b'])
    expect(selectFidelityRequests([])).toEqual([])
  })
})

const OPENAPI_YAML = [
  'openapi: 3.0.0',
  'info:',
  '  title: Sample',
  'servers:',
  '  - url: https://api.example.test/v1',
  'paths:',
  '  /pets:',
  '    get:',
  '      tags:',
  '        - pets',
  '      summary: List pets',
  '    post:',
  '      tags:',
  '        - pets',
  '      summary: Create pet',
  '  /pets/{id}:',
  '    get:',
  '      tags:',
  '        - pets',
  '      summary: Get pet',
  '',
].join('\n')

const OPENAPI_JSON = {
  openapi: '3.0.0',
  servers: [{ url: 'https://api.example.test/v2' }],
  paths: {
    '/orders': {
      get: { tags: ['orders'], summary: 'List orders' },
      post: { tags: ['orders'], summary: 'Create order' },
    },
    '/orders/{id}': {
      get: { tags: ['orders'], summary: 'Get order' },
    },
  },
}

const POSTMAN_COLLECTION = {
  info: {
    name: 'Sample',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  item: [
    {
      name: 'Pet Ops',
      item: [
        {
          name: 'List pets',
          request: {
            method: 'GET',
            url: {
              raw: 'https://api.example.test/v4/pets?limit=10',
              query: [{ key: 'limit', value: '10' }],
            },
            header: [{ key: 'X-Trace', value: 'abc' }],
          },
        },
        {
          name: 'Get pet',
          request: {
            method: 'GET',
            url: 'https://api.example.test/v4/pets/1',
            auth: { type: 'bearer' },
          },
        },
        {
          name: 'Create pet',
          request: {
            method: 'POST',
            url: 'https://api.example.test/v4/pets',
            header: [{ key: 'Content-Type', value: 'application/json' }],
            body: { mode: 'raw', raw: '{"name":"fido"}', options: { raw: { language: 'json' } } },
          },
        },
      ],
    },
  ],
}

const INSOMNIA_RESOURCES = [
  { _id: 'wrk_1', _type: 'workspace', name: 'Sample' },
  { _id: 'fld_1', _type: 'request_group', name: 'Store', parentId: 'wrk_1' },
  {
    _id: 'req_1',
    _type: 'request',
    parentId: 'fld_1',
    name: 'List items',
    method: 'GET',
    url: 'https://api.example.test/v4/items',
    headers: [{ name: 'Accept', value: 'application/json' }],
  },
  {
    _id: 'req_2',
    _type: 'request',
    parentId: 'fld_1',
    name: 'Get item',
    method: 'GET',
    url: 'https://api.example.test/v4/items/1',
  },
  {
    _id: 'req_3',
    _type: 'request',
    parentId: 'fld_1',
    name: 'Create item',
    method: 'POST',
    url: 'https://api.example.test/v4/items',
    body: { mimeType: 'application/json', text: '{}' },
    authentication: { type: 'bearer' },
  },
]

describe('source format extraction', () => {
  it('extracts OpenAPI YAML operations with sections, folders and names', () => {
    const requests = extractOpenApiYamlRequests(OPENAPI_YAML)
    expect(requests).toHaveLength(3)
    expect(requests[0]).toMatchObject({
      name: 'List pets',
      folderPath: 'pets',
      method: 'GET',
      url: 'https://api.example.test/v1/pets',
      protocol: 'http',
    })
    expect(requests[2]).toMatchObject({
      name: 'Get pet',
      method: 'GET',
      url: 'https://api.example.test/v1/pets/{id}',
    })
  })

  it('extracts OpenAPI/Swagger JSON operations', () => {
    const requests = extractOpenApiJsonRequests(OPENAPI_JSON)
    expect(requests.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      'GET https://api.example.test/v2/orders',
      'POST https://api.example.test/v2/orders',
      'GET https://api.example.test/v2/orders/{id}',
    ])
    expect(requests[0].folderPath).toBe('orders')
    expect(requests[1].bodyKind).toBe('none')
    expect(requests[1].authType).toBe('none')
    expect(extractOpenApiJsonRequests({})).toEqual([])
  })

  it('extracts Swagger 2 base paths, parameters, bodies and security from JSON and YAML', () => {
    const swagger = {
      swagger: '2.0',
      host: 'petstore.example.test',
      basePath: '/v2',
      schemes: ['https'],
      consumes: ['application/json'],
      securityDefinitions: {
        petstore_auth: { type: 'oauth2' },
        api_key: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      security: [{ petstore_auth: ['write:pets'] }],
      parameters: {
        sharedLimit: { name: 'limit', in: 'query' },
      },
      paths: {
        '/pet': {
          post: {
            tags: ['pet'],
            summary: 'Add a new pet to the store.',
            parameters: [
              { name: 'trace', in: 'header' },
              { $ref: '#/parameters/sharedLimit' },
              { name: 'filter', in: 'query' },
              { name: 'body', in: 'body', schema: { type: 'object' } },
            ],
          },
        },
        '/pet/{petId}/upload': {
          post: {
            tags: ['pet'],
            summary: 'Uploads an image',
            consumes: ['multipart/form-data'],
            parameters: [
              { name: 'petId', in: 'path' },
              { name: 'file', in: 'formData' },
            ],
            security: [],
          },
        },
      },
    }
    const jsonRequests = extractOpenApiJsonRequests(swagger)
    expect(jsonRequests).toHaveLength(2)
    expect(jsonRequests[0]).toMatchObject({
      name: 'Add a new pet to the store',
      folderPath: 'pet',
      method: 'POST',
      url: 'https://petstore.example.test/v2/pet',
      basePath: '/v2',
      headerNames: ['trace'],
      queryNames: ['filter'],
      bodyKind: 'json',
      authType: 'bearer',
      authPresent: true,
    })
    expect(jsonRequests[1]).toMatchObject({
      name: 'Uploads an image',
      url: 'https://petstore.example.test/v2/pet/{{petId}}/upload',
      bodyKind: 'multipart',
      authType: 'none',
      authPresent: false,
    })

    const yaml = [
      'swagger: "2.0"',
      'host: petstore.example.test',
      'basePath: /v2',
      'schemes:',
      '  - https',
      'paths:',
      '  /pet:',
      '    post:',
      '      tags:',
      '        - pet',
      '      summary: "Add a new pet to the store."',
      '      parameters:',
      '        - name: trace',
      '          in: header',
      '        - name: body',
      '          in: body',
      '          schema:',
      '            type: object',
      '      responses:',
      '        "200":',
      '          description: ok',
      '',
    ].join('\n')
    const yamlRequests = extractOpenApiYamlRequests(yaml)
    expect(yamlRequests).toHaveLength(1)
    expect(yamlRequests[0]).toMatchObject({
      name: 'Add a new pet to the store',
      method: 'POST',
      url: 'https://petstore.example.test/v2/pet',
      basePath: '/v2',
      headerNames: ['trace'],
      bodyKind: 'json',
      authType: 'none',
    })
  })

  it('parses YAML block scalars, quoted keys, inline arrays and comments', () => {
    const yaml = [
      'openapi: 3.0.3',
      'info:',
      '  title: Spec with comments # trailing comment',
      'servers:',
      '  - url: https://api.example.test/v1',
      'paths:',
      '  "/pets/{id}":',
      '    put:',
      '      tags: [pets]',
      '      summary: "Update pet"',
      '      requestBody:',
      '        content:',
      '          application/json:',
      '            schema: { type: object }',
      '      parameters:',
      '        - name: id',
      '          in: path',
      '        - name: dryRun',
      '          in: query',
      '      description: |',
      '        line one',
      '        line two',
      '',
    ].join('\n')
    const requests = extractOpenApiYamlRequests(yaml)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      name: 'Update pet',
      folderPath: 'pets',
      method: 'PUT',
      url: 'https://api.example.test/v1/pets/{{id}}',
      basePath: '/v1',
      queryNames: ['dryRun'],
      bodyKind: 'json',
    })
    expect(extractOpenApiYamlRequests('not: [valid')).toEqual([])
  })

  it('extracts Postman collection folders, headers, queries, body and auth', () => {
    const requests = extractPostmanRequests(POSTMAN_COLLECTION)
    expect(requests).toHaveLength(3)
    expect(requests[0]).toMatchObject({
      name: 'List pets',
      folderPath: 'Pet Ops',
      method: 'GET',
      url: 'https://api.example.test/v4/pets?limit=10',
      headerNames: ['x-trace'],
      queryNames: ['limit'],
      bodyKind: 'none',
      authType: 'none',
    })
    expect(requests[1]).toMatchObject({ name: 'Get pet', authType: 'bearer', authPresent: true })
    expect(requests[2]).toMatchObject({
      name: 'Create pet',
      method: 'POST',
      bodyKind: 'json',
      bodyText: '{"name":"fido"}',
    })
    expect(requests[1].examplesCount).toBe(0)
    expect(extractPostmanRequests({})).toEqual([])
  })

  it('extracts Insomnia resources with folder paths', () => {
    const requests = extractInsomniaRequests(INSOMNIA_RESOURCES)
    expect(requests).toHaveLength(3)
    expect(requests[0]).toMatchObject({
      name: 'List items',
      folderPath: 'Store',
      method: 'GET',
      headerNames: ['accept'],
      bodyKind: 'none',
      authType: 'none',
    })
    expect(requests[2]).toMatchObject({ name: 'Create item', bodyKind: 'json', authType: 'bearer' })
    expect(requests[1].bodyKind).toBe('none')
    expect(extractInsomniaRequests([])).toEqual([])
  })

  it('extracts Bruno .bru requests from directories', async () => {
    const dir = await makeTempDir('ferro-yaak-bruno-')
    const collection = path.join(dir, 'collection')
    await mkdir(path.join(collection, 'Store'), { recursive: true })
    await mkdir(path.join(collection, 'environments'), { recursive: true })
    await writeFile(path.join(collection, 'collection.bru'), 'meta {\n  name: Sample\n}\n')
    await writeFile(path.join(collection, 'environments', 'Dev.bru'), 'vars {\n  key: value\n}\n')
    await writeFile(
      path.join(collection, 'Store', 'List.bru'),
      [
        'meta {',
        '  name: List orders',
        '  type: http',
        '}',
        'get {',
        '  url: https://api.example.test/v5/orders',
        '  body: none',
        '  auth: none',
        '}',
        'headers {',
        '  Accept: application/json',
        '}',
        '',
      ].join('\n'),
    )
    await writeFile(
      path.join(collection, 'Store', 'Create.bru'),
      [
        'meta {',
        '  name: Create order',
        '  type: http',
        '}',
        'post {',
        '  url: https://api.example.test/v5/orders',
        '  body: json',
        '  auth: none',
        '}',
        'body:json {',
        '{"item":"x"}',
        '}',
        '',
      ].join('\n'),
    )
    const requests = await extractBrunoRequests(collection)
    expect(requests).toHaveLength(2)
    const listRequest = requests.find((entry) => entry.name === 'List orders')
    const createRequest = requests.find((entry) => entry.name === 'Create order')
    expect(listRequest).toMatchObject({
      name: 'List orders',
      folderPath: 'Store',
      method: 'GET',
      url: 'https://api.example.test/v5/orders',
      headerNames: ['accept'],
      bodyKind: 'none',
      authType: 'none',
    })
    expect(createRequest).toMatchObject({ name: 'Create order', method: 'POST', bodyKind: 'json' })
  })
})

describe('Yaak export flattening and field comparison', () => {
  const workspaceId = 'ws_1'
  const exportDocument = {
    yaakVersion: '2026.9.1',
    yaakSchema: 4,
    resources: {
      workspaces: { ws_1: { id: 'ws_1', name: 'Bench' } },
      folders: [
        { id: 'f1', workspaceId, name: 'Pet Ops' },
        { id: 'f2', workspaceId, name: 'Nested', folderId: 'f1' },
      ],
      httpRequests: [
        {
          id: 'r1',
          workspaceId,
          folderId: 'f2',
          model: 'http_request',
          name: 'List pets',
          method: 'get',
          url: 'https://api.example.test/v4/pets?limit=10',
          headers: [{ name: 'X-Trace', value: 'abc', enabled: true }],
          urlParameters: [{ name: 'limit', value: '10', enabled: true }],
          bodyType: 'application/json',
          body: { text: '{"a":1}' },
          authenticationType: 'bearer',
          authentication: { token: '${[ token ]}' },
        },
        {
          id: 'r2',
          workspaceId: 'other_ws',
          name: 'Other workspace',
          method: 'GET',
          url: 'https://ignored.example.test/',
        },
      ],
      environments: [{ id: 'e1', workspaceId, name: 'Local' }],
    },
  }

  it('flattens requests for one workspace with folder paths and normalized fields', () => {
    const imported = flattenYaakExport(exportDocument, workspaceId)
    expect(imported).toHaveLength(1)
    expect(imported[0]).toMatchObject({
      id: 'r1',
      name: 'List pets',
      folderPath: 'Pet Ops/Nested',
      method: 'GET',
      url: 'https://api.example.test/v4/pets?limit=10',
      headerNames: ['x-trace'],
      queryNames: ['limit'],
      bodyKind: 'json',
      bodyText: '{"a":1}',
      authType: 'bearer',
      authPresent: true,
      variables: ['token'],
      protocol: 'http',
    })
    expect(flattenYaakExport({}, workspaceId)).toEqual([])
    const bodyFallback = flattenYaakExport(
      {
        resources: {
          workspaces: { ws_1: {} },
          httpRequests: [
            {
              id: 'r3',
              workspaceId,
              name: 'Fallback body',
              method: 'POST',
              url: 'https://api.example.test/form',
              bodyType: '',
              body: {
                type: 'application/x-www-form-urlencoded',
                form: [{ name: 'a', value: '1' }],
              },
            },
          ],
        },
      },
      workspaceId,
    )
    expect(bodyFallback[0]).toMatchObject({ bodyKind: 'form', bodyText: 'a=1' })
  })

  it('canonicalizes paths, display names, body and auth kinds for fidelity comparison', () => {
    expect(comparablePath('https://api.example.test/v2/pet/%7BpetId%7D/', '/v2')).toBe(
      '/pet/{petId}',
    )
    expect(comparablePath('{{baseUrl}}/pet/:id', '/v2')).toBe('/pet/{id}')
    expect(comparablePath('${[baseUrl]}/pet/{id}', '/v2')).toBe('/pet/{id}')
    expect(comparablePath('{{baseUrl}}/pet', '/v2')).toBe('/pet')
    expect(canonicalDisplayName('Add a new pet to the store. ')).toBe('Add a new pet to the store')
    expect(canonicalBodyKind('xml')).toBe('text')
    expect(canonicalBodyKind('formUrlEncoded')).toBe('form')
    expect(canonicalBodyKind('openIdConnect')).toBe('bearer')
    const source = {
      name: 'Add a new pet to the store.',
      folderPath: 'pet',
      method: 'POST',
      url: 'https://petstore.example.test/v2/pet',
      basePath: '/v2',
      headerNames: ['trace'],
      queryNames: ['limit'],
      bodyKind: 'json',
      bodyText: '',
      authType: 'oauth2',
      authPresent: true,
      variables: [],
      examplesCount: 0,
      environmentRefs: [],
      protocol: 'http',
    }
    const imported = {
      id: 'imported-1',
      name: 'Add a new pet to the store',
      folderPath: 'pet',
      method: 'POST',
      url: '{{baseUrl}}/pet',
      headerNames: ['trace'],
      queryNames: ['limit'],
      bodyKind: 'json',
      bodyText: '',
      authType: 'bearer',
      authPresent: true,
      variables: ['baseUrl'],
      examplesCount: 0,
      environmentRefs: ['baseUrl'],
      protocol: 'http',
    }
    for (const field of [
      'url-path',
      'body',
      'auth',
      'names',
      'folders',
      'headers',
      'query-params',
    ]) {
      expect(compareFidelityField(field, source, imported).passed, field).toBe(true)
    }
    expect(compareFidelityField('names', { ...source, name: 'Other' }, imported).passed).toBe(false)
  })

  it('compares every fidelity field and reports positive mismatches', () => {
    const source = {
      name: 'List pets',
      folderPath: 'Pet Ops/Nested',
      method: 'GET',
      url: 'https://api.example.test/v4/pets?limit=10',
      headerNames: ['x-trace'],
      queryNames: ['limit'],
      bodyKind: 'json',
      bodyText: '{"a":1}',
      authType: 'bearer',
      authPresent: true,
      variables: ['token'],
      examplesCount: 0,
      environmentRefs: [],
      protocol: 'http',
    }
    const imported = flattenYaakExport(exportDocument, workspaceId)[0]
    expect(imported).toBeDefined()
    if (!imported) {
      return
    }
    for (const field of FIDELITY_FIELDS) {
      expect(compareFidelityField(field, source, imported).passed, field).toBe(true)
    }
    expect(compareFidelityField('method', { ...source, method: 'POST' }, imported).passed).toBe(
      false,
    )
    expect(
      compareFidelityField(
        'url-path',
        { ...source, url: 'https://api.example.test/v4/other' },
        imported,
      ).passed,
    ).toBe(false)
    expect(
      compareFidelityField('headers', { ...source, headerNames: ['missing'] }, imported).passed,
    ).toBe(false)
    expect(
      compareFidelityField('query-params', { ...source, queryNames: ['missing'] }, imported).passed,
    ).toBe(false)
    expect(compareFidelityField('body', { ...source, bodyKind: 'text' }, imported).passed).toBe(
      false,
    )
    expect(compareFidelityField('auth', { ...source, authType: 'basic' }, imported).passed).toBe(
      false,
    )
    expect(compareFidelityField('auth', { ...source, authType: 'none' }, imported).passed).toBe(
      false,
    )
    expect(
      compareFidelityField('variables', { ...source, variables: ['missing'] }, imported).passed,
    ).toBe(false)
    expect(
      compareFidelityField('folders', { ...source, folderPath: 'Other' }, imported).passed,
    ).toBe(false)
    expect(compareFidelityField('names', { ...source, name: 'Other' }, imported).passed).toBe(false)
    expect(compareFidelityField('examples', { ...source, examplesCount: 2 }, imported).passed).toBe(
      false,
    )
    expect(
      compareFidelityField('protocol-request-type', { ...source, protocol: 'graphql' }, imported)
        .passed,
    ).toBe(false)
    expect(compareFidelityField('environment-references', source, imported).passed).toBe(true)
    expect(compareFidelityField('body', { ...source, bodyKind: '' }, imported).passed).toBe(true)
    expect(compareFidelityField('auth', { ...source, authType: '' }, imported).passed).toBe(true)
  })
})

describe('request payload translation and HTTP evaluation', () => {
  const base = {
    workspaceId: 'ws_1',
    name: 'Fixture',
    baseUrl: 'http://127.0.0.1:5555',
    secret: 'yaak-bench-token-test',
    fixtureDir: 'C:/fixtures',
  }

  it('translates JSON, form, multipart, GraphQL, auth and settings fixtures', () => {
    const json = toYaakRequestPayload({
      ...base,
      fixture: {
        method: 'post',
        url: '{{base_url}}/echo',
        body: { type: 'json', raw: '{"a":1}' },
        auth: { type: 'bearer' },
        settings: { followRedirects: false, timeoutMs: 150 },
      },
    })
    expect(json).toMatchObject({
      workspaceId: 'ws_1',
      name: 'Fixture',
      method: 'POST',
      url: 'http://127.0.0.1:5555/echo',
      bodyType: 'application/json',
      body: { text: '{"a":1}' },
      authenticationType: 'bearer',
      authentication: { token: 'yaak-bench-token-test' },
      settingFollowRedirects: { enabled: true, value: false },
      settingRequestTimeout: { enabled: true, value: 150 },
    })
    expect(json.headers).toEqual([
      { name: 'Content-Type', value: 'application/json', enabled: true },
    ])

    const form = toYaakRequestPayload({
      ...base,
      fixture: {
        method: 'PATCH',
        url: '{{base_url}}/echo',
        body: {
          type: 'formUrlEncoded',
          fields: [
            { key: 'alpha', value: 'one', enabled: true },
            { key: 'off', value: 'x', enabled: false },
          ],
        },
      },
    })
    expect(form.bodyType).toBe('application/x-www-form-urlencoded')
    expect(form.body).toEqual({
      form: [
        { name: 'alpha', value: 'one', enabled: true },
        { name: 'off', value: 'x', enabled: false },
      ],
    })
    expect(form.authenticationType).toBe('none')

    const multipart = toYaakRequestPayload({
      ...base,
      fixture: {
        method: 'POST',
        url: '{{base_url}}/multipart',
        body: {
          type: 'multipart',
          fields: [
            { key: 'note', value: 'hi', enabled: true, kind: 'text' },
            {
              key: 'upload',
              value: '',
              enabled: true,
              kind: 'file',
              filePath: 'fixtures/upload.txt',
            },
          ],
        },
      },
    })
    expect(multipart.bodyType).toBe('multipart/form-data')
    expect(multipart.body?.form?.[0]).toMatchObject({ name: 'note', value: 'hi' })
    expect(multipart.body?.form?.[1]).toMatchObject({
      name: 'upload',
      contentType: 'text/plain',
    })
    expect(String(multipart.body?.form?.[1]?.file)).toMatch(/fixtures[\\/]upload\.txt$/)

    const graphql = toYaakRequestPayload({
      ...base,
      fixture: {
        method: 'POST',
        url: '{{graphql_url}}',
        body: { type: 'graphql', query: 'query Q { a }', variables: '{"x":1}', operationName: 'Q' },
      },
    })
    expect(graphql.url).toBe('http://127.0.0.1:5555/graphql')
    expect(graphql.bodyType).toBe('graphql')
    expect(graphql.body).toEqual({
      query: 'query Q { a }',
      variables: '{"x":1}',
      operationName: 'Q',
    })

    const text = toYaakRequestPayload({
      ...base,
      fixture: { method: 'PUT', url: '{{base_url}}/echo', body: { type: 'text', raw: 'hello' } },
    })
    expect(text.bodyType).toBe('other')
    expect(text.body).toEqual({ text: 'hello' })
  })

  it('evaluates loopback HTTP checks from stored responses', () => {
    const secrets = createFakeSecrets()
    const send = commandResult()
    const okJson = evaluateHttpCheck('get-json', {
      response: { status: 200, elapsed: 5, error: null },
      body: Buffer.from(JSON.stringify(JSON_PAYLOAD)),
      sendResult: send,
      secrets,
    })
    expect(okJson.passed).toBe(true)
    expect(
      evaluateHttpCheck('get-json', {
        response: { status: 200 },
        body: Buffer.from('{"ok":false}'),
        sendResult: send,
        secrets,
      }).passed,
    ).toBe(false)

    expect(
      evaluateHttpCheck('status-404', {
        response: { status: 404 },
        body: Buffer.from('{"status":404}'),
        sendResult: send,
        secrets,
      }).passed,
    ).toBe(true)

    expect(
      evaluateHttpCheck('binary', {
        response: {
          status: 200,
          headers: [{ name: 'content-type', value: 'application/octet-stream' }],
        },
        body: BINARY_BYTES,
        sendResult: send,
        secrets,
      }).passed,
    ).toBe(true)

    const leaked = evaluateHttpCheck('secret-redaction', {
      response: {
        status: 200,
        headers: [{ name: 'x-echo-secret', value: secrets.token }],
      },
      body: Buffer.from(JSON.stringify({ echoedAuthorization: `Bearer ${secrets.token}` })),
      sendResult: send,
      secrets,
    })
    expect(leaked.passed).toBe(false)
    expect(leaked.detail).toContain('secretLeak=yes')
    const redacted = evaluateHttpCheck('secret-redaction', {
      response: { status: 200, headers: [{ name: 'x-echo-secret', value: '[REDACTED]' }] },
      body: Buffer.from('{"echoedAuthorization":"Bearer [REDACTED]"}'),
      sendResult: send,
      secrets,
    })
    expect(redacted.passed).toBe(true)
    expect(redacted.detail).toContain('secretLeak=no')

    expect(
      evaluateHttpCheck('timeout', {
        response: { status: 0, elapsed: 150, error: 'request timed out after 150ms' },
        body: Buffer.alloc(0),
        sendResult: commandResult({ code: 1, stderr: 'Error: timed out' }),
        secrets,
      }).passed,
    ).toBe(true)
    expect(
      evaluateHttpCheck('timeout', {
        response: { status: 0, elapsed: 150, error: 'panic: stack overflow' },
        body: Buffer.alloc(0),
        sendResult: commandResult({ code: 1 }),
        secrets,
      }).passed,
    ).toBe(false)

    expect(
      evaluateHttpCheck('redirect-no-follow', {
        response: { status: 302, headers: [{ name: 'location', value: '/json' }] },
        body: Buffer.from('redirecting'),
        sendResult: send,
        secrets,
      }).passed,
    ).toBe(true)
    expect(
      evaluateHttpCheck('unknown-slug', {
        response: { status: 200 },
        body: Buffer.from(''),
        sendResult: send,
        secrets,
      }),
    ).toEqual({ passed: false, detail: 'No evaluator for P1.unknown-slug' })
  })
})

describe('live MCP probe mapping (C2)', () => {
  const C2_IDS = [
    'C2.server-start-connect',
    'C2.tool-discovery-schemas',
    'C2.workspace-request-inspection',
    'C2.request-execution-tool',
    'C2.read-only-guard',
    'C2.secret-redaction-bounded-output',
    'C2.latency-localhost-binding',
  ]

  /**
   * Build a mock Streamable HTTP MCP fetch implementation backed by state.
   * @param {{
   *   secrets: ReturnType<typeof createFakeSecrets>,
   *   leakSecret?: boolean,
   *   readOnlyHint?: boolean,
   *   omitTools?: string[],
   *   largeOutputChars?: number,
   *   omitWorkspaceList?: boolean,
   *   toolErrorFor?: string[],
   * }} options
   */
  function createMcpFetch(options) {
    const leakSecret = options.leakSecret === true
    const omitTools = new Set(options.omitTools ?? [])
    const toolErrors = new Set(options.toolErrorFor ?? [])
    const largeOutputChars = options.largeOutputChars ?? 900
    const workspaceId = 'wk_test'
    /** @type {{ requests: any[], largeRequested: boolean, deleteCalls: number }} */
    const state = {
      requests: [
        {
          id: 'rq_existing',
          workspaceId,
          name: 'Existing',
          method: 'GET',
          url: 'http://127.0.0.1:9/',
        },
      ],
      largeRequested: false,
      deleteCalls: 0,
    }
    /** @type {Record<string, string>} */
    const allToolNames = {
      show_toast: 'Show toast',
      list_http_requests: 'List requests',
      get_http_request: 'Get request',
      send_http_request: 'Send request',
      create_http_request: 'Create request',
      update_http_request: 'Update request',
      delete_http_request: 'Delete request',
      list_folders: 'List folders',
      get_folder: 'Get folder',
      create_folder: 'Create folder',
      update_folder: 'Update folder',
      delete_folder: 'Delete folder',
      get_workspace_id: 'Get workspace id',
      get_environment_id: 'Get environment id',
      list_workspaces: 'List workspaces',
    }
    const toolList = Object.entries(allToolNames)
      .filter(([name]) => !omitTools.has(name))
      .map(([name, title]) => ({
        name,
        title,
        description: title,
        inputSchema: { type: 'object', properties: {} },
        ...(options.readOnlyHint === true && name === 'list_http_requests'
          ? { annotations: { readOnlyHint: true } }
          : {}),
      }))

    /**
     * @param {number | string | null} id
     * @param {any} result
     * @param {number} [status]
     */
    const jsonResponse = (id, result, status = 200) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
        status,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-test' },
      })

    /** @param {any} payload */
    const callResult = (payload) => {
      const name = String(payload.params?.name ?? '')
      const args = payload.params?.arguments ?? {}
      if (toolErrors.has(name)) {
        return { isError: true, content: [{ type: 'text', text: `Error: ${name} failed` }] }
      }
      if (name === 'list_workspaces') {
        return {
          content: [
            { type: 'text', text: JSON.stringify([{ id: workspaceId, name: 'Bench workspace' }]) },
          ],
        }
      }
      if (name === 'get_workspace_id') {
        return { content: [{ type: 'text', text: workspaceId }] }
      }
      if (name === 'list_http_requests') {
        return { content: [{ type: 'text', text: JSON.stringify(state.requests) }] }
      }
      if (name === 'create_http_request') {
        const id = `rq_probe_${state.requests.length + 1}`
        state.requests.push({ ...args, id, workspaceId })
        return { content: [{ type: 'text', text: JSON.stringify({ ...args, id, workspaceId }) }] }
      }
      if (name === 'get_http_request') {
        const found = state.requests.find((entry) => entry.id === args.id)
        if (!found) {
          return { isError: true, content: [{ type: 'text', text: 'HTTP request not found' }] }
        }
        const returned = leakSecret
          ? found
          : {
              ...found,
              headers: (found.headers ?? []).map((/** @type {any} */ header) => ({
                ...header,
                value: '[REDACTED]',
              })),
            }
        return { content: [{ type: 'text', text: JSON.stringify(returned) }] }
      }
      if (name === 'update_http_request') {
        const index = state.requests.findIndex((entry) => entry.id === args.id)
        if (index < 0) {
          return { isError: true, content: [{ type: 'text', text: 'HTTP request not found' }] }
        }
        state.requests[index] = { ...state.requests[index], ...args }
        return {
          content: [{ type: 'text', text: JSON.stringify(state.requests[index]) }],
        }
      }
      if (name === 'delete_http_request') {
        state.deleteCalls += 1
        const index = state.requests.findIndex((entry) => entry.id === args.id)
        if (index < 0) {
          return { isError: true, content: [{ type: 'text', text: 'HTTP request not found' }] }
        }
        const [removed] = state.requests.splice(index, 1)
        return {
          content: [
            {
              type: 'text',
              text: `Deleted: ${String(removed?.name ?? '')} (${String(removed?.id ?? '')})`,
            },
          ],
        }
      }
      if (name === 'send_http_request') {
        const found = state.requests.find((entry) => entry.id === args.id)
        if (!found) {
          return { isError: true, content: [{ type: 'text', text: 'HTTP request not found' }] }
        }
        const authHeader = (found.headers ?? []).find(
          (/** @type {any} */ header) =>
            String(header?.name ?? '').toLowerCase() === 'authorization',
        )
        const requestHeaders = authHeader
          ? [{ name: authHeader.name, value: leakSecret ? authHeader.value : '[REDACTED]' }]
          : []
        if (String(found.url ?? '').endsWith('/large')) {
          state.largeRequested = true
          const result = {
            model: 'http_response',
            status: 200,
            elapsed: 12,
            contentLength: 1024 * 1024 + 17,
            requestHeaders,
            headers: [],
          }
          const text = JSON.stringify(result)
          const padded =
            options.largeOutputChars !== undefined && largeOutputChars > text.length
              ? JSON.stringify({ ...result, padding: 'x'.repeat(largeOutputChars - text.length) })
              : text
          return { content: [{ type: 'text', text: padded }] }
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                model: 'http_response',
                status: 200,
                elapsed: 4,
                contentLength: 262144,
                requestHeaders,
                headers: [],
              }),
            },
          ],
        }
      }
      return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] }
    }

    /** @type {any} */
    const fetchFn = async (/** @type {string} */ _url, /** @type {RequestInit} */ init) => {
      const payload = JSON.parse(String(init?.body ?? '{}'))
      if (payload.method === 'initialize') {
        return jsonResponse(payload.id, {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'yaak-mcp-server', version: '0.1.0' },
        })
      }
      if (payload.method === 'notifications/initialized') {
        return new Response('', {
          status: 202,
          headers: { 'mcp-session-id': 'sess-test' },
        })
      }
      if (payload.method === 'tools/list') {
        return jsonResponse(payload.id, { tools: toolList })
      }
      if (payload.method === 'tools/call') {
        const result = callResult(payload)
        return jsonResponse(payload.id, result)
      }
      return jsonResponse(payload.id, null, 400)
    }
    return { fetchFn, state }
  }

  /**
   * @param {any} fetchFn
   * @param {ReturnType<typeof createFakeSecrets>} secrets
   * @param {Partial<{ mcpUrl: string, mcpReady: boolean }>} [extra]
   */
  function mcpContext(fetchFn, secrets, extra = {}) {
    return /** @type {any} */ ({
      mcpUrl: extra.mcpUrl ?? 'http://127.0.0.1:64343/mcp',
      mcpReady: extra.mcpReady,
      baseUrl: 'http://127.0.0.1:55555',
      fetchFn,
      secrets,
      observations: [],
      runId: 'run-test',
      nowIso: () => '2026-12-21T00:00:00.000Z',
    })
  }

  /**
   * @param {any[]} observations
   * @returns {Map<string, any>}
   */
  function byCheckId(observations) {
    return new Map(observations.map((entry) => [entry.checkId, entry]))
  }

  it('derives passing connect/tools/execution/inspection/latency and honest failures for guard and redaction', async () => {
    const secrets = createFakeSecrets()
    const { fetchFn, state } = createMcpFetch({ secrets, leakSecret: true })
    const ctx = mcpContext(fetchFn, secrets, { mcpReady: true })
    await collectMcp(ctx)
    expect(ctx.observations).toHaveLength(7)
    expect(ctx.observations.map((/** @type {any} */ entry) => entry.checkId)).toEqual(C2_IDS)
    const checks = byCheckId(ctx.observations)
    expect(checks.get('C2.server-start-connect').status).toBe('pass')
    expect(checks.get('C2.server-start-connect').detail).toContain('protocol 2025-03-26')
    expect(checks.get('C2.server-start-connect').detail).toContain('--mcp-ready=true')
    expect(checks.get('C2.tool-discovery-schemas').status).toBe('pass')
    expect(checks.get('C2.tool-discovery-schemas').detail).toContain('15 tools')
    expect(checks.get('C2.workspace-request-inspection').status).toBe('pass')
    expect(checks.get('C2.workspace-request-inspection').detail).toContain(
      'before=1, afterCreate=2, afterCleanup=1',
    )
    expect(checks.get('C2.request-execution-tool').status).toBe('pass')
    expect(checks.get('C2.request-execution-tool').detail).toContain('status=200')
    expect(checks.get('C2.latency-localhost-binding').status).toBe('pass')
    expect(checks.get('C2.read-only-guard').status).toBe('fail')
    expect(checks.get('C2.read-only-guard').detail).toContain('no read-only guard exists')
    expect(checks.get('C2.secret-redaction-bounded-output').status).toBe('fail')
    expect(checks.get('C2.secret-redaction-bounded-output').detail).toContain(
      'fake token plaintext=yes',
    )
    expect(checks.get('C2.secret-redaction-bounded-output').detail).toContain('requestHeaders')
    expect(checks.get('C2.secret-redaction-bounded-output').detail).toContain('bounded=yes')
    expect(checks.get('C2.secret-redaction-bounded-output').detail).toContain('fullBodyPresent=no')
    expect(state.requests.map((entry) => entry.id)).toEqual(['rq_existing'])
    expect(state.largeRequested).toBe(true)
    expect(state.deleteCalls).toBe(1)
    for (const observation of ctx.observations) {
      for (const value of listSecretValues(secrets)) {
        expect(observation.detail).not.toContain(value.value)
      }
    }
  })

  it('passes read-only-guard on readOnlyHint and redaction when outputs are clean and bounded', async () => {
    const secrets = createFakeSecrets()
    const { fetchFn } = createMcpFetch({
      secrets,
      leakSecret: false,
      readOnlyHint: true,
      largeOutputChars: 900,
    })
    const ctx = mcpContext(fetchFn, secrets)
    await collectMcp(ctx)
    const checks = byCheckId(ctx.observations)
    expect(checks.get('C2.read-only-guard').status).toBe('pass')
    expect(checks.get('C2.read-only-guard').detail).toContain('annotations.readOnlyHint=true')
    expect(checks.get('C2.secret-redaction-bounded-output').status).toBe('pass')
    expect(checks.get('C2.secret-redaction-bounded-output').detail).toContain(
      'fake token plaintext=no',
    )
    for (const observation of ctx.observations) {
      expect(observation.detail).not.toContain(secrets.token)
    }
  })

  it('fails bounded-output mapping when /large output is not bounded', async () => {
    const secrets = createFakeSecrets()
    const { fetchFn } = createMcpFetch({
      secrets,
      leakSecret: false,
      largeOutputChars: 80 * 1024,
    })
    const ctx = mcpContext(fetchFn, secrets)
    await collectMcp(ctx)
    const checks = byCheckId(ctx.observations)
    expect(checks.get('C2.secret-redaction-bounded-output').status).toBe('fail')
    expect(checks.get('C2.secret-redaction-bounded-output').detail).toContain('bounded=no')
  })

  it('skips gracefully with unverified when endpoint is unreachable', async () => {
    const secrets = createFakeSecrets()
    const ctx = mcpContext(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:64343')
    }, secrets)
    await collectMcp(ctx)
    expect(ctx.observations).toHaveLength(7)
    expect(
      ctx.observations.every((/** @type {any} */ entry) => entry.status === 'unverified'),
    ).toBe(true)
    expect(ctx.observations[0].detail).toContain('was not reachable')
  })

  it('skips mutation probe with unverified when required tools are absent', async () => {
    const secrets = createFakeSecrets()
    const { fetchFn, state } = createMcpFetch({
      secrets,
      omitTools: ['delete_http_request'],
    })
    const ctx = mcpContext(fetchFn, secrets)
    await collectMcp(ctx)
    const checks = byCheckId(ctx.observations)
    expect(checks.get('C2.server-start-connect').status).toBe('pass')
    expect(checks.get('C2.tool-discovery-schemas').status).toBe('pass')
    expect(checks.get('C2.workspace-request-inspection').status).toBe('unverified')
    expect(checks.get('C2.request-execution-tool').status).toBe('unverified')
    expect(checks.get('C2.secret-redaction-bounded-output').status).toBe('unverified')
    expect(checks.get('C2.read-only-guard').status).toBe('unverified')
    expect(checks.get('C2.workspace-request-inspection').detail).toContain(
      'required tool(s) not exposed: delete_http_request',
    )
    expect(state.requests).toHaveLength(1)
  })
})

describe('SSE parsing and peak RSS measurement', () => {
  it('parses JSON data events split across lines and ignores other fields', () => {
    const text = [
      'event: message',
      'data: {"id":1,',
      'data: "ok":true}',
      '',
      ': keep-alive',
      'data: [DONE]',
      '',
      'data: {"id":2}',
      '',
    ].join('\n')
    expect(parseSseJsonMessages(text)).toEqual([{ id: 1, ok: true }, { id: 2 }])
    expect(parseSseJsonMessages('')).toEqual([])
  })

  it('measures a real local node invocation and reports stdout, code and duration', async () => {
    const result = await measurePeakRssInvocation(
      {
        command: process.execPath,
        args: ['-e', "setTimeout(() => console.log('measured-ok'), 250)"],
        env: process.env,
      },
      { timeoutMs: 10_000 },
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('measured-ok')
    expect(result.durationMs).toBeGreaterThanOrEqual(200)
    expect(result.peakRssMb).toBeGreaterThanOrEqual(0)
  })
})
