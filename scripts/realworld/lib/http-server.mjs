// @ts-check
// Local loopback HTTP and GraphQL fixture server. It never logs request
// credentials or bodies; only digests and booleans are kept in memory.

import http from 'node:http'
import { gzipSync } from 'node:zlib'

import { sha256Text } from './fs-util.mjs'

/** Preview limit mirrored from `DEFAULT_PREVIEW_BYTES` in src-tauri/src/headless/mod.rs. */
export const DEFAULT_PREVIEW_BYTES = 256 * 1024
/** Text body size above the preview limit, with an odd tail to assert byte counts. */
export const LARGE_BODY_BYTES = 1024 * 1024 + 17
/** All byte values repeated to exercise base64 binary previews. */
export const BINARY_BYTES = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256))
/** Chunked text pieces concatenated by the client. */
export const CHUNKED_CHUNKS = ['chunk-one\n', 'chunk-two\n', 'chunk-three\n']
/** Expected decoded gzip JSON. */
export const GZIP_PAYLOAD = {
  message: 'gzip payload decoded by FerroAPI',
  encoding: 'gzip',
  items: [1, 2, 3],
}
/** Expected JSON response from `/json`. */
export const JSON_PAYLOAD = {
  ok: true,
  source: 'loopback',
  message: 'hello from loopback',
}
/** Delay for `/slow`; longer than the 150 ms timeout fixture. */
export const SLOW_DELAY_MS = 700
/** Upper bound for request bodies accepted by the harness server. */
export const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024

const LARGE_BODY_PATTERN = 'FerroAPI loopback large response line\n'

/**
 * Build the deterministic large text body.
 * @returns {Buffer}
 */
function buildLargeBody() {
  const repetitions = Math.ceil(LARGE_BODY_BYTES / LARGE_BODY_PATTERN.length)
  const text = LARGE_BODY_PATTERN.repeat(repetitions).slice(0, LARGE_BODY_BYTES)
  return Buffer.from(text, 'utf8')
}

/**
 * Read a request body with a hard byte cap.
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
function readBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > maxBytes) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (error) => {
      reject(error)
    })
  })
}

/**
 * Read authentication flags without retaining the credential value.
 * @param {http.IncomingMessage} req
 * @param {string | null} expectedSecretDigest
 * @returns {{ authPresent: boolean, authMatchesExpected: boolean }}
 */
function authFlags(req, expectedSecretDigest) {
  const raw = req.headers.authorization
  if (typeof raw !== 'string' || raw.length === 0) {
    return { authPresent: false, authMatchesExpected: false }
  }
  const token = raw.startsWith('Bearer ') ? raw.slice(7) : raw
  const matches =
    expectedSecretDigest !== null && token.length > 0
      ? sha256Text(token) === expectedSecretDigest
      : false
  return { authPresent: true, authMatchesExpected: matches }
}

/**
 * Split a buffer on a byte delimiter.
 * @param {Buffer} input
 * @param {Buffer} delimiter
 * @returns {Buffer[]}
 */
function splitBuffer(input, delimiter) {
  /** @type {Buffer[]} */
  const parts = []
  let start = 0
  while (start <= input.length) {
    const index = input.indexOf(delimiter, start)
    if (index === -1) {
      parts.push(input.subarray(start))
      break
    }
    parts.push(input.subarray(start, index))
    start = index + delimiter.length
  }
  return parts
}

/**
 * Parse a multipart/form-data body and return field metadata and digests.
 * @param {Buffer} body
 * @param {string} contentType
 * @returns {{
 *   fields: Array<{
 *     name: string,
 *     filename: string | null,
 *     contentType: string | null,
 *     size: number,
 *     sha256: string,
 *     isFile: boolean,
 *     value: string | null,
 *   }>,
 *   fieldCount: number,
 * }}
 */
function parseMultipart(body, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim()
  if (!boundary) {
    return { fields: [], fieldCount: 0 }
  }
  const delimiter = Buffer.from(`--${boundary}`, 'utf8')
  /** @type {Array<{ name: string, filename: string | null, contentType: string | null, size: number, sha256: string, isFile: boolean, value: string | null }>} */
  const fields = []
  for (const rawPart of splitBuffer(body, delimiter)) {
    if (rawPart.length === 0) {
      continue
    }
    let part = rawPart
    if (part.subarray(0, 2).equals(Buffer.from('\r\n'))) {
      part = part.subarray(2)
    }
    if (part.subarray(0, 2).equals(Buffer.from('--'))) {
      break
    }
    if (part.subarray(0, 2).equals(Buffer.from('\r\n'))) {
      part = part.subarray(2)
    }
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'))
    if (headerEnd === -1) {
      continue
    }
    const headerText = part.subarray(0, headerEnd).toString('utf8')
    let content = part.subarray(headerEnd + 4)
    if (content.subarray(-2).equals(Buffer.from('\r\n'))) {
      content = content.subarray(0, -2)
    }
    const nameMatch = /name="([^"]*)"/i.exec(headerText)
    const filenameMatch = /filename="([^"]*)"/i.exec(headerText)
    const partTypeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText)
    const name = nameMatch?.[1] ?? ''
    const filename = filenameMatch?.[1] ?? null
    const partContentType = partTypeMatch?.[1]?.trim() ?? null
    const isFile = filename !== null
    fields.push({
      name,
      filename,
      contentType: partContentType,
      size: content.length,
      sha256: sha256Text(content.toString('utf8')),
      isFile,
      value: isFile ? null : content.toString('utf8'),
    })
  }
  return { fields, fieldCount: fields.length }
}

