import { after, afterEach, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpException, Miia, NotFoundException } from '@miiajs/core'
import type { Middleware, RequestContext } from '@miiajs/core'
import { serveStatic } from '../../serve-static/dist/index.js'
import { serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): serve-static writes the file's headers into ctx.res, and an error or a
// late json() a middleware writes after next() takes the file's place. On the wire that answer must be framed by its
// own length, without the file's Content-Encoding or Content-Range, so the next request on the keep-alive
// connection is read as the next request and not as the rest of a body.

const IDENTITY = 'console.log("identity")'
const PAST = new Date(2020, 0, 1)
const INTERNAL = { statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' }
const DOWN = { down: true }
// Over serve-static's 512 KiB in-memory read: a node:fs stream on Node
const BIG = 600 * 1024

let base: string
let root: string

before(() => {
  base = mkdtempSync(join(tmpdir(), 'miia-node-replaced-'))
  root = join(base, 'public')
  mkdirSync(root)
  writeFileSync(join(root, 'app.js'), IDENTITY)
  writeFileSync(join(root, 'app.js.br'), 'br')
  writeFileSync(join(root, 'app.js.zst'), 'zstd')
  writeFileSync(join(root, 'app.js.gz'), 'gzip')
  utimesSync(join(root, 'app.js'), PAST, PAST)
  writeFileSync(join(root, 'big.bin'), Buffer.alloc(BIG, 98))
  writeFileSync(join(root, 'index.html'), '<title>home</title>')
  writeFileSync(join(root, 'index.html.br'), 'br home')
  utimesSync(join(root, 'index.html'), PAST, PAST)
  writeFileSync(join(root, '404.html'), '<title>missing</title>')
  writeFileSync(join(root, 'a.txt'), 'aaaaaaaaaa')
})

after(() => {
  rmSync(base, { recursive: true, force: true })
})

const apps = new Set<Miia>()
const sockets = new Set<net.Socket>()

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  const running = [...apps]
  apps.clear()
  await Promise.all(running.map((app) => app.destroy()))
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

/** `middleware` only for a request that asks for it, so the next one on the connection gets the file. */
function onRequest(middleware: Middleware): Middleware {
  return (ctx, next) => (ctx.req.headers.has('x-replace') ? middleware(ctx, next) : next())
}

async function start(middleware: Middleware): Promise<number> {
  const app = new Miia({ logger: false, shutdownHooks: false })
  app.use(onRequest(middleware))
  serveStatic(app, '/s', root, {
    maxAge: 31536000,
    immutable: true,
    precompressed: true,
    fallback: 'index.html',
    notFound: '404.html',
  })
  // Throws after writing headers of a body it never sends
  app.addRoute('GET', '/throw', (ctx) => {
    ctx.res
      .header('Content-Length', '2')
      .header('Content-Encoding', 'br')
      .header('Cache-Control', 'public, max-age=600')
      .header('ETag', '"t"')
      .header('Last-Modified', 'Wed, 01 Jan 2020 00:00:00 GMT')
    throw new NotFoundException()
  })
  // The same, caught on the route and answered with a 200 fallback
  app.addRoute(
    'GET',
    '/fallback',
    (ctx) => {
      ctx.res
        .header('Content-Length', '2')
        .header('Content-Encoding', 'br')
        .header('Cache-Control', 'public, max-age=600')
      throw new NotFoundException()
    },
    {
      middlewares: [
        async (ctx, next) => {
          try {
            await next()
          } catch {
            ctx.res.status(200).json({ fallback: true })
          }
        },
      ],
    },
  )
  const port = await freePort()
  await app.listen(port, '127.0.0.1', serve)
  apps.add(app)
  return port
}

interface Wire {
  status: number
  headers: [string, string][]
  body: Buffer
}

/** One response out of `buf`, framed as a client frames it; null until it is all there. Throws on bad framing. */
function parse(buf: Buffer, head: boolean): { response: Wire; consumed: number } | null {
  const end = buf.indexOf('\r\n\r\n')
  if (end === -1) return null
  const [statusLine, ...lines] = buf.subarray(0, end).toString('latin1').split('\r\n')
  const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(statusLine!)
  if (!status) throw new Error(`not a status line: ${JSON.stringify(statusLine)}`)
  const headers = lines.map((line): [string, string] => {
    const colon = line.indexOf(':')
    return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]
  })
  const code = Number(status[1])
  const start = end + 4
  const empty = Buffer.alloc(0)
  if (head || code === 204 || code === 304) return { response: { status: code, headers, body: empty }, consumed: start }
  const lengths = headers.filter(([name]) => name === 'content-length')
  const chunked = headers.some(([name, value]) => name === 'transfer-encoding' && value === 'chunked')
  if (chunked) {
    if (lengths.length > 0) throw new Error('both Transfer-Encoding and Content-Length')
    const parts: Buffer[] = []
    let at = start
    while (true) {
      const eol = buf.indexOf('\r\n', at)
      if (eol === -1) return null
      const size = Number.parseInt(buf.subarray(at, eol).toString('latin1'), 16)
      if (Number.isNaN(size)) throw new Error('not a chunk size')
      if (buf.length < eol + 4 + size) return null
      parts.push(buf.subarray(eol + 2, eol + 2 + size))
      at = eol + 4 + size
      if (size === 0) return { response: { status: code, headers, body: Buffer.concat(parts) }, consumed: at }
    }
  }
  if (lengths.length !== 1) throw new Error(`Content-Length lines: ${JSON.stringify(lengths)}`)
  const length = Number(lengths[0]![1])
  if (buf.length < start + length) return null
  return { response: { status: code, headers, body: buf.subarray(start, start + length) }, consumed: start + length }
}

