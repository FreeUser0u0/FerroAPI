// @ts-check
// Loopback QA fixture server for CLI and UI checks. Never logs request bodies
// or credentials. Routes are intentionally small and deterministic.

import http from 'node:http'

export const COOKIE_SECRET = 'qa-cookie-secret-8b1f2c'
export const COOKIE_NAME = 'qa_session'
export const BINARY_SECRET = 'qa-binary-secret-4c2f9d'

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string} contentType
 * @param {string | Buffer} body
 * @param {Record<string, string | string[]>} [headers]
 */
function send(res, status, contentType, body, headers = {}) {
  res.statusCode = status
  res.setHeader('content-type', contentType)
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value)
  }
  res.end(body)
}

/**
 * @param {http.IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readBody(req) {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

const LARGE_BODY = `${'FerroAPI QA large response line\n'.repeat(
  Math.ceil((1024 * 1024 + 17) / 32),
)}`.slice(0, 1024 * 1024 + 17)

/**
 * Start the QA loopback server on a free port.
 * @param {{ slowDelayMs?: number }} [options]
 */
export async function createQaServer(options = {}) {
  const slowDelayMs = options.slowDelayMs ?? 350
  /** @type {Array<{ method: string, path: string, bodyBytes: number }>} */
  const hits = []
  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const body = await readBody(req)
    hits.push({ method, path: pathname, bodyBytes: body.length })
    if (hits.length > 500) {
      hits.shift()
    }

    if (pathname === '/json' && method === 'GET') {
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({ ok: true, source: 'qa-loopback', message: 'hello from qa loopback' }),
      )
      return
    }

    if (pathname === '/echo' && method === 'GET') {
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({
          ok: true,
          method,
          path: pathname,
          queryKeys: [...url.searchParams.keys()],
        }),
      )
      return
    }

    // Echoes incoming auth credentials and query values so redaction tests can
    // prove the client removes them from every output field. Cookies are left
    // out because a folder run shares its cookie jar across requests, so a
    // forwarded Set-Cookie value would legitimately be echoed here.
    if (pathname === '/echo/secret' && method === 'GET') {
      const authorization =
        typeof req.headers.authorization === 'string' ? req.headers.authorization : null
      const token = authorization?.startsWith('Bearer ')
        ? authorization.slice(7)
        : (authorization ?? '')
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({
          echoedAuthorization: authorization,
          echoedToken: token,
          echoedQuery: Object.fromEntries(url.searchParams.entries()),
        }),
        {
          'x-echo-secret': token,
          'x-echo-authorization': authorization ?? '',
        },
      )
      return
    }

    if (pathname === '/slow' && method === 'GET') {
      const timer = setTimeout(() => {
        send(res, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, slow: true }))
      }, slowDelayMs)
      timer.unref()
      return
    }

    if (pathname === '/large' && method === 'GET') {
      send(res, 200, 'text/plain; charset=utf-8', LARGE_BODY)
      return
    }

    if (pathname === '/status/404' && method === 'GET') {
      send(res, 404, 'text/plain; charset=utf-8', 'not found')
      return
    }

    if (pathname === '/binary-secret' && method === 'GET') {
      const body = Buffer.concat([
        Buffer.from([0x00, 0xff]),
        Buffer.from(BINARY_SECRET, 'utf8'),
        Buffer.from([0x01, 0x02]),
      ])
      send(res, 200, 'application/octet-stream', body)
      return
    }

    if (pathname === '/set-cookie' && method === 'GET') {
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({ ok: true, cookie: true }),
        {
          'set-cookie': [
            `${COOKIE_NAME}=${COOKIE_SECRET}; Path=/; HttpOnly; SameSite=Lax`,
            'qa_theme=dark; Path=/api',
          ],
        },
      )
      return
    }

    if (pathname === '/set-cookie-malformed' && method === 'GET') {
      send(
        res,
        200,
        'application/json; charset=utf-8',
        JSON.stringify({ ok: true, malformed: true }),
        {
          'set-cookie': [
            '=; Domain=bad domain; Path=/; Expires=not-a-date',
            'qa_valid=qa-malformed-secret; Path=/',
          ],
        },
      )
      return
    }

    if (pathname === '/sse' && method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const token = url.searchParams.get('token')
      const eventData = (seq) => JSON.stringify(token === null ? { seq } : { seq, token })
      res.write(`event: message\ndata: ${eventData(1)}\n\n`)
      const holdOpen = url.searchParams.get('hold') === '1'
      const timer = setTimeout(() => {
        res.write(`event: message\ndata: ${eventData(2)}\n\n`)
        if (!holdOpen) {
          res.end()
        }
      }, 150)
      timer.unref()
      if (holdOpen) {
        const endTimer = setTimeout(() => {
          res.end()
        }, 5000)
        endTimer.unref()
      }
      return
    }

    send(
      res,
      404,
      'application/json; charset=utf-8',
      JSON.stringify({ ok: false, error: 'NOT_FOUND' }),
    )
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('QA loopback server did not bind to a TCP port')
  }
  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    baseUrl,
    port: address.port,
    hits,
    async close() {
      await new Promise((resolve) => server.close(() => resolve(undefined)))
    },
  }
}
