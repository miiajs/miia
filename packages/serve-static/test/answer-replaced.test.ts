import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cors, HttpException, Miia, NotFoundException } from '@miiajs/core'
import type { Middleware, RequestContext } from '@miiajs/core'
import { type ServeStaticOptions, serveStatic } from '../src/index.js'

// The file's headers stay on ctx.res when its answer does not go out: an error a middleware throws after next(), or
// a json() it writes there, must not carry the file's Content-Encoding, Content-Length, Content-Range, validators or
// year-long Cache-Control. A restrictive one (the no-cache of the fallback and the 404 page) stays.

const IDENTITY = 'console.log("identity")'
const PAST = new Date(2020, 0, 1)
const IMMUTABLE = 'public, max-age=31536000, immutable'
const INTERNAL = { statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' }
const DOWN = { down: true }

const FILE_BODY_HEADERS = [
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'content-range',
  'etag',
  'last-modified',
]

const OPTIONS: ServeStaticOptions = {
  maxAge: 31536000,
  immutable: true,
  precompressed: true,
  fallback: 'index.html',
  notFound: '404.html',
}

let base: string
let root: string
let app: Miia | null

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'miia-static-replaced-'))
  root = join(base, 'public')
  mkdirSync(root)
  writeFileSync(join(root, 'app.js'), IDENTITY)
  writeFileSync(join(root, 'app.js.br'), 'br')
  writeFileSync(join(root, 'app.js.zst'), 'zstd')
  writeFileSync(join(root, 'app.js.gz'), 'gzip')
  utimesSync(join(root, 'app.js'), PAST, PAST)
  writeFileSync(join(root, 'index.html'), '<title>home</title>')
  writeFileSync(join(root, 'index.html.br'), 'br home')
  utimesSync(join(root, 'index.html'), PAST, PAST)
  writeFileSync(join(root, '404.html'), '<title>missing</title>')
  writeFileSync(join(root, 'a.txt'), 'aaaaaaaaaa')
  app = null
})

afterEach(async () => {
  await app?.destroy()
  rmSync(base, { recursive: true, force: true })
})

async function mount(middleware: Middleware[], options: ServeStaticOptions = OPTIONS): Promise<Miia> {
  app = new Miia({ logger: false, shutdownHooks: false })
  app.use(...middleware)
  serveStatic(app, '/s', root, options)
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
  await app.init()
  return app
}

async function get(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> {
  return app!.fetch(new Request(`http://localhost/s/${path}`, { method, headers }))
}

function pick(res: Response, names: string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((name) => [name, res.headers.get(name)]))
}

function expectNoneOf(res: Response, names: string[]): void {
  expect(pick(res, names)).toEqual(Object.fromEntries(names.map((name) => [name, null])))
}

const throwsAfterNext: Middleware = async (_ctx, next) => {
  await next()
  throw new Error('boom')
}

const unavailableAfterNext: Middleware = async (_ctx, next) => {
  await next()
  throw new HttpException(503, 'down')
}