/** A raw keep-alive connection: the framing headers are seen exactly as they went out. */
async function connect(port: number) {
  const socket = net.connect(port, '127.0.0.1')
  sockets.add(socket)
  socket.on('error', () => {})
  await once(socket, 'connect')
  let buf = Buffer.alloc(0)
  let closed = false
  let wake: (() => void) | null = null
  socket.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk])
    wake?.()
  })
  socket.on('close', () => {
    closed = true
    wake?.()
  })

  async function next(head = false): Promise<Wire> {
    const started = Date.now()
    while (true) {
      const parsed = parse(buf, head)
      if (parsed !== null) {
        buf = buf.subarray(parsed.consumed)
        return parsed.response
      }
      if (closed) throw new Error(`closed before a whole response: ${JSON.stringify(buf.toString('latin1'))}`)
      if (Date.now() - started > 3000) throw new Error('no whole response in time')
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, 50)
      })
      wake = null
    }
  }

  function send(method: string, path: string, headers: Record<string, string> = {}): void {
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
    socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\n${lines.join('')}\r\n`)
  }

  return { send, next, rest: () => buf.toString('latin1'), isClosed: () => closed }
}

function values(res: Wire, name: string): string[] {
  return res.headers.filter(([key]) => key === name).map(([, value]) => value)
}

const REQUESTS: [label: string, path: string, headers: Record<string, string>][] = [
  ['br', 'app.js', { 'Accept-Encoding': 'br' }],
  ['zstd', 'app.js', { 'Accept-Encoding': 'zstd' }],
  ['gzip', 'app.js', { 'Accept-Encoding': 'gzip' }],
  ['the file itself', 'app.js', {}],
  ['a range (206, a stream)', 'app.js', { Range: 'bytes=0-6', 'Accept-Encoding': 'br' }],
  ['an unsatisfiable range (416)', 'app.js', { Range: 'bytes=999-' }],
  ['a large file (a stream)', 'big.bin', {}],
  ['a range of a large file', 'big.bin', { Range: 'bytes=1000-200000' }],
  ['the fallback page', 'about', { Accept: 'text/html', 'Accept-Encoding': 'br' }],
  ['the notFound page', 'missing.js', { 'Accept-Encoding': 'br' }],
]

const SCENARIOS: [label: string, middleware: Middleware, status: number, body: unknown][] = [
  [
    'an error after next()',
    async (_ctx, next) => {
      await next()
      throw new Error('boom')
    },
    500,
    INTERNAL,
  ],
  [
    'an HttpException(503) after next()',
    async (_ctx, next) => {
      await next()
      throw new HttpException(503, 'down')
    },
    503,
    { statusCode: 503, error: 'Service Unavailable', message: 'down' },
  ],
  [
    'a late status(503).json()',
    async (ctx, next) => {
      await next()
      ctx.res.status(503).json(DOWN)
    },
    503,
    DOWN,
  ],
]

describe('node-server: an answer replaced after serve-static wrote a file', () => {
  it('without the replacing middleware the file goes out with the headers at stake', async () => {
    const port = await start(async (_ctx, next) => next())
    const conn = await connect(port)
    conn.send('GET', '/s/app.js', { 'Accept-Encoding': 'br' })
    const br = await conn.next()
    assert.equal(br.status, 200)
    assert.deepEqual(values(br, 'content-encoding'), ['br'])
    assert.deepEqual(values(br, 'content-length'), ['2'])
    conn.send('GET', '/s/app.js', { Range: 'bytes=0-6' })
    const range = await conn.next()
    assert.equal(range.status, 206)
    assert.deepEqual(values(range, 'content-range'), ['bytes 0-6/23'])
    assert.equal(range.body.toString(), 'console')
  })

  for (const [label, middleware, status, body] of SCENARIOS) {
    it(`${label}: framed by its own length, the next request on the connection answered whole`, async () => {
      const port = await start(middleware)
      const conn = await connect(port)

      // The validators of the 304 case, from the file as it goes out
      conn.send('GET', '/s/app.js', { 'Accept-Encoding': 'br' })
      const etag = values(await conn.next(), 'etag')[0]!
      const requests: typeof REQUESTS = [
        ...REQUESTS,
        ['a 304', 'app.js', { 'Accept-Encoding': 'br', 'If-None-Match': etag }],
      ]

      for (const [requestLabel, path, headers] of requests) {
        for (const method of ['GET', 'HEAD']) {
          const what = `${method} ${requestLabel}`
          conn.send(method, `/s/${path}`, { ...headers, 'X-Replace': '1' })
          const res = await conn.next(method === 'HEAD')
          assert.equal(res.status, status, what)
          assert.deepEqual(values(res, 'content-encoding'), [], what)
          assert.deepEqual(values(res, 'content-range'), [], what)
          assert.deepEqual(values(res, 'etag'), [], what)
          assert.deepEqual(values(res, 'last-modified'), [], what)
          assert.deepEqual(values(res, 'content-type'), ['application/json'], what)
          if (method === 'GET') {
            assert.deepEqual(values(res, 'content-length'), [String(res.body.length)], what)
            assert.deepEqual(JSON.parse(res.body.toString()), body, what)
          }

          conn.send('GET', '/s/a.txt')
          const next = await conn.next()
          assert.equal(next.status, 200, `the request after ${what}`)
          assert.equal(next.body.toString(), 'aaaaaaaaaa', `the request after ${what}`)
        }
      }
      assert.equal(conn.rest(), '')
      assert.ok(!conn.isClosed(), 'the connection was closed')
    })
  }

  // The open descriptors of this process: /dev/fd on macOS, /proc/self/fd on Linux
  const fdDir = ['/proc/self/fd', '/dev/fd'].find((dir) => existsSync(dir))

  for (const [label, middleware, status] of SCENARIOS) {
    it(`${label}: the file stream it replaced is closed`, { skip: fdDir === undefined }, async () => {
      const port = await start(middleware)
      const conn = await connect(port)
      // Warm up: the cache entry and the server's own descriptors
      conn.send('GET', '/s/big.bin', { 'X-Replace': '1' })
      await conn.next()
      await sleep(50)
      const open = readdirSync(fdDir!).length
      for (let i = 0; i < 40; i++) {
        conn.send('GET', '/s/big.bin', { 'X-Replace': '1', ...(i % 2 === 0 ? { Range: 'bytes=10-500000' } : {}) })
        assert.equal((await conn.next()).status, status)
      }
      await sleep(100)
      const leaked = readdirSync(fdDir!).length - open
      assert.ok(leaked < 5, `${leaked} descriptors left open`)
    })
  }

  // A body or a stream written over the file after next() is framed by its own length or chunked: the file's
  // Content-Length would cut it short or make the next response its tail
  const LATE: [label: string, write: (ctx: RequestContext, text: string) => void][] = [
    ['body()', (ctx, text) => ctx.res.body(new TextEncoder().encode(text))],
    [
      'stream()',
      (ctx, text) =>
        ctx.res.stream(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(text))
              controller.close()
            },
          }),
        ),
    ],
  ]
  const FILES: [label: string, path: string, headers: Record<string, string>, encoding: string | null][] = [
    ['a precompressed file', 'app.js', { 'Accept-Encoding': 'br' }, 'br'],
    ['a plain file', 'a.txt', {}, null],
    ['the file itself', 'app.js', {}, null],
  ]

  for (const [label, write] of LATE) {
    it(`a late ${label} over the file: its own framing, the whole body, the next request answered`, async () => {
      const port = await start(async (ctx, next) => {
        await next()
        write(ctx, ctx.req.headers.get('x-replace')!)
      })
      const conn = await connect(port)
      for (const [fileLabel, path, headers, encoding] of FILES) {
        for (const text of ['a late body longer than the file it replaces', 'x']) {
          const what = `${label} over ${fileLabel}, ${text.length} bytes`
          conn.send('GET', `/s/${path}`, { ...headers, 'X-Replace': text })
          const res = await conn.next()
          assert.equal(res.status, 200, what)
          assert.equal(res.body.toString(), text, what)
          const lengths = values(res, 'content-length')
          if (lengths.length > 0) assert.deepEqual(lengths, [String(Buffer.byteLength(text))], what)
          // Still the file's: the body is the app's to encode (documented)
          assert.deepEqual(values(res, 'content-encoding'), encoding === null ? [] : [encoding], what)

          conn.send('GET', '/s/a.txt')
          const next = await conn.next()
          assert.equal(next.status, 200, `the request after ${what}`)
          assert.equal(next.body.toString(), 'aaaaaaaaaa', `the request after ${what}`)
        }
      }
      assert.equal(conn.rest(), '')
      assert.ok(!conn.isClosed(), 'the connection was closed')
    })
  }

  it('an error the route throws after writing a length and a coding: framed by its own, the next request answered', async () => {
    const port = await start(async (_ctx, next) => next())
    const conn = await connect(port)
    for (let i = 0; i < 3; i++) {
      conn.send('GET', '/throw')
      const res = await conn.next()
      assert.equal(res.status, 404)
      assert.deepEqual(values(res, 'content-length'), [String(res.body.length)])
      assert.deepEqual(values(res, 'content-encoding'), [])
      assert.deepEqual(values(res, 'cache-control'), [])
      assert.deepEqual(values(res, 'etag'), [])
      assert.deepEqual(values(res, 'last-modified'), [])
      assert.deepEqual(JSON.parse(res.body.toString()), { statusCode: 404, error: 'Not Found', message: 'Not Found' })

      conn.send('GET', '/s/a.txt')
      const next = await conn.next()
      assert.equal(next.status, 200)
      assert.equal(next.body.toString(), 'aaaaaaaaaa')
    }
    assert.equal(conn.rest(), '')
    assert.ok(!conn.isClosed(), 'the connection was closed')
  })

  it('a late redirect() over a file: no header of the body, the next request answered', async () => {
    const port = await start(async (ctx, next) => {
      await next()
      ctx.res.redirect('/elsewhere')
    })
    const conn = await connect(port)
    for (const [path, headers] of [
      ['app.js', { 'Accept-Encoding': 'br' }],
      ['app.js', { Range: 'bytes=0-6' }],
      ['big.bin', {}],
    ] as const) {
      conn.send('GET', `/s/${path}`, { ...headers, 'X-Replace': '1' })
      const res = await conn.next()
      const what = `${path} ${JSON.stringify(headers)}`
      assert.equal(res.status, 302, what)
      assert.deepEqual(values(res, 'location'), ['/elsewhere'], what)
      for (const name of ['content-encoding', 'content-range', 'etag', 'last-modified', 'cache-control']) {
        assert.deepEqual(values(res, name), [], `${what}: ${name}`)
      }
      assert.equal(res.body.length, 0, what)

      conn.send('GET', '/s/a.txt')
      const next = await conn.next()
      assert.equal(next.status, 200, `the request after ${what}`)
      assert.equal(next.body.toString(), 'aaaaaaaaaa', `the request after ${what}`)
    }
    assert.equal(conn.rest(), '')
    assert.ok(!conn.isClosed(), 'the connection was closed')
  })

  it("a late status(503) alone over a file: the file's bytes framed as they are, its policy gone", async () => {
    const port = await start(async (ctx, next) => {
      await next()
      ctx.res.status(503)
    })
    const conn = await connect(port)
    for (const [path, headers, body] of [
      ['app.js', { 'Accept-Encoding': 'br' }, 'br'],
      ['a.txt', {}, 'aaaaaaaaaa'],
    ] as const) {
      conn.send('GET', `/s/${path}`, { ...headers, 'X-Replace': '1' })
      const res = await conn.next()
      assert.equal(res.status, 503, path)
      assert.equal(res.body.toString(), body, path)
      assert.deepEqual(values(res, 'content-length'), [String(res.body.length)], path)
      assert.deepEqual(values(res, 'cache-control'), [], path)

      conn.send('GET', '/s/a.txt')
      const next = await conn.next()
      assert.equal(next.status, 200, `the request after ${path}`)
      assert.equal(next.body.toString(), 'aaaaaaaaaa', `the request after ${path}`)
    }
    assert.equal(conn.rest(), '')
    assert.ok(!conn.isClosed(), 'the connection was closed')
  })

  it("a route catcher's 200 fallback after a throw: its own framing, no coding or policy, the next request answered", async () => {
    const port = await start(async (_ctx, next) => next())
    const conn = await connect(port)
    for (let i = 0; i < 3; i++) {
      conn.send('GET', '/fallback')
      const res = await conn.next()
      assert.equal(res.status, 200)
      assert.deepEqual(values(res, 'content-length'), [String(res.body.length)])
      assert.deepEqual(values(res, 'content-encoding'), [])
      assert.deepEqual(values(res, 'cache-control'), [])
      assert.deepEqual(JSON.parse(res.body.toString()), { fallback: true })

      conn.send('GET', '/s/a.txt')
      const next = await conn.next()
      assert.equal(next.status, 200)
      assert.equal(next.body.toString(), 'aaaaaaaaaa')
    }
    assert.equal(conn.rest(), '')
    assert.ok(!conn.isClosed(), 'the connection was closed')
  })
})