/**
 * Compute a safe form field map for `application/x-www-form-urlencoded`.
 * @param {Buffer} body
 * @param {string} contentType
 * @returns {Record<string, string> | null}
 */
function parseFormBody(body, contentType) {
  if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return null
  }
  const params = new URLSearchParams(body.toString('utf8'))
  /** @type {Record<string, string>} */
  const fields = {}
  for (const [key, value] of params) {
    fields[key] = value
  }
  return fields
}

/**
 * @typedef {Object} RequestLogEntry
 * @property {number} seq
 * @property {string} method
 * @property {string} path
 * @property {string} route
 * @property {number | null} status
 * @property {boolean} authPresent
 * @property {boolean} authMatchesExpected
 * @property {number} bodyBytes
 * @property {string} bodySha256
 * @property {string | null} contentType
 */

/**
 * Start the loopback fixture server on an ephemeral 127.0.0.1 port.
 * @param {{ expectedSecretDigest?: string | null }} [options]
 * @returns {Promise<{
 *   url: string,
 *   host: string,
 *   port: number,
 *   log: RequestLogEntry[],
 *   graphqlCalls: any[],
 *   multipartUploads: any[],
 *   close: () => Promise<void>,
 * }>}
 */
export async function createLoopbackServer(options = {}) {
  const expectedSecretDigest = options.expectedSecretDigest ?? null
  const largeBody = buildLargeBody()
  const gzipBody = gzipSync(Buffer.from(JSON.stringify(GZIP_PAYLOAD), 'utf8'))
  /** @type {RequestLogEntry[]} */
  const log = []
  /** @type {any[]} */
  const graphqlCalls = []
  /** @type {any[]} */
  const multipartUploads = []

  /**
   * @param {http.ServerResponse} res
   * @param {number} status
   * @param {string} contentType
   * @param {Buffer | string} body
   * @param {Record<string, string | string[]>} [extraHeaders]
   */
  function send(res, status, contentType, body, extraHeaders = {}) {
    if (res.destroyed || res.writableEnded) {
      return
    }
    res.statusCode = status
    res.setHeader('content-type', contentType)
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value)
    }
    res.end(body)
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const rawUrl = req.url ?? '/'
    let parsedUrl
    try {
      parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      parsedUrl = new URL('/', 'http://127.0.0.1')
    }
    const pathname = parsedUrl.pathname
    const flags = authFlags(req, expectedSecretDigest)
    /** @type {RequestLogEntry} */
    const entry = {
      seq: log.length + 1,
      method,
      path: `${pathname}${parsedUrl.search}`,
      route: 'fallback',
      status: null,
      authPresent: flags.authPresent,
      authMatchesExpected: flags.authMatchesExpected,
      bodyBytes: 0,
      bodySha256: sha256Text(''),
      contentType:
        typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : null,
    }
    log.push(entry)
    /**
     * @param {string} name
     */
    const routeName = (name) => {
      entry.route = name
    }
    const bodyOf = async () => {
      const body = await readBody(req)
      entry.bodyBytes = body.length
      entry.bodySha256 = sha256Text(body.toString('utf8'))
      return body
    }

    try {
      if (pathname === '/json' && method === 'GET') {
        routeName('/json')
        entry.status = 200
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify(JSON_PAYLOAD))
        return
      }

      if (pathname === '/echo') {
        routeName('/echo')
        const body = await bodyOf()
        const contentType = entry.contentType ?? ''
        const fields = parseFormBody(body, contentType)
        entry.status = 200
        send(
          res,
          200,
          'application/json; charset=utf-8',
          JSON.stringify({
            echo: true,
            method,
            path: pathname,
            contentType,
            bodyBytes: body.length,
            bodySha256: entry.bodySha256,
            ...(fields ? { formFields: fields } : {}),
          }),
        )
        return
      }

      if (pathname === '/redirect' && method === 'GET') {
        routeName('/redirect')
        entry.status = 302
        send(res, 302, 'text/plain; charset=utf-8', 'redirecting to /json', {
          location: '/json',
        })
        return
      }

      if (pathname === '/gzip' && method === 'GET') {
        routeName('/gzip')
        entry.status = 200
        send(res, 200, 'application/json', gzipBody, {
          'content-encoding': 'gzip',
          'content-length': String(gzipBody.length),
        })
        return
      }

      if (pathname === '/chunked' && method === 'GET') {
        routeName('/chunked')
        entry.status = 200
        res.statusCode = 200
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        for (const chunk of CHUNKED_CHUNKS) {
          res.write(chunk)
        }
        res.end()
        return
      }

      if (pathname === '/large' && method === 'GET') {
        routeName('/large')
        entry.status = 200
        send(res, 200, 'text/plain; charset=utf-8', largeBody)
        return
      }

      if (pathname === '/binary' && method === 'GET') {
        routeName('/binary')
        entry.status = 200
        send(res, 200, 'application/octet-stream', BINARY_BYTES)
        return
      }

      if (pathname === '/multipart' && method === 'POST') {
        routeName('/multipart')
        const body = await bodyOf()
        const parsed = parseMultipart(body, entry.contentType ?? '')
        multipartUploads.push(parsed)
        entry.status = 200
        send(
          res,
          200,
          'application/json; charset=utf-8',
          JSON.stringify({
            multipart: true,
            fieldCount: parsed.fieldCount,
            fields: parsed.fields,
          }),
        )
        return
      }

      if (pathname === '/slow' && method === 'GET') {
        routeName('/slow')
        entry.status = 200
        const timer = setTimeout(() => {
          send(res, 200, 'text/plain; charset=utf-8', 'slow response')
        }, SLOW_DELAY_MS)
        timer.unref()
        return
      }

      if (pathname === '/echo/secret' && method === 'GET') {
        routeName('/echo/secret')
        const authorization =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : null
        const token = authorization?.startsWith('Bearer ')
          ? authorization.slice(7)
          : (authorization ?? '')
        entry.status = 200
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('x-echo-secret', token)
        res.setHeader('x-echo-authorization', authorization ?? '')
        res.end(
          JSON.stringify({
            echoedAuthorization: authorization,
            echoedToken: token,
            message: 'loopback echoed credentials for redaction verification',
          }),
        )
        return
      }

      if (pathname === '/graphql' && method === 'POST') {
        routeName('/graphql')
        const body = await bodyOf()
        let payload
        try {
          payload = JSON.parse(body.toString('utf8'))
        } catch {
          entry.status = 400
          send(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ errors: [{ message: 'Invalid JSON body' }] }),
          )
          return
        }
        const query = payload && typeof payload.query === 'string' ? payload.query : ''
        const variables =
          payload &&
          payload.variables &&
          typeof payload.variables === 'object' &&
          !Array.isArray(payload.variables)
            ? payload.variables
            : payload?.variables === undefined
              ? {}
              : null
        const operationName =
          typeof payload?.operationName === 'string' ? payload.operationName : ''
        if (query.trim().length === 0 || variables === null) {
          entry.status = 400
          send(
            res,
            400,
            'application/json; charset=utf-8',
            JSON.stringify({ errors: [{ message: 'Invalid GraphQL payload' }] }),
          )
          return
        }
        graphqlCalls.push({
          requestSeq: entry.seq,
          method,
          querySha256: sha256Text(query),
          queryLength: query.length,
          operationName,
          variables,
          authPresent: flags.authPresent,
          authMatchesExpected: flags.authMatchesExpected,
        })
        entry.status = 200
        send(
          res,
          200,
          'application/json; charset=utf-8',
          JSON.stringify({
            data: {
              __loopbackGraphql: true,
              operationName: operationName.length > 0 ? operationName : null,
              variables,
            },
          }),
        )
        return
      }

      const statusMatch = /^\/status\/(\d{3})$/.exec(pathname)
      if (statusMatch) {
        const status = Number(statusMatch[1])
        if (status >= 200 && status <= 599) {
          routeName('/status/:code')
          await bodyOf().catch(() => Buffer.alloc(0))
          entry.status = status
          /** @type {Record<string, string>} */
          const headers = {}
          if ([301, 302, 303, 307, 308].includes(status)) {
            headers.location = '/json'
          }
          send(
            res,
            status,
            'application/json; charset=utf-8',
            JSON.stringify({ status, loopback: true, path: pathname }),
            headers,
          )
          return
        }
      }

      // Unknown paths from rewritten imported requests stay on loopback and
      // return a successful marker so execution metadata can be verified.
      routeName('fallback')
      await bodyOf().catch(() => Buffer.alloc(0))
      entry.status = 200
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({
          ok: true,
          loopbackFallback: true,
          method,
          path: pathname,
        }),
      )
    } catch {
      entry.status = entry.status ?? 500
      send(
        res,
        entry.status >= 400 ? entry.status : 500,
        'application/json; charset=utf-8',
        JSON.stringify({ error: 'loopback handler error' }),
      )
    }
  })

  server.on('clientError', (_error, socket) => {
    socket.destroy()
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Loopback server did not expose a TCP port')
  }
  const host = `127.0.0.1:${address.port}`
  const url = `http://${host}`
  return {
    url,
    host,
    port: address.port,
    log,
    graphqlCalls,
    multipartUploads,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve(undefined))
        server.closeAllConnections()
      })
    },
  }
}