const answersAfterNext: Middleware = async (ctx, next) => {
  await next()
  ctx.res.status(503).json(DOWN)
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

function sets(headers: Record<string, string>): Middleware {
  return async (ctx, next) => {
    for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
    await next()
  }
}

/**
 * What each request gets when nothing replaces the answer, and the Cache-Control a replaced answer keeps with nothing
 * in front: the file's `immutable` goes, the pages' `no-cache` and the 416's `max-age=0` are restrictive and stay.
 */
const REQUESTS: [label: string, path: string, headers: Record<string, string>, status: number, kept: string | null][] =
  [
    ['br', 'app.js', { 'Accept-Encoding': 'br' }, 200, null],
    ['zstd', 'app.js', { 'Accept-Encoding': 'zstd' }, 200, null],
    ['gzip', 'app.js', { 'Accept-Encoding': 'gzip' }, 200, null],
    ['the file itself', 'app.js', {}, 200, null],
    ['a range', 'app.js', { Range: 'bytes=0-6', 'Accept-Encoding': 'br' }, 206, null],
    ['an unsatisfiable range', 'app.js', { Range: 'bytes=999-' }, 416, 'max-age=0'],
    ['the fallback page', 'about', { Accept: 'text/html', 'Accept-Encoding': 'br' }, 200, 'no-cache'],
    ['the notFound page', 'missing.js', { 'Accept-Encoding': 'br' }, 404, 'no-cache'],
  ]

describe('serve-static - what goes out unreplaced', () => {
  it('each request is answered with the headers the scenarios must drop', async () => {
    await mount([])
    for (const [label, path, headers, status] of REQUESTS) {
      const res = await get(path, headers)
      expect({ label, status: res.status }).toEqual({ label, status })
    }
    const br = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(pick(br, ['content-encoding', 'content-length', 'cache-control'])).toEqual({
      'content-encoding': 'br',
      'content-length': '2',
      'cache-control': IMMUTABLE,
    })
    expect((await get('app.js', { Range: 'bytes=0-6' })).headers.get('content-range')).toBe('bytes 0-6/23')
  })
})

describe('serve-static - an error a global middleware throws after next()', () => {
  for (const [label, path, headers, , kept] of REQUESTS) {
    it(`${label}: a 500 without the file's headers`, async () => {
      await mount([throwsAfterNext])
      const res = await get(path, headers)
      expect(res.status).toBe(500)
      expect(res.headers.get('content-type')).toBe('application/json')
      expectNoneOf(res, FILE_BODY_HEADERS)
      expect(res.headers.get('cache-control')).toBe(kept)
      expect(await res.json()).toEqual(INTERNAL)
    })
  }

  it('an HttpException(503) the same way, Vary and Accept-Ranges kept', async () => {
    await mount([unavailableAfterNext])
    const res = await get('app.js', { Range: 'bytes=0-6', 'Accept-Encoding': 'br' })
    expect(res.status).toBe(503)
    expectNoneOf(res, [...FILE_BODY_HEADERS, 'cache-control'])
    expect(pick(res, ['vary', 'accept-ranges'])).toEqual({ vary: 'Accept-Encoding', 'accept-ranges': 'bytes' })
    expect(await res.json()).toEqual({ statusCode: 503, error: 'Service Unavailable', message: 'down' })
  })

  it('a 304 followed by an error: no validators, no Cache-Control', async () => {
    await mount([])
    const validator = (await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('etag')!
    expect((await get('app.js', { 'Accept-Encoding': 'br', 'If-None-Match': validator })).status).toBe(304)
    await app!.destroy()

    await mount([throwsAfterNext])
    const res = await get('app.js', { 'Accept-Encoding': 'br', 'If-None-Match': validator })
    expect(res.status).toBe(500)
    expectNoneOf(res, [...FILE_BODY_HEADERS, 'cache-control'])
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.json()).toEqual(INTERNAL)
  })

  it("HEAD: no body, the file's headers dropped", async () => {
    await mount([throwsAfterNext])
    for (const [, path, headers, , kept] of REQUESTS) {
      const res = await get(path, headers, 'HEAD')
      expect(res.status).toBe(500)
      expect(await res.text()).toBe('')
      expectNoneOf(res, FILE_BODY_HEADERS)
      expect(res.headers.get('cache-control')).toBe(kept)
    }
  })

  it("Cache-Control: no-store from a middleware in front comes back instead of the file's", async () => {
    await mount([sets({ 'Cache-Control': 'no-store', Expires: '0' }), throwsAfterNext])
    for (const [, path, headers] of REQUESTS) {
      const res = await get(path, headers)
      expect(res.status).toBe(500)
      expect(pick(res, ['cache-control', 'expires'])).toEqual({ 'cache-control': 'no-store', expires: '0' })
      expectNoneOf(res, FILE_BODY_HEADERS)
    }
  })

  it('cors() and a session cookie in front: their headers stay, each once', async () => {
    const session: Middleware = async (ctx, next) => {
      ctx.res.cookie('sid', 'abc', { httpOnly: true })
      await next()
    }
    await mount([cors({ origin: 'http://o.test', credentials: true }), session, throwsAfterNext])
    for (const [, path, headers, , kept] of REQUESTS) {
      const res = await get(path, { ...headers, Origin: 'http://o.test' })
      expect(res.status).toBe(500)
      expect(res.headers.getSetCookie()).toEqual(['sid=abc; Path=/; HttpOnly'])
      expect(res.headers.get('access-control-allow-origin')).toBe('http://o.test')
      expect(res.headers.get('access-control-allow-credentials')).toBe('true')
      const vary = res.headers.get('vary')
      expect(vary === 'Origin' || vary === 'Origin, Accept-Encoding').toBe(true)
      expectNoneOf(res, FILE_BODY_HEADERS)
      expect(res.headers.get('cache-control')).toBe(kept)
    }
  })
})

describe('serve-static - a json() a global middleware writes after next()', () => {
  for (const [label, path, headers, , kept] of REQUESTS) {
    it(`${label}: the 503 JSON does not carry the file's coding, length, range, validators or cache policy`, async () => {
      await mount([answersAfterNext])
      const res = await get(path, headers)
      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toBe('application/json')
      expectNoneOf(res, FILE_BODY_HEADERS)
      expect(res.headers.get('cache-control')).toBe(kept)
      expect(await res.json()).toEqual(DOWN)
    })
  }

  it("under a status of its own from 300 on, the file's Cache-Control goes; a 2xx keeps it", async () => {
    await mount([sets({ 'Cache-Control': 'no-store' }), answersAfterNext])
    expect((await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('cache-control')).toBe('no-store')
    await app!.destroy()

    // One the middleware writes after json() is its own
    await mount([
      async (ctx, next) => {
        await next()
        ctx.res.status(503).json(DOWN).header('Cache-Control', 'no-cache')
      },
    ])
    const own = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(own.headers.get('cache-control')).toBe('no-cache')
    expectNoneOf(own, FILE_BODY_HEADERS)
    await app!.destroy()

    await mount([
      async (ctx, next) => {
        await next()
        ctx.res.status(200).json({ wrapped: true })
      },
    ])
    expect((await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('cache-control')).toBe(IMMUTABLE)
  })

  for (const [name, answer, status] of [
    ['status(503).json()', (ctx: RequestContext) => ctx.res.status(503).json(DOWN), 503],
    ['status(503).text()', (ctx: RequestContext) => ctx.res.status(503).text('down'), 503],
    ['status(503).html()', (ctx: RequestContext) => ctx.res.status(503).html('<p>down</p>'), 503],
    ['status(503).body()', (ctx: RequestContext) => ctx.res.status(503).body(new TextEncoder().encode('down')), 503],
    ['status(503).stream()', (ctx: RequestContext) => ctx.res.status(503).stream(streamOf('down')), 503],
    ['redirect()', (ctx: RequestContext) => ctx.res.redirect('/maintenance', 307), 307],
  ] as const) {
    it(`a catching middleware answers with ${name}: no year-long Cache-Control, the no-store in front back`, async () => {
      const catching: Middleware = async (ctx, next) => {
        try {
          await next()
        } catch {
          answer(ctx)
        }
      }
      await mount([sets({ 'Cache-Control': 'no-store' }), catching, throwsAfterNext])
      for (const path of ['app.js', 'a.txt']) {
        const res = await get(path, { 'Accept-Encoding': 'br' })
        expect(res.status).toBe(status)
        expect(res.headers.get('cache-control')).toBe('no-store')
        // The validators stay with body(), stream() and redirect(): only the framing goes
        expect(res.headers.get('content-length')).toBeNull()
      }
    })
  }

  it('after a 304, json(x).status(503): the Cache-Control goes back, the validators stay (the order the docs name)', async () => {
    await mount([])
    const validator = (await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('etag')!
    await app!.destroy()

    await mount([
      sets({ 'Cache-Control': 'no-store' }),
      async (ctx, next) => {
        await next()
        ctx.res.json(DOWN).status(503)
      },
    ])
    const res = await get('app.js', { 'Accept-Encoding': 'br', 'If-None-Match': validator })
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('etag')).toBe(validator)
    expect(res.headers.get('last-modified')).not.toBeNull()
    expect(await res.json()).toEqual(DOWN)
  })

  it('a 304 followed by a late json(): with status(503) a JSON without validators, under 304 the validators', async () => {
    await mount([])
    const validator = (await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('etag')!
    await app!.destroy()
    const conditional = { 'Accept-Encoding': 'br', 'If-None-Match': validator }

    await mount([answersAfterNext])
    const replaced = await get('app.js', conditional)
    expect(replaced.status).toBe(503)
    expectNoneOf(replaced, FILE_BODY_HEADERS)
    expect(await replaced.json()).toEqual(DOWN)
    await app!.destroy()

    await mount([
      async (ctx, next) => {
        await next()
        ctx.res.json(DOWN)
      },
    ])
    const kept = await get('app.js', conditional)
    expect(kept.status).toBe(304)
    expect(await kept.text()).toBe('')
    expect(kept.headers.get('etag')).toBe(validator)
    expect(kept.headers.get('last-modified')).not.toBeNull()
    expect(kept.headers.get('content-type')).toBeNull()
  })

  it('HEAD: no body, the same headers dropped', async () => {
    await mount([answersAfterNext])
    for (const [, path, headers, , kept] of REQUESTS) {
      const res = await get(path, headers, 'HEAD')
      expect(res.status).toBe(503)
      expect(await res.text()).toBe('')
      expect(res.headers.get('content-type')).toBe('application/json')
      expectNoneOf(res, FILE_BODY_HEADERS)
      expect(res.headers.get('cache-control')).toBe(kept)
    }
  })

  it('cors() and a session cookie in front: their headers stay, each once', async () => {
    const session: Middleware = async (ctx, next) => {
      ctx.res.cookie('sid', 'abc', { httpOnly: true })
      await next()
    }
    await mount([cors({ origin: 'http://o.test' }), session, answersAfterNext])
    const res = await get('app.js', { 'Accept-Encoding': 'br', Origin: 'http://o.test' })
    expect(res.status).toBe(503)
    expect(res.headers.getSetCookie()).toEqual(['sid=abc; Path=/; HttpOnly'])
    expect(res.headers.get('access-control-allow-origin')).toBe('http://o.test')
    expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding')
    expectNoneOf(res, FILE_BODY_HEADERS)
  })
})

// ─── On the wire: Bun's own server ───────────────────────────────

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

interface Wire {
  status: number
  headers: [string, string][]
  body: string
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
  if (head || code === 204 || code === 304) return { response: { status: code, headers, body: '' }, consumed: start }
  const lengths = headers.filter(([name]) => name === 'content-length')
  const chunked = headers.some(([name, value]) => name === 'transfer-encoding' && value === 'chunked')
  if (chunked) {
    if (lengths.length > 0) throw new Error('both Transfer-Encoding and Content-Length')
    let body = ''
    let at = start
    while (true) {
      const eol = buf.indexOf('\r\n', at)
      if (eol === -1) return null
      const size = Number.parseInt(buf.subarray(at, eol).toString('latin1'), 16)
      if (Number.isNaN(size)) throw new Error('not a chunk size')
      if (buf.length < eol + 4 + size) return null
      body += buf.subarray(eol + 2, eol + 2 + size).toString('latin1')
      at = eol + 4 + size
      if (size === 0) return { response: { status: code, headers, body }, consumed: at }
    }
  }
  if (lengths.length !== 1) throw new Error(`Content-Length lines: ${JSON.stringify(lengths)}`)
  const length = Number(lengths[0]![1])
  if (buf.length < start + length) return null
  return {
    response: { status: code, headers, body: buf.subarray(start, start + length).toString('latin1') },
    consumed: start + length,
  }
}

/** A raw keep-alive connection through `Bun.connect`. */
async function connect(port: number) {
  let buf = Buffer.alloc(0)
  let closed = false
  let wake: (() => void) | null = null
  const socket = await Bun.connect({
    hostname: '127.0.0.1',
    port,
    socket: {
      data(_socket, chunk) {
        buf = Buffer.concat([buf, Buffer.from(chunk)])
        wake?.()
      },
      close() {
        closed = true
        wake?.()
      },
      error() {
        closed = true
        wake?.()
      },
    },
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

  return {
    send,
    next,
    rest: () => buf.toString('latin1'),
    isClosed: () => closed,
    close: () => socket.end(),
  }
}

function values(res: Wire, name: string): string[] {
  return res.headers.filter(([key]) => key === name).map(([, value]) => value)
}

describe('serve-static - on the wire, Bun.serve', () => {
  async function listen(middleware: Middleware[]): Promise<number> {
    const port = await freePort()
    await mount(middleware)
    await app!.listen(port, '127.0.0.1')
    return port
  }

  /** `middleware` only for a request that asks for it, so the next one on the connection gets the file. */
  function onRequest(middleware: Middleware): Middleware {
    return (ctx, next) => (ctx.req.headers.has('x-replace') ? middleware(ctx, next) : next())
  }

  const SCENARIOS: [label: string, middleware: Middleware, status: number, body: unknown][] = [
    ['an error after next()', throwsAfterNext, 500, INTERNAL],
    ['a late status(503).json()', answersAfterNext, 503, DOWN],
  ]

  for (const [label, middleware, status, body] of SCENARIOS) {
    it(`${label}: framed by its own length, the next request on the connection answered whole`, async () => {
      const port = await listen([onRequest(middleware)])
      const conn = await connect(port)
      try {
        for (const [requestLabel, path, headers] of REQUESTS) {
          for (const method of ['GET', 'HEAD']) {
            conn.send(method, `/s/${path}`, { ...headers, 'X-Replace': '1' })
            const res = await conn.next(method === 'HEAD')
            expect({ requestLabel, method, status: res.status }).toEqual({ requestLabel, method, status })
            expect(values(res, 'content-encoding')).toEqual([])
            expect(values(res, 'content-range')).toEqual([])
            expect(values(res, 'etag')).toEqual([])
            if (method === 'GET') {
              const lengths = values(res, 'content-length')
              if (lengths.length > 0) expect(lengths).toEqual([String(Buffer.byteLength(res.body))])
              expect(JSON.parse(res.body)).toEqual(body)
            }

            conn.send('GET', '/s/a.txt')
            const next = await conn.next()
            expect(next.status).toBe(200)
            expect(next.body).toBe('aaaaaaaaaa')
          }
        }
        // Nothing past the answers, and the connection still serves
        expect(conn.rest()).toBe('')
        expect(conn.isClosed()).toBe(false)
      } finally {
        conn.close()
      }
    })
  }

  // A body or a stream written over the file after next() is framed by its own length or chunked: the file's
  // Content-Length would cut it short or make the next response its tail
  const LATE: [label: string, write: (ctx: RequestContext, text: string) => void][] = [
    ['body()', (ctx, text) => ctx.res.body(new TextEncoder().encode(text))],
    ['stream()', (ctx, text) => ctx.res.stream(streamOf(text))],
  ]
  const FILES: [label: string, path: string, headers: Record<string, string>, encoding: string | null][] = [
    ['a precompressed file', 'app.js', { 'Accept-Encoding': 'br' }, 'br'],
    ['a plain file', 'a.txt', {}, null],
    ['the file itself', 'app.js', {}, null],
  ]

  for (const [label, write] of LATE) {
    it(`a late ${label} over the file: its own framing, the whole body, the next request answered`, async () => {
      const port = await listen([
        onRequest(async (ctx, next) => {
          await next()
          write(ctx, ctx.req.headers.get('x-replace')!)
        }),
      ])
      const conn = await connect(port)
      try {
        for (const [fileLabel, path, headers, encoding] of FILES) {
          for (const text of ['a late body longer than the file it replaces', 'x']) {
            conn.send('GET', `/s/${path}`, { ...headers, 'X-Replace': text })
            const res = await conn.next()
            expect({ fileLabel, text, status: res.status, body: res.body }).toEqual({
              fileLabel,
              text,
              status: 200,
              body: text,
            })
            const lengths = values(res, 'content-length')
            if (lengths.length > 0) expect(lengths).toEqual([String(Buffer.byteLength(text))])
            // Still the file's: the body is the app's to encode (documented)
            expect(values(res, 'content-encoding')).toEqual(encoding === null ? [] : [encoding])

            conn.send('GET', '/s/a.txt')
            const next = await conn.next()
            expect(next.status).toBe(200)
            expect(next.body).toBe('aaaaaaaaaa')
          }
        }
        expect(conn.rest()).toBe('')
        expect(conn.isClosed()).toBe(false)
      } finally {
        conn.close()
      }
    })
  }

  it('an error the route throws after writing a length and a coding: framed by its own, the next request answered', async () => {
    const port = await listen([])
    const conn = await connect(port)
    try {
      for (let i = 0; i < 3; i++) {
        conn.send('GET', '/throw')
        const res = await conn.next()
        expect(res.status).toBe(404)
        const lengths = values(res, 'content-length')
        if (lengths.length > 0) expect(lengths).toEqual([String(Buffer.byteLength(res.body))])
        expect(values(res, 'content-encoding')).toEqual([])
        expect(values(res, 'cache-control')).toEqual([])
        expect(values(res, 'etag')).toEqual([])
        expect(values(res, 'last-modified')).toEqual([])
        expect(JSON.parse(res.body)).toEqual({ statusCode: 404, error: 'Not Found', message: 'Not Found' })

        conn.send('GET', '/s/a.txt')
        expect((await conn.next()).body).toBe('aaaaaaaaaa')
      }
      expect(conn.rest()).toBe('')
      expect(conn.isClosed()).toBe(false)
    } finally {
      conn.close()
    }
  })

  it('a late redirect() over a file: no header of the body, the next request answered', async () => {
    const port = await listen([
      onRequest(async (ctx, next) => {
        await next()
        ctx.res.redirect('/elsewhere')
      }),
    ])
    const conn = await connect(port)
    try {
      for (const headers of [{ 'Accept-Encoding': 'br' }, { Range: 'bytes=0-6' }, {}] as Record<string, string>[]) {
        conn.send('GET', '/s/app.js', { ...headers, 'X-Replace': '1' })
        const res = await conn.next()
        expect(res.status).toBe(302)
        expect(values(res, 'location')).toEqual(['/elsewhere'])
        for (const name of ['content-encoding', 'content-range', 'etag', 'last-modified', 'cache-control']) {
          expect([name, values(res, name)]).toEqual([name, []])
        }
        expect(res.body).toBe('')

        conn.send('GET', '/s/a.txt')
        expect((await conn.next()).body).toBe('aaaaaaaaaa')
      }
      expect(conn.rest()).toBe('')
      expect(conn.isClosed()).toBe(false)
    } finally {
      conn.close()
    }
  })

  it("a late status(503) alone over a file: the file's bytes framed as they are, its policy gone", async () => {
    const port = await listen([
      onRequest(async (ctx, next) => {
        await next()
        ctx.res.status(503)
      }),
    ])
    const conn = await connect(port)
    try {
      for (const [path, headers, body] of [
        ['app.js', { 'Accept-Encoding': 'br' }, 'br'],
        ['a.txt', {}, 'aaaaaaaaaa'],
      ] as const) {
        conn.send('GET', `/s/${path}`, { ...headers, 'X-Replace': '1' })
        const res = await conn.next()
        expect([path, res.status, res.body]).toEqual([path, 503, body])
        const lengths = values(res, 'content-length')
        if (lengths.length > 0) expect(lengths).toEqual([String(Buffer.byteLength(body))])
        expect(values(res, 'cache-control')).toEqual([])

        conn.send('GET', '/s/a.txt')
        expect((await conn.next()).body).toBe('aaaaaaaaaa')
      }
      expect(conn.rest()).toBe('')
      expect(conn.isClosed()).toBe(false)
    } finally {
      conn.close()
    }
  })

  it("a route catcher's 200 fallback after a throw: its own framing, no coding or policy, the next request answered", async () => {
    const port = await listen([])
    const conn = await connect(port)
    try {
      for (let i = 0; i < 3; i++) {
        conn.send('GET', '/fallback')
        const res = await conn.next()
        expect(res.status).toBe(200)
        const lengths = values(res, 'content-length')
        if (lengths.length > 0) expect(lengths).toEqual([String(Buffer.byteLength(res.body))])
        expect(values(res, 'content-encoding')).toEqual([])
        expect(values(res, 'cache-control')).toEqual([])
        expect(JSON.parse(res.body)).toEqual({ fallback: true })

        conn.send('GET', '/s/a.txt')
        expect((await conn.next()).body).toBe('aaaaaaaaaa')
      }
      expect(conn.rest()).toBe('')
      expect(conn.isClosed()).toBe(false)
    } finally {
      conn.close()
    }
  })

  it('a late redirect() over a HEAD of a file and over a 416: no Content-Type of the file', async () => {
    const port = await listen([
      onRequest(async (ctx, next) => {
        await next()
        ctx.res.redirect('/elsewhere')
      }),
    ])
    const conn = await connect(port)
    try {
      for (const [method, headers] of [
        ['HEAD', { 'Accept-Encoding': 'br' }],
        ['GET', { Range: 'bytes=999-' }],
      ] as const) {
        conn.send(method, '/s/app.js', { ...headers, 'X-Replace': '1' })
        const res = await conn.next(method === 'HEAD')
        expect([method, res.status]).toEqual([method, 302])
        for (const name of ['content-type', 'content-range', 'etag', 'content-encoding']) {
          expect([method, name, values(res, name)]).toEqual([method, name, []])
        }
        conn.send('GET', '/s/a.txt')
        expect((await conn.next()).body).toBe('aaaaaaaaaa')
      }
      expect(conn.rest()).toBe('')
    } finally {
      conn.close()
    }
  })
})
