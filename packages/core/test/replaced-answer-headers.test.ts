import { describe, expect, it } from 'bun:test'
import type { CanActivate, Middleware, RequestContext, ZodLike } from '../src/index.js'
import {
  BadRequestException,
  ConflictException,
  Controller,
  cors,
  ForbiddenException,
  Get,
  HttpException,
  Miia,
  Module,
  NotFoundException,
  Post,
  TooManyRequestsException,
  UnauthorizedException,
  UnprocessableException,
  Use,
  UseGuard,
} from '../src/index.js'

// A handler's answer that does not go out - an error or a late json() / text() / html() takes its place after the
// handler returned - must not lend it the headers that described its bytes: a stale Content-Length or
// Content-Encoding on a keep-alive connection is a framing desync, a stale Cache-Control / ETag poisons caches.
// A permissive cache policy the route wrote (route middleware, guards and handler) goes, the value from before the
// route comes back only when it is restrictive; a restrictive value and one written after the route stay.

const STALE = [
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'content-range',
  'etag',
  'last-modified',
  'content-md5',
  'content-digest',
  'repr-digest',
  'digest',
]
const ERROR_STALE = [...STALE, 'content-disposition']

/** What a static file handler or a download writes about its body. */
const FILE: Record<string, string> = {
  'Content-Type': 'text/javascript; charset=utf-8',
  'Content-Length': '2',
  'Content-Encoding': 'br',
  'Transfer-Encoding': 'chunked',
  'Content-Range': 'bytes 0-1/10',
  'Content-Disposition': 'attachment; filename="app.js"',
  ETag: 'W/"a-1"',
  'Last-Modified': 'Wed, 01 Jan 2020 00:00:00 GMT',
  'Content-MD5': 'XrY7u+Ae7tCTyyK7j1rNww==',
  'Content-Digest': 'sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:',
  'Repr-Digest': 'sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:',
  Digest: 'SHA-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=',
  'Cache-Control': 'public, max-age=31536000, immutable',
  Expires: 'Fri, 01 Jan 2100 00:00:00 GMT',
  'Accept-Ranges': 'bytes',
  'Content-Language': 'en',
}

const INTERNAL = { statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' }

/** A finite body read through `pull()`, which tells whether it was cancelled. */
function trackedBody(text = 'br'): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(text))
      else controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, cancelled: () => cancelled }
}

/** The headers named, null where missing: a failure names every header at once. */
function pick(res: Response, names: string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((name) => [name, res.headers.get(name)]))
}

function nulls(names: string[]): Record<string, null> {
  return Object.fromEntries(names.map((name) => [name, null]))
}

function expectNoneOf(res: Response, names: string[]): void {
  expect(pick(res, names)).toEqual(nulls(names))
}

async function get(app: Miia, path: string, headers?: Record<string, string>, method = 'GET'): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { method, headers }))
}

interface FileRoute {
  /** The bodies the handler streamed, in request order. */
  bodies: ReturnType<typeof trackedBody>[]
  handler: (ctx: RequestContext) => Promise<void>
}

/** A handler that answers like serve-static: the file's headers, Vary appended to, a stream as the body. */
function fileRoute(headers: Record<string, string> = FILE, status = 206): FileRoute {
  const bodies: ReturnType<typeof trackedBody>[] = []
  return {
    bodies,
    async handler(ctx) {
      await Promise.resolve()
      for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
      const vary = ctx.res.getHeader('vary')
      ctx.res.header('Vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding')
      const body = trackedBody()
      bodies.push(body)
      ctx.res.status(status).stream(body.stream)
    },
  }
}

function throwsAfterNext(error: () => unknown): Middleware {
  return async (_ctx, next) => {
    await next()
    throw error()
  }
}

function sets(headers: Record<string, string>): Middleware {
  return async (ctx, next) => {
    for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
    await next()
  }
}

/** A handler that writes `headers` and a body, as a static file or an API answer would. */
function writes(headers: Record<string, string>, status = 200): (ctx: RequestContext) => void {
  return (ctx) => {
    for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
    ctx.res.status(status).body(new TextEncoder().encode('file'))
  }
}

type Where = 'global' | 'route'

/** `middleware` around the route `/f`, global or on the route itself. */
async function mount(
  where: Where,
  handler: (ctx: RequestContext) => unknown,
  middleware: Middleware[],
  globalBefore: Middleware[] = [],
): Promise<Miia> {
  const app = new Miia({ logger: false })
  if (where === 'global') app.use(...globalBefore, ...middleware)
  else if (globalBefore.length > 0) app.use(...globalBefore)
  app.addRoute('GET', '/f', handler, where === 'route' ? { middlewares: middleware } : {})
  await app.init()
  return app
}

const ERRORS: [label: string, error: () => unknown, status: number, body: unknown][] = [
  ['an unexpected error', () => new Error('boom'), 500, INTERNAL],
  [
    'an HttpException(503)',
    () => new HttpException(503, 'down'),
    503,
    { statusCode: 503, error: 'Service Unavailable', message: 'down' },
  ],
  [
    'a NotFoundException',
    () => new NotFoundException('gone'),
    404,
    { statusCode: 404, error: 'Not Found', message: 'gone' },
  ],
]

describe('an error thrown after the handler returned', () => {
  for (const where of ['global', 'route'] as const) {
    for (const [label, error, status, body] of ERRORS) {
      it(`${where} middleware, ${label}: none of the headers of the handler's answer go out`, async () => {
        const file = fileRoute()
        const app = await mount(where, file.handler, [throwsAfterNext(error)])
        const res = await get(app, '/f')
        expect(res.status).toBe(status)
        expect(res.headers.get('content-type')).toBe('application/json')
        expectNoneOf(res, ERROR_STALE)
        // Nothing set them before the handler, so none go out
        expect(pick(res, ['cache-control', 'expires'])).toEqual({ 'cache-control': null, expires: null })
        // Not about the body: they stay
        expect(pick(res, ['accept-ranges', 'content-language', 'vary'])).toEqual({
          'accept-ranges': 'bytes',
          'content-language': 'en',
          vary: 'Accept-Encoding',
        })
        expect(await res.json()).toEqual(body)
        expect(file.bodies[0]!.cancelled()).toBe(true)
        await app.destroy()
      })
    }
  }

  it('a @Use middleware that throws after next() drops them too', async () => {
    const file = fileRoute()

    @Controller('/c')
    @Use(throwsAfterNext(() => new Error('boom')))
    class Ctrl {
      @Get('/f')
      handler(ctx: RequestContext) {
        return file.handler(ctx)
      }
    }

    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)
    const res = await get(app, '/c/f')
    expect(res.status).toBe(500)
    expectNoneOf(res, [...ERROR_STALE, 'cache-control', 'expires'])
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await res.json()).toEqual(INTERNAL)
    expect(file.bodies[0]!.cancelled()).toBe(true)
    await app.destroy()
  })

  it('a synchronous handler and a body() answer are dropped the same way', async () => {
    const bytes = new TextEncoder().encode('id,name\n1,a\n')
    const handler = (ctx: RequestContext) => {
      ctx.res
        .header('Content-Type', 'text/csv')
        .header('Content-Disposition', 'attachment; filename="users.csv"')
        .header('Content-Length', String(bytes.length))
        .header('Content-Digest', 'sha-256=:abc=:')
        .header('Repr-Digest', 'sha-256=:abc=:')
        .header('Digest', 'SHA-256=abc=')
        .header('Content-MD5', 'abc=')
        .header('Cache-Control', 'private, max-age=600')
        .body(bytes)
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, handler, [throwsAfterNext(() => new Error('boom'))])
      const res = await get(app, '/f')
      expect(res.status).toBe(500)
      expectNoneOf(res, ERROR_STALE)
      // Restrictive: kept
      expect(res.headers.get('cache-control')).toBe('private, max-age=600')
      expect(await res.json()).toEqual(INTERNAL)
      await app.destroy()
    }
  })

  it('Content-Disposition and the digests of a download never reach the error, HttpException or not', async () => {
    const headers = {
      'Content-Disposition': 'attachment; filename="report.pdf"',
      'Content-MD5': 'XrY7u+Ae7tCTyyK7j1rNww==',
      'Content-Digest': 'sha-512=:abc=:',
      'Repr-Digest': 'sha-512=:abc=:',
      Digest: 'SHA-512=abc=',
    }
    for (const [, error, status] of ERRORS) {
      for (const where of ['global', 'route'] as const) {
        const file = fileRoute(headers, 200)
        const app = await mount(where, file.handler, [throwsAfterNext(error)])
        const res = await get(app, '/f')
        expect(res.status).toBe(status)
        expectNoneOf(
          res,
          Object.keys(headers).map((name) => name.toLowerCase()),
        )
        await app.destroy()
      }
    }
  })

  it('a handler that returned a Response: its Cache-Control on ctx.res does not reach the error', async () => {
    let body: ReturnType<typeof trackedBody> | undefined
    const handler = (ctx: RequestContext) => {
      ctx.res.header('Cache-Control', 'public, max-age=3600').header('ETag', '"r"')
      body = trackedBody()
      return new Response(body.stream, { headers: { 'Content-Type': 'text/plain' } })
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, handler, [throwsAfterNext(() => new Error('boom'))], [sets({ 'X-Id': '1' })])
      const res = await get(app, '/f')
      expect(res.status).toBe(500)
      expectNoneOf(res, ['cache-control', 'etag'])
      expect(res.headers.get('x-id')).toBe('1')
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(body!.cancelled()).toBe(true)
      await app.destroy()
    }
  })

  it('header names are matched in any case', async () => {
    const file = fileRoute({
      ETAG: '"x"',
      'Content-ENCODING': 'gzip',
      'CACHE-control': 'public, max-age=86400',
      'content-LENGTH': '2',
      'LAST-MODIFIED': 'Wed, 01 Jan 2020 00:00:00 GMT',
      'CONTENT-range': 'bytes 0-1/2',
      'content-DISPOSITION': 'inline',
      EXPIRES: 'Fri, 01 Jan 2100 00:00:00 GMT',
    })
    for (const where of ['global', 'route'] as const) {
      const app = await mount(
        where,
        file.handler,
        [throwsAfterNext(() => new Error('boom'))],
        [sets({ 'cache-CONTROL': 'no-store', EXPIRES: '0' })],
      )
      const res = await get(app, '/f')
      expect(res.status).toBe(500)
      expectNoneOf(res, ERROR_STALE)
      expect(pick(res, ['cache-control', 'expires'])).toEqual({ 'cache-control': 'no-store', expires: '0' })
      await app.destroy()
    }
  })

  describe('Cache-Control and Expires', () => {
    for (const where of ['global', 'route'] as const) {
      it(`${where}: go back to what a global middleware set before next()`, async () => {
        for (const policy of [
          { 'Cache-Control': 'no-store', Expires: '0' },
          { 'Cache-Control': 'private, no-cache' },
          { Expires: 'Thu, 01 Jan 1970 00:00:00 GMT' },
        ] as Record<string, string>[]) {
          const file = fileRoute()
          const app = await mount(where, file.handler, [throwsAfterNext(() => new Error('boom'))], [sets(policy)])
          const res = await get(app, '/f')
          expect(res.status).toBe(500)
          expect(pick(res, ['cache-control', 'expires'])).toEqual({
            'cache-control': policy['Cache-Control'] ?? null,
            expires: policy.Expires ?? null,
          })
          expectNoneOf(res, ERROR_STALE)
          await app.destroy()
        }
      })
    }

    it('a route middleware is part of the route: back to the value before the route', async () => {
      const file = fileRoute()
      const app = new Miia({ logger: false }).use(
        sets({ 'Cache-Control': 'no-store' }),
        throwsAfterNext(() => new HttpException(503, 'down')),
      )
      app.addRoute('GET', '/f', file.handler, { middlewares: [sets({ 'Cache-Control': 'private, max-age=0' })] })
      await app.init()
      const res = await get(app, '/f')
      expect(res.status).toBe(503)
      expect(res.headers.get('cache-control')).toBe('no-store')
      await app.destroy()
    })

    it('a policy a global middleware writes after the route, before the throw, is kept; a route middleware writes for the route', async () => {
      const late: Middleware = async (ctx, next) => {
        await next()
        ctx.res.header('Cache-Control', 'public, max-age=600').header('Expires', 'Fri, 01 Jan 2100 00:00:00 GMT')
        throw new Error('boom')
      }
      for (const before of [[], [sets({ 'Cache-Control': 'no-store' })]]) {
        for (const where of ['global', 'route'] as const) {
          const app = await mount(where, fileRoute().handler, [late], before)
          const res = await get(app, '/f')
          expect(res.status).toBe(500)
          expect(pick(res, ['cache-control', 'expires'])).toEqual(
            where === 'global'
              ? { 'cache-control': 'public, max-age=600', expires: 'Fri, 01 Jan 2100 00:00:00 GMT' }
              : { 'cache-control': before.length === 0 ? null : 'no-store', expires: null },
          )
          await app.destroy()
        }
      }
    })
  })

  it('keeps every Set-Cookie exactly once, a deleteCookie() included', async () => {
    const session: Middleware = async (ctx, next) => {
      ctx.res.cookie('sid', 'abc', { httpOnly: true, secure: true, sameSite: 'lax' })
      ctx.res.cookie('theme', 'dark')
      ctx.res.deleteCookie('old')
      await next()
    }
    const handler = async (ctx: RequestContext) => {
      await fileRoute().handler(ctx)
      ctx.res.cookie('seen', '1', { maxAge: 60 })
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, handler, [throwsAfterNext(() => new Error('boom'))], [session])
      const res = await get(app, '/f')
      expect(res.status).toBe(500)
      const cookies = res.headers.getSetCookie()
      expect(cookies.length).toBe(4)
      expect(cookies[0]).toBe('sid=abc; Path=/; HttpOnly; Secure; SameSite=Lax')
      expect(cookies[1]).toBe('theme=dark; Path=/')
      expect(cookies[2]).toStartWith('old=; ')
      expect(cookies[2]).toContain('Max-Age=0')
      expect(cookies[3]).toBe('seen=1; Path=/; Max-Age=60')
      expectNoneOf(res, ERROR_STALE)
      await app.destroy()
    }
  })

  it('keeps the cors() headers and Vary: Origin, Accept-Encoding, each once', async () => {
    const policy = cors({ origin: 'http://o.test', credentials: true, exposedHeaders: ['X-Id'] })
    for (const where of ['global', 'route'] as const) {
      const file = fileRoute()
      const app = await mount(where, file.handler, [throwsAfterNext(() => new Error('boom'))], [policy])
      const res = await get(app, '/f', { Origin: 'http://o.test' })
      expect(res.status).toBe(500)
      expect(pick(res, ['access-control-allow-origin', 'access-control-allow-credentials', 'vary'])).toEqual({
        'access-control-allow-origin': 'http://o.test',
        'access-control-allow-credentials': 'true',
        vary: 'Origin, Accept-Encoding',
      })
      expect(res.headers.get('access-control-expose-headers')).toBe('X-Id')
      expect([...res.headers].filter(([name]) => name === 'vary').length).toBe(1)
      expectNoneOf(res, [...ERROR_STALE, 'cache-control', 'expires'])
      await app.destroy()
    }
  })

  it('HEAD: no body, the same headers dropped', async () => {
    for (const where of ['global', 'route'] as const) {
      const file = fileRoute()
      const app = await mount(where, file.handler, [throwsAfterNext(() => new Error('boom'))], [sets({ 'X-Id': '1' })])
      const res = await get(app, '/f', undefined, 'HEAD')
      expect(res.status).toBe(500)
      expect(await res.text()).toBe('')
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('x-id')).toBe('1')
      expectNoneOf(res, [...ERROR_STALE, 'cache-control', 'expires'])
      await app.destroy()
    }
  })

  it('after a late json() replaced the answer, an error outside still drops the file and restores the policy', async () => {
    const replace: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(503).json({ down: true })
    }
    const file = fileRoute()
    const app = new Miia({ logger: false }).use(
      sets({ 'Cache-Control': 'no-store' }),
      throwsAfterNext(() => new Error('boom')),
      replace,
    )
    app.addRoute('GET', '/f', file.handler)
    await app.init()
    const res = await get(app, '/f')
    expect(res.status).toBe(500)
    expectNoneOf(res, ERROR_STALE)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual(INTERNAL)
    expect(file.bodies[0]!.cancelled()).toBe(true)
    await app.destroy()
  })
})

describe('json(), text() and html() after the handler returned', () => {
  const WRITES: [name: string, write: (ctx: RequestContext) => void, type: string, body: string][] = [
    ['json()', (ctx) => ctx.res.json({ down: true }), 'application/json', '{"down":true}'],
    ['text()', (ctx) => ctx.res.text('down'), 'text/plain; charset=utf-8', 'down'],
    ['html()', (ctx) => ctx.res.html('<p>down</p>'), 'text/html; charset=utf-8', '<p>down</p>'],
  ]

  for (const where of ['global', 'route'] as const) {
    for (const [name, write, type, body] of WRITES) {
      for (const status of [503, undefined]) {
        it(`${where}, ${name}${status ? ` with status(${status})` : ''}: drops what described the old bytes`, async () => {
          const late: Middleware = async (ctx, next) => {
            await next()
            if (status !== undefined) ctx.res.status(status)
            write(ctx)
          }
          const file = fileRoute()
          const app = await mount(where, file.handler, [late])
          const res = await get(app, '/f')
          // The status is the app's to set: without status() the handler's stays
          expect(res.status).toBe(status ?? 206)
          expect(res.headers.get('content-type')).toBe(type)
          expectNoneOf(res, STALE)
          // Neither describes the bytes: a middleware that transforms the answer keeps them, one that replaces it
          // sets its own
          expect(pick(res, ['content-disposition', 'accept-ranges', 'vary'])).toEqual({
            'content-disposition': FILE['Content-Disposition']!,
            'accept-ranges': 'bytes',
            vary: 'Accept-Encoding',
          })
          // A status of its own from 300 on: the route's permission to cache is not the middleware's answer's
          expect(pick(res, ['cache-control', 'expires'])).toEqual(
            status === undefined
              ? { 'cache-control': FILE['Cache-Control']!, expires: FILE.Expires! }
              : { 'cache-control': null, expires: null },
          )
          expect(await res.text()).toBe(body)
          expect(file.bodies[0]!.cancelled()).toBe(true)
          await app.destroy()
        })
      }
    }
  }

  it('keeps a header set after the write', async () => {
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res
        .status(503)
        .json({ down: true })
        .header('ETag', '"new"')
        .header('Cache-Control', 'no-store')
        .header('Content-Disposition', 'inline')
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, fileRoute().handler, [late])
      const res = await get(app, '/f')
      expect(res.status).toBe(503)
      expect(pick(res, ['etag', 'cache-control', 'content-disposition'])).toEqual({
        etag: '"new"',
        'cache-control': 'no-store',
        'content-disposition': 'inline',
      })
      expect(await res.json()).toEqual({ down: true })
      await app.destroy()
    }
  })

  it('keeps every Set-Cookie exactly once and the cors() headers', async () => {
    const policy = cors({ origin: 'http://o.test' })
    const session: Middleware = async (ctx, next) => {
      ctx.res.cookie('sid', 'abc').cookie('theme', 'dark')
      await next()
    }
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(503).json({ down: true })
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, fileRoute().handler, [late], [policy, session])
      const res = await get(app, '/f', { Origin: 'http://o.test' })
      expect(res.status).toBe(503)
      expect(res.headers.getSetCookie()).toEqual(['sid=abc; Path=/', 'theme=dark; Path=/'])
      expect(res.headers.get('access-control-allow-origin')).toBe('http://o.test')
      expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding')
      expectNoneOf(res, STALE)
      await app.destroy()
    }
  })

  it('HEAD: no body, the same headers dropped', async () => {
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(503).json({ down: true })
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, fileRoute().handler, [late])
      const res = await get(app, '/f', undefined, 'HEAD')
      expect(res.status).toBe(503)
      expect(await res.text()).toBe('')
      expect(res.headers.get('content-type')).toBe('application/json')
      expectNoneOf(res, STALE)
      await app.destroy()
    }
  })

  it('under 204, 205 and 304 the validators stay and no body goes out', async () => {
    for (const code of [204, 205, 304]) {
      const late: Middleware = async (ctx, next) => {
        await next()
        ctx.res.status(code).json({ ignored: true })
      }
      const app = await mount('global', fileRoute().handler, [late])
      const res = await get(app, '/f')
      expect(res.status).toBe(code)
      expect(await res.text()).toBe('')
      expect(pick(res, ['etag', 'last-modified'])).toEqual({
        etag: FILE.ETag!,
        'last-modified': FILE['Last-Modified']!,
      })
      expectNoneOf(res, ['content-type', 'content-length', 'content-encoding'])
      // A 304 carries the policy a 200 would (RFC 9110), so even one of the middleware's own keeps the route's
      expect(res.headers.get('cache-control')).toBe(FILE['Cache-Control']!)
      await app.destroy()
    }
  })

  describe('ctx.res.build() transforms', () => {
    const csv = 'id,name\n1,a\n'

    it('build() then body(): Content-Type, Content-Disposition and Cache-Control stay', async () => {
      const handler = (ctx: RequestContext) => {
        const bytes = new TextEncoder().encode(csv)
        ctx.res
          .header('Content-Type', 'text/csv')
          .header('Content-Disposition', 'attachment; filename="users.csv"')
          .header('Cache-Control', 'private, max-age=60')
          .header('Content-Length', String(bytes.length))
          .body(bytes)
      }
      const upper: Middleware = async (ctx, next) => {
        await next()
        const text = await ctx.res.build().text()
        ctx.res.body(new TextEncoder().encode(text.toUpperCase()))
      }
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [upper])
        const res = await get(app, '/f')
        expect(res.status).toBe(200)
        expect(pick(res, ['content-type', 'content-disposition', 'cache-control'])).toEqual({
          'content-type': 'text/csv',
          'content-disposition': 'attachment; filename="users.csv"',
          'cache-control': 'private, max-age=60',
        })
        expect(await res.text()).toBe(csv.toUpperCase())
        await app.destroy()
      }
    })

    it('build() then a json() envelope: Cache-Control stays, the stale Content-Length goes', async () => {
      const handler = (ctx: RequestContext) => {
        ctx.res
          .header('Cache-Control', 'private, max-age=60')
          .header('Content-Length', '7')
          .header('ETag', '"a"')
          .json({ a: 1 })
      }
      const envelope: Middleware = async (ctx, next) => {
        await next()
        const data = await ctx.res.build().json()
        ctx.res.json({ data, meta: { version: 2 } })
      }
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [envelope])
        const res = await get(app, '/f')
        expect(res.status).toBe(200)
        expect(res.headers.get('cache-control')).toBe('private, max-age=60')
        expect(res.headers.get('content-type')).toBe('application/json')
        expectNoneOf(res, ['content-length', 'etag'])
        expect(await res.json()).toEqual({ data: { a: 1 }, meta: { version: 2 } })
        await app.destroy()
      }
    })
  })
})

describe('body(), stream() and redirect() after the handler returned', () => {
  it('body() and stream() drop only the framing, redirect() every header of a body and the route policy', async () => {
    const writes: [name: string, write: (ctx: RequestContext) => void][] = [
      ['body()', (ctx) => ctx.res.body(new TextEncoder().encode('xx'))],
      ['stream()', (ctx) => ctx.res.stream(trackedBody('xx').stream)],
      ['redirect()', (ctx) => ctx.res.redirect('/elsewhere')],
    ]
    for (const [name, write] of writes) {
      for (const where of ['global', 'route'] as const) {
        const late: Middleware = async (ctx, next) => {
          await next()
          write(ctx)
        }
        const app = await mount(where, fileRoute().handler, [late])
        const res = await get(app, '/f')
        expect(res.headers.get('content-disposition')).toBe(FILE['Content-Disposition']!)
        expectNoneOf(res, ['content-length', 'transfer-encoding'])
        if (name === 'redirect()') {
          // A redirect has no body: none of what described one stays
          expect(res.status).toBe(302)
          expect(res.headers.get('location')).toBe('/elsewhere')
          expectNoneOf(res, [...STALE, 'content-type', 'cache-control', 'expires'])
        } else {
          expect(pick(res, ['etag', 'last-modified', 'content-range'])).toEqual({
            etag: FILE.ETag!,
            'last-modified': FILE['Last-Modified']!,
            'content-range': FILE['Content-Range']!,
          })
          // A pass-through transform keeps describing the bytes; the status is the handler's
          expect(res.status).toBe(206)
          expect(pick(res, ['content-type', 'content-encoding', 'cache-control'])).toEqual({
            'content-type': FILE['Content-Type']!,
            'content-encoding': 'br',
            'cache-control': FILE['Cache-Control']!,
          })
          expect(await res.text()).toBe('xx')
        }
        await app.destroy()
      }
    }
  })

  it('a pass-through transform through build() keeps its coding and range, a length set after it stays', async () => {
    const passThrough: Middleware = async (ctx, next) => {
      await next()
      const bytes = new Uint8Array(await ctx.res.build().arrayBuffer())
      ctx.res.body(bytes).header('Content-Length', String(bytes.length))
    }
    const app = await mount('global', fileRoute().handler, [passThrough])
    const res = await get(app, '/f')
    expect(res.status).toBe(206)
    expect(pick(res, ['content-length', 'content-encoding', 'content-range', 'etag'])).toEqual({
      'content-length': '2',
      'content-encoding': 'br',
      'content-range': FILE['Content-Range']!,
      etag: FILE.ETag!,
    })
    expect(await res.text()).toBe('br')
    await app.destroy()
  })

  it('before the handler returned they drop no framing', async () => {
    const app = new Miia({ logger: false })
    app.addRoute('GET', '/f', (ctx) => {
      ctx.res.header('Content-Length', '2').body(new TextEncoder().encode('xx'))
    })
    await app.init()
    expect((await get(app, '/f')).headers.get('content-length')).toBe('2')
    await app.destroy()
  })
})

describe('unchanged', () => {
  describe('a handler that sets headers and throws', () => {
    const CASES: [label: string, headers: Record<string, string>, error: () => unknown, status: number][] = [
      [
        'WWW-Authenticate with a 401',
        { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
        () => new UnauthorizedException(),
        401,
      ],
      ['Retry-After with a 429', { 'Retry-After': '30' }, () => new TooManyRequestsException(), 429],
      [
        'Content-Range with a 416',
        { 'Content-Range': 'bytes */10', 'Accept-Ranges': 'bytes' },
        () => new HttpException(416, 'Range Not Satisfiable'),
        416,
      ],
      [
        'ETag and Last-Modified with a 412',
        { ETag: '"x"', 'Last-Modified': 'Wed, 01 Jan 2020 00:00:00 GMT' },
        () => new HttpException(412, 'Precondition Failed'),
        412,
      ],
      ['Allow with a 405', { Allow: 'GET, HEAD' }, () => new HttpException(405, 'Method Not Allowed'), 405],
      [
        'Location and a custom header with a 409',
        { Location: '/items/1', 'X-Id': 'r1' },
        () => new HttpException(409, 'x'),
        409,
      ],
    ]
    for (const [label, headers, error, status] of CASES) {
      for (const where of ['none', 'global', 'route'] as const) {
        for (const async of [false, true]) {
          it(`${label}: kept (${where === 'none' ? 'no pipeline' : `${where} middleware`}, ${async ? 'async' : 'sync'})`, async () => {
            const handler = async
              ? async (ctx: RequestContext) => {
                  await Promise.resolve()
                  for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
                  throw error()
                }
              : (ctx: RequestContext) => {
                  for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
                  throw error()
                }
            const app =
              where === 'none'
                ? await mount('global', handler, [])
                : await mount(where, handler, [sets({ 'X-Id': '1' })])
            const res = await get(app, '/f')
            expect(res.status).toBe(status)
            expect(
              pick(
                res,
                Object.keys(headers).map((name) => name.toLowerCase()),
              ),
            ).toEqual(Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])))
            expect(res.headers.get('content-type')).toBe('application/json')
            await app.destroy()
          })
        }
      }
    }
  })

  it("a handler's own header('ETag').json() keeps the ETag", async () => {
    const handler = (ctx: RequestContext) => {
      ctx.res.header('ETag', '"v1"').header('Last-Modified', 'Wed, 01 Jan 2020 00:00:00 GMT').json({ a: 1 })
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, handler, [sets({ 'X-Id': '1' })])
      const res = await get(app, '/f')
      expect(res.status).toBe(200)
      expect(pick(res, ['etag', 'last-modified'])).toEqual({
        etag: '"v1"',
        'last-modified': 'Wed, 01 Jan 2020 00:00:00 GMT',
      })
      expect(await res.json()).toEqual({ a: 1 })
      await app.destroy()
    }
  })

  it('a 204 a middleware turns back to 200: the value is sent and the handler headers stay', async () => {
    const reopen: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(200)
    }
    const handlers: [type: string | null, handler: (ctx: RequestContext) => unknown][] = [
      [
        null,
        (ctx) => {
          ctx.res.status(204).header('ETag', '"x"').header('Cache-Control', 'private, max-age=60')
          return { a: 1 }
        },
      ],
      [
        'application/vnd.api+json',
        (ctx) => {
          ctx.res
            .status(204)
            .header('ETag', '"x"')
            .header('Cache-Control', 'private, max-age=60')
            .header('Content-Type', 'application/vnd.api+json')
          return { a: 1 }
        },
      ],
    ]
    for (const [type, handler] of handlers) {
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [reopen])
        const res = await get(app, '/f')
        expect(res.status).toBe(200)
        expect(pick(res, ['etag', 'cache-control', 'content-type'])).toEqual({
          etag: '"x"',
          'cache-control': 'private, max-age=60',
          'content-type': type ?? 'application/json',
        })
        expect(await res.json()).toEqual({ a: 1 })
        await app.destroy()
      }
    }
  })
})

describe('the cache policy of the route', () => {
  const NO_STORE = sets({ 'Cache-Control': 'no-store' })
  const FUTURE = 'Fri, 01 Jan 2100 00:00:00 GMT'

  it('A: a no-store written in finally around the throwing middleware stays', async () => {
    const finallyNoStore: Middleware = async (ctx, next) => {
      try {
        await next()
      } finally {
        ctx.res.header('Cache-Control', 'no-store')
      }
    }
    for (const handler of [fileRoute().handler, writes({ ETag: '"x"' })]) {
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [finallyNoStore, throwsAfterNext(() => new Error('boom'))])
        const res = await get(app, '/f')
        expect(res.status).toBe(500)
        expect(res.headers.get('cache-control')).toBe('no-store')
        await app.destroy()
      }
    }
  })

  it('B: a policy written after next() right before the throw stays, whether the route wrote one or not', async () => {
    const forbid: Middleware = async (ctx, next) => {
      await next()
      ctx.res.header('Cache-Control', 'private, no-store').header('CDN-Cache-Control', 'no-store')
      throw new ForbiddenException()
    }
    for (const handler of [fileRoute().handler, writes({ ETag: '"x"' })]) {
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [forbid])
        const res = await get(app, '/f')
        expect(res.status).toBe(403)
        expect(pick(res, ['cache-control', 'cdn-cache-control'])).toEqual({
          'cache-control': 'private, no-store',
          'cdn-cache-control': 'no-store',
        })
        await app.destroy()
      }
    }
  })

  describe('J: a restrictive value the route wrote stays, and so does its cookie', () => {
    const RESTRICTIVE: [name: string, value: string][] = [
      ['Cache-Control', 'no-store'],
      ['Cache-Control', 'no-cache'],
      ['Cache-Control', 'private'],
      ['Cache-Control', 'NO-STORE'],
      ['Cache-Control', 'max-age=0, must-revalidate, Private'],
      ['Cache-Control', 'public,no-store'],
      ['Expires', 'Thu, 01 Jan 1970 00:00:00 GMT'],
      ['Expires', '0'],
      ['Expires', 'not a date'],
    ]
    for (const [name, value] of RESTRICTIVE) {
      it(`${name}: ${value}`, async () => {
        const handler = (ctx: RequestContext) => {
          ctx.res.cookie('sid', 'secret', { httpOnly: true }).header(name, value).json({ me: 1 })
        }
        for (const where of ['global', 'route'] as const) {
          for (const before of [[], [sets({ 'Cache-Control': 'public, max-age=60', Expires: FUTURE })]]) {
            const app = await mount(where, handler, [throwsAfterNext(() => new NotFoundException())], before)
            const res = await get(app, '/f')
            expect(res.status).toBe(404)
            expect(res.headers.get(name)).toBe(value)
            expect(res.headers.getSetCookie()).toEqual(['sid=secret; Path=/; HttpOnly'])
            await app.destroy()
          }
        }
      })
    }
  })

  describe('a permissive value the route wrote goes back to the one before the route', () => {
    const PERMISSIVE: [name: string, value: string][] = [
      ['Cache-Control', 'public, max-age=31536000, immutable'],
      ['Cache-Control', 's-maxage=600'],
      ['Cache-Control', 'public, s-maxage=600, stale-while-revalidate=30'],
      ['Cache-Control', 'max-age=60'],
      // Names that only contain a restrictive one are not it
      ['Cache-Control', 'public, max-age=600, x-no-store-ext, community="private"'],
      // A field-qualified one restricts only the fields it names
      ['Cache-Control', 'private="Set-Cookie", max-age=600'],
      ['Cache-Control', 'no-cache="Set-Cookie", max-age=600'],
      ['Expires', FUTURE],
    ]
    const BEFORE: [label: string, before: Middleware[], expected: (name: string) => string | null][] = [
      [
        'under a global no-store',
        [sets({ 'Cache-Control': 'no-store', Expires: '0' })],
        (n) => (n === 'Expires' ? '0' : 'no-store'),
      ],
      ['with none before the route', [], () => null],
    ]
    for (const [name, value] of PERMISSIVE) {
      for (const [label, before, expected] of BEFORE) {
        it(`${name}: ${value}, ${label}`, async () => {
          for (const where of ['global', 'route'] as const) {
            const app = await mount(
              where,
              writes({ [name]: value }),
              [throwsAfterNext(() => new Error('boom'))],
              before,
            )
            const res = await get(app, '/f')
            expect(res.status).toBe(500)
            expect(res.headers.get(name)).toBe(expected(name))
            await app.destroy()
          }
        })
      }

      it(`${name}: ${value}, over a route middleware's value: back to the one before the route`, async () => {
        for (const global of [[], [sets({ 'Cache-Control': 'no-store', Expires: '0' })]]) {
          const app = new Miia({ logger: false }).use(
            ...global,
            throwsAfterNext(() => new Error('boom')),
          )
          app.addRoute('GET', '/f', writes({ [name]: value }), {
            middlewares: [
              sets({ [name]: name === 'Expires' ? 'Wed, 01 Jan 2099 00:00:00 GMT' : 'private, max-age=0' }),
            ],
          })
          await app.init()
          const res = await get(app, '/f')
          expect(res.status).toBe(500)
          expect(res.headers.get(name)).toBe(global.length === 0 ? null : name === 'Expires' ? '0' : 'no-store')
          await app.destroy()
        }
      })
    }
  })

  describe('C: an answer a middleware writes in the place of a file, under a status of its own', () => {
    const FILE_POLICY = {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=86400',
      ETag: '"f"',
    }
    const ANSWERS: [name: string, answer: (ctx: RequestContext) => void, status: number][] = [
      ['status(503).json()', (ctx) => ctx.res.status(503).json({ down: true }), 503],
      ['status(503).text()', (ctx) => ctx.res.status(503).text('down'), 503],
      ['status(503).html()', (ctx) => ctx.res.status(503).html('<p>down</p>'), 503],
      ['status(503).body()', (ctx) => ctx.res.status(503).body(new TextEncoder().encode('down')), 503],
      ['status(503).stream()', (ctx) => ctx.res.status(503).stream(trackedBody('down').stream), 503],
      ['redirect()', (ctx) => ctx.res.redirect('/maintenance', 307), 307],
    ]
    const catching = (answer: (ctx: RequestContext) => void): Middleware => {
      return async (ctx, next) => {
        try {
          await next()
        } catch {
          answer(ctx)
        }
      }
    }
    const lateAnswer = (answer: (ctx: RequestContext) => void): Middleware => {
      return async (ctx, next) => {
        await next()
        answer(ctx)
      }
    }
    for (const [name, answer, status] of ANSWERS) {
      for (const method of ['GET', 'HEAD']) {
        it(`${method}, ${name}: the file's Cache-Control and CDN-Cache-Control do not go out`, async () => {
          for (const before of [[], [NO_STORE]]) {
            for (const chain of [[catching(answer), throwsAfterNext(() => new Error('boom'))], [lateAnswer(answer)]]) {
              const app = await mount('global', writes(FILE_POLICY), chain, before)
              const res = await get(app, '/f', undefined, method)
              expect(res.status).toBe(status)
              expect(pick(res, ['cache-control', 'cdn-cache-control'])).toEqual({
                'cache-control': before.length === 0 ? null : 'no-store',
                'cdn-cache-control': null,
              })
              await app.destroy()
            }
          }
        })
      }
    }

    it('a late 2xx answer keeps the policy', async () => {
      for (const answer of [
        (ctx: RequestContext) => ctx.res.status(200).json({ wrapped: true }),
        (ctx: RequestContext) => ctx.res.json({ wrapped: true }),
      ]) {
        const app = await mount('global', writes(FILE_POLICY), [lateAnswer(answer)], [NO_STORE])
        const res = await get(app, '/f')
        expect(res.status).toBe(200)
        expect(pick(res, ['cache-control', 'cdn-cache-control'])).toEqual({
          'cache-control': FILE_POLICY['Cache-Control'],
          'cdn-cache-control': FILE_POLICY['CDN-Cache-Control'],
        })
        await app.destroy()
      }
    })

    it("a transform of the handler's own 404 keeps its policy", async () => {
      const handler = (ctx: RequestContext) => {
        ctx.res.status(404).header('Cache-Control', 'public, max-age=60').json({ missing: true })
      }
      const envelope: Middleware = async (ctx, next) => {
        await next()
        const data = await ctx.res.build().json()
        ctx.res.json({ data })
      }
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [envelope])
        const res = await get(app, '/f')
        expect(res.status).toBe(404)
        expect(res.headers.get('cache-control')).toBe('public, max-age=60')
        expect(await res.json()).toEqual({ data: { missing: true } })
        await app.destroy()
      }
    })

    it("a status of its own without a body leaves the handler's answer but not its policy", async () => {
      const app = await mount('global', writes(FILE_POLICY), [lateAnswer((ctx) => ctx.res.status(410))])
      const res = await get(app, '/f')
      expect(res.status).toBe(410)
      expect(res.headers.get('cache-control')).toBeNull()
      expect(await res.text()).toBe('file')
      await app.destroy()
    })
  })

  it('D: after a 304, json(x).status(503) puts the policy back, the validators stay', async () => {
    const notModified = (ctx: RequestContext) => {
      ctx.res
        .status(304)
        .header('ETag', '"f"')
        .header('Last-Modified', 'Wed, 01 Jan 2020 00:00:00 GMT')
        .header('Cache-Control', 'public, max-age=31536000, immutable')
    }
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res.json({ down: true }).status(503)
    }
    for (const before of [[], [NO_STORE]]) {
      const app = await mount('global', notModified, [late], before)
      const res = await get(app, '/f')
      expect(res.status).toBe(503)
      expect(res.headers.get('cache-control')).toBe(before.length === 0 ? null : 'no-store')
      // json() ran under the 304, which keeps validators: the order the docs name
      expect(pick(res, ['etag', 'last-modified'])).toEqual({
        etag: '"f"',
        'last-modified': 'Wed, 01 Jan 2020 00:00:00 GMT',
      })
      expect(await res.json()).toEqual({ down: true })
      await app.destroy()
    }
  })

  it('G: a route middleware that answered without next() with a permissive policy, an error outside', async () => {
    const cached: Middleware = (ctx) => {
      ctx.res.header('Cache-Control', 'public, max-age=600').text('cached')
    }
    for (const before of [[], [NO_STORE]]) {
      const app = new Miia({ logger: false }).use(
        ...before,
        throwsAfterNext(() => new Error('boom')),
      )
      app.addRoute('GET', '/f', () => {}, { middlewares: [cached] })
      await app.init()
      const res = await get(app, '/f')
      expect(res.status).toBe(500)
      expect(res.headers.get('cache-control')).toBe(before.length === 0 ? null : 'no-store')
      await app.destroy()
    }
  })

  it('T: CDN-Cache-Control, Cloudflare-CDN-Cache-Control and Surrogate-Control go back like Cache-Control', async () => {
    const CDN = ['CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control', 'Surrogate-Control']
    for (const name of CDN) {
      for (const where of ['global', 'route'] as const) {
        const permissive = await mount(where, writes({ [name]: 'max-age=86400' }), [
          throwsAfterNext(() => new Error('boom')),
        ])
        expect((await get(permissive, '/f')).headers.get(name)).toBeNull()
        await permissive.destroy()

        const restored = await mount(
          where,
          writes({ [name]: 'public, max-age=86400' }),
          [throwsAfterNext(() => new Error('boom'))],
          [sets({ [name]: 'no-store' })],
        )
        expect((await get(restored, '/f')).headers.get(name)).toBe('no-store')
        await restored.destroy()

        const restrictive = await mount(where, writes({ [name]: 'private, no-store' }), [
          throwsAfterNext(() => new Error('boom')),
        ])
        expect((await get(restrictive, '/f')).headers.get(name)).toBe('private, no-store')
        await restrictive.destroy()

        const late = await mount(where, writes({ [name]: 'max-age=86400' }), [
          async (ctx, next) => {
            await next()
            ctx.res.status(503).json({ down: true })
          },
        ])
        expect((await get(late, '/f')).headers.get(name)).toBeNull()
        await late.destroy()
      }
    }
  })

  it('L: a middleware that does not await next() writes for the route while an async handler runs', async () => {
    const asyncHandler =
      (headers: Record<string, string>) =>
      async (ctx: RequestContext): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
        ctx.res.body(new TextEncoder().encode('file'))
      }
    const unawaited =
      (value: string): Middleware =>
      (ctx, next) => {
        const done = next()
        ctx.res.header('Cache-Control', value)
        return done
      }
    const cases: [label: string, written: string, handler: Record<string, string>, expected: string | null][] = [
      ['a no-store, a handler that writes none', 'no-store', {}, 'no-store'],
      ['a no-store, then the handler a permissive one', 'no-store', { 'Cache-Control': 'public, max-age=600' }, null],
      ['a permissive one, a handler that writes none', 'public, max-age=600', {}, null],
    ]
    for (const [label, written, handler, expected] of cases) {
      const app = await mount('global', asyncHandler(handler), [
        unawaited(written),
        throwsAfterNext(() => new Error('boom')),
      ])
      const res = await get(app, '/f')
      expect([label, res.status, res.headers.get('cache-control')]).toEqual([label, 500, expected])
      await app.destroy()
    }
  })

  it('a 404 no route matched carries what global middleware set, nothing is put back', async () => {
    const app = await mount('global', writes({}), [sets({ 'Cache-Control': 'public, max-age=60' })])
    const res = await get(app, '/missing')
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    await app.destroy()
  })
})

describe('the route is one unit', () => {
  const IMMUTABLE = 'public, max-age=31536000, immutable'
  const onFile = (ctx: RequestContext) => {
    ctx.res.header('ETag', '"f"').body(new TextEncoder().encode('file'))
  }

  it("a route middleware's policy written after next() goes back on an outer error or an outer 503", async () => {
    const lateRoute: Middleware = async (ctx, next) => {
      await next()
      ctx.res.header('Cache-Control', IMMUTABLE)
    }
    const outers: [label: string, outer: Middleware, status: number][] = [
      ['an outer throw', throwsAfterNext(() => new Error('boom')), 500],
      [
        'an outer status(503).json()',
        async (ctx, next) => {
          await next()
          ctx.res.status(503).json({ down: true })
        },
        503,
      ],
    ]
    const handlers: [label: string, handler: (ctx: RequestContext) => void][] = [
      ['a handler that wrote none', onFile],
      [
        'a handler that wrote max-age=60 first',
        (ctx) => {
          ctx.res.header('Cache-Control', 'max-age=60')
          onFile(ctx)
        },
      ],
    ]
    for (const [, outer, status] of outers) {
      for (const [, handler] of handlers) {
        for (const before of [[], [sets({ 'Cache-Control': 'no-store' })]]) {
          const app = new Miia({ logger: false }).use(...before, outer)
          app.addRoute('GET', '/f', handler, { middlewares: [lateRoute] })
          await app.init()
          const res = await get(app, '/f')
          expect(res.status).toBe(status)
          expect(res.headers.get('cache-control')).toBe(before.length === 0 ? null : 'no-store')
          await app.destroy()
        }
      }
    }
  })

  it("a global middleware's policy written after the route settled is its own and stays", async () => {
    const own: Middleware = async (ctx, next) => {
      await next()
      ctx.res.header('Cache-Control', 'public, max-age=5')
      throw new Error('boom')
    }
    const app = await mount('global', writes({ 'Cache-Control': IMMUTABLE }), [own])
    const res = await get(app, '/f')
    expect(res.status).toBe(500)
    expect(res.headers.get('cache-control')).toBe('public, max-age=5')
    await app.destroy()
  })

  describe('which values are restrictive', () => {
    const RESTORED = [
      'public, max-age=31536000, no-cache="set-cookie"',
      'public, s-maxage=1, private="x-a"',
      'no-store=1, max-age=9',
      'max-age=99, ext="a, no-store, b"',
      'max-age=99, ext="a \\" no-store, b"',
    ]
    const KEPT = [
      'no-store',
      'NO-STORE',
      'No-Cache',
      'private',
      'max-age=0 ,  private',
      'public,no-cache',
      'private , max-age=60',
    ]
    for (const value of RESTORED) {
      it(`${value}: restored`, async () => {
        const app = await mount(
          'global',
          writes({ 'Cache-Control': value }),
          [throwsAfterNext(() => new Error('boom'))],
          [sets({ 'Cache-Control': 'no-store' })],
        )
        expect((await get(app, '/f')).headers.get('cache-control')).toBe('no-store')
        await app.destroy()
      })
    }
    for (const value of KEPT) {
      it(`${value}: kept`, async () => {
        const app = await mount('global', writes({ 'Cache-Control': value }), [
          throwsAfterNext(() => new Error('boom')),
        ])
        expect((await get(app, '/f')).headers.get('cache-control')).toBe(value.trim())
        await app.destroy()
      })
    }

    // Any form Date.parse reads as a future date: a cache that reads it so would keep the error
    const EXPIRES_RESTORED = [
      'Fri, 01 Jan 2100 00:00:00 GMT',
      'Friday, 01-Jan-2100 00:00:00 GMT',
      'Fri Jan  1 00:00:00 2100',
      'fri, 01 jan 2100 00:00:00 gmt',
      'Fri, 01 Jan 2100 00:00:00 UTC',
      'Fri, 01 Jan 2100 00:00:00 +0000',
      '2100-01-01T00:00:00Z',
      '2099',
    ]
    const EXPIRES_KEPT = ['0', '-1', 'Thu, 01 Jan 1970 00:00:00 GMT', 'never', '']
    for (const value of EXPIRES_RESTORED) {
      it(`Expires: ${value}: restored`, async () => {
        const app = await mount(
          'global',
          writes({ Expires: value }),
          [throwsAfterNext(() => new Error('boom'))],
          [sets({ Expires: '0' })],
        )
        expect((await get(app, '/f')).headers.get('expires')).toBe('0')
        await app.destroy()
      })
    }
    for (const value of EXPIRES_KEPT) {
      it(`Expires: ${JSON.stringify(value)}: kept`, async () => {
        const app = await mount('global', writes({ Expires: value }), [throwsAfterNext(() => new Error('boom'))])
        expect((await get(app, '/f')).headers.get('expires')).toBe(value)
        await app.destroy()
      })
    }
  })

  it('a late redirect() carries none of the headers of a body', async () => {
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res.redirect('/elsewhere')
    }
    const byHand = (ctx: RequestContext) => {
      ctx.res.header('Content-Length', '7').header('Content-Encoding', 'gzip')
      return { a: 1 }
    }
    for (const handler of [fileRoute().handler, byHand]) {
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [late])
        const res = await get(app, '/f')
        expect(res.status).toBe(302)
        expectNoneOf(res, STALE)
        expect(await res.text()).toBe('')
        await app.destroy()
      }
    }
  })

  it('a status alone after the handler: from 300 on but 304 the route policy goes back, below it stays', async () => {
    const cases: [code: number, kept: boolean][] = [
      [503, false],
      [404, false],
      [201, true],
      [304, true],
    ]
    for (const [code, kept] of cases) {
      for (const where of ['global', 'route'] as const) {
        const late: Middleware = async (ctx, next) => {
          await next()
          ctx.res.status(code)
        }
        const app = await mount(where, writes({ 'Cache-Control': IMMUTABLE }), [late])
        const res = await get(app, '/f')
        expect([code, where, res.status, res.headers.get('cache-control')]).toEqual([
          code,
          where,
          code,
          kept ? IMMUTABLE : null,
        ])
        await app.destroy()
      }
    }
  })
})

describe('an error the route throws itself', () => {
  const POLICY = {
    'Cache-Control': 'public, max-age=600',
    'CDN-Cache-Control': 'max-age=600',
    'Cloudflare-CDN-Cache-Control': 'max-age=600',
    'Surrogate-Control': 'max-age=600',
    Expires: 'Fri, 01 Jan 2100 00:00:00 GMT',
  }
  const POLICY_NAMES = Object.keys(POLICY).map((name) => name.toLowerCase())
  /** What a thrown error keeps: it is about the error or the resource, not a body. */
  const KEPT = {
    'WWW-Authenticate': 'Bearer error="invalid_token"',
    'Retry-After': '30',
    Allow: 'GET, HEAD',
    Location: '/items/1',
    'X-Custom': 'c',
    Vary: 'Accept',
    'Content-Range': 'bytes */10',
    'Content-Language': 'en',
  }
  /** Kept on a 412 only, which may carry the current validators. */
  const VALIDATORS = { ETag: '"current"', 'Last-Modified': 'Wed, 01 Jan 2020 00:00:00 GMT' }
  /** What can only describe a body that was never sent. */
  const GONE = {
    'Content-Length': '2',
    'Content-Encoding': 'br',
    'Content-Disposition': 'attachment; filename="a.bin"',
    'Content-MD5': 'abc=',
    'Content-Digest': 'sha-256=:abc=:',
    'Repr-Digest': 'sha-256=:abc=:',
    Digest: 'SHA-256=abc=',
  }
  const ALL = { ...POLICY, ...KEPT, ...VALIDATORS, ...GONE, 'Content-Type': 'application/octet-stream' }

  const THROWN: [label: string, error: () => unknown, status: number][] = [
    ['400', () => new BadRequestException(), 400],
    ['401', () => new UnauthorizedException(), 401],
    ['403', () => new ForbiddenException(), 403],
    ['404', () => new NotFoundException(), 404],
    ['405', () => new HttpException(405, 'Method Not Allowed'), 405],
    ['409', () => new ConflictException(), 409],
    ['412', () => new HttpException(412, 'Precondition Failed'), 412],
    ['416', () => new HttpException(416, 'Range Not Satisfiable'), 416],
    ['422', () => new UnprocessableException(), 422],
    ['429', () => new TooManyRequestsException(), 429],
    ['500', () => new HttpException(500, 'x'), 500],
    ['503', () => new HttpException(503, 'x'), 503],
    ['a plain Error', () => new Error('boom'), 500],
  ]

  function write(ctx: RequestContext, headers: Record<string, string>): void {
    for (const [name, value] of Object.entries(headers)) ctx.res.header(name, value)
    ctx.res.cookie('sid', 'a').cookie('theme', 'b').deleteCookie('old')
  }

  type Writer = 'handler' | 'route middleware' | 'guard'
  type Around = 'none' | 'route' | 'global'

  /** The route `/f` whose `writer` writes `headers` and whose handler then throws `error`. */
  async function throwing(
    writer: Writer,
    around: Around,
    async: boolean,
    headers: Record<string, string>,
    error: () => unknown,
  ): Promise<Miia> {
    const handler = async
      ? async (ctx: RequestContext) => {
          await Promise.resolve()
          if (writer === 'handler') write(ctx, headers)
          throw error()
        }
      : (ctx: RequestContext) => {
          if (writer === 'handler') write(ctx, headers)
          throw error()
        }
    const writesFirst: Middleware = async (ctx, next) => {
      write(ctx, headers)
      await next()
    }
    class WritingGuard implements CanActivate {
      canActivate(ctx: RequestContext) {
        write(ctx, headers)
        return true
      }
    }
    const app = new Miia({ logger: false })
    if (around === 'global') app.use(sets({ 'Cache-Control': 'no-store', 'X-Global': 'g' }))
    if (writer === 'guard') {
      @Controller('/')
      class Ctrl {
        @Get('/f')
        @UseGuard(WritingGuard)
        f(ctx: RequestContext) {
          return handler(ctx)
        }
      }
      @Module({ controllers: [Ctrl] })
      class M {}
      app.register(M)
    } else {
      const middlewares = writer === 'route middleware' ? [writesFirst] : around === 'none' ? [] : [sets({})]
      app.addRoute('GET', '/f', handler, middlewares.length > 0 ? { middlewares } : {})
    }
    await app.init()
    return app
  }

  const CONFIGS: [writer: Writer, around: Around][] = [
    ['handler', 'none'],
    ['handler', 'route'],
    ['handler', 'global'],
    ['route middleware', 'route'],
    ['route middleware', 'global'],
    ['guard', 'route'],
    ['guard', 'global'],
  ]

  for (const [writer, around] of CONFIGS) {
    for (const async of [false, true]) {
      it(`${writer} writes, ${around === 'none' ? 'no pipeline' : `${around} pipeline`}, ${async ? 'async' : 'sync'}: every error`, async () => {
        for (const [label, error, status] of THROWN) {
          const app = await throwing(writer, around, async, ALL, error)
          const res = await get(app, '/f')
          expect([label, res.status]).toEqual([label, status])
          expect(res.headers.get('content-type')).toBe('application/json')
          // Permissive: back to the value before the route
          expect([label, pick(res, POLICY_NAMES)]).toEqual([
            label,
            { ...nulls(POLICY_NAMES), ...(around === 'global' ? { 'cache-control': 'no-store' } : {}) },
          ])
          // About the error or the resource: each once
          const entries = [...res.headers]
          for (const [name, value] of Object.entries(KEPT)) {
            expect([label, name, entries.filter(([n]) => n === name.toLowerCase())]).toEqual([
              label,
              name,
              [[name.toLowerCase(), value]],
            ])
          }
          expect([label, pick(res, ['etag', 'last-modified'])]).toEqual([
            label,
            status === 412
              ? { etag: VALIDATORS.ETag, 'last-modified': VALIDATORS['Last-Modified'] }
              : nulls(['etag', 'last-modified']),
          ])
          expect(res.headers.getSetCookie().length).toBe(3)
          expectNoneOf(res, [...Object.keys(GONE).map((name) => name.toLowerCase()), 'transfer-encoding'])
          if (around === 'global') expect(res.headers.get('x-global')).toBe('g')
          await app.destroy()
        }
      })
    }
  }

  it('a restrictive policy the route wrote stays on its error', async () => {
    const restrictive = {
      'Cache-Control': 'private, no-store',
      'CDN-Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-cache',
      'Surrogate-Control': 'no-store',
      Expires: '0',
    }
    for (const [writer, around] of CONFIGS) {
      const app = await throwing(writer, around, false, restrictive, () => new NotFoundException())
      const res = await get(app, '/f')
      expect(pick(res, POLICY_NAMES)).toEqual({
        'cache-control': 'private, no-store',
        'cdn-cache-control': 'no-store',
        'cloudflare-cdn-cache-control': 'no-cache',
        'surrogate-control': 'no-store',
        expires: '0',
      })
      await app.destroy()
    }
  })

  describe('an error before the route is as it was', () => {
    const BEFORE = {
      'Cache-Control': 'public, max-age=60',
      'Content-Disposition': 'attachment',
      ETag: '"g"',
      'Content-Encoding': 'br',
      'X-Id': '1',
    }
    const EXPECTED: [string, string][] = [
      ['cache-control', 'public, max-age=60'],
      ['content-disposition', 'attachment'],
      ['content-type', 'application/json'],
      ['etag', '"g"'],
      ['x-id', '1'],
      ['set-cookie', 'sid=a; Path=/'],
    ]
    const setsAll: Middleware = async (ctx, next) => {
      for (const [name, value] of Object.entries(BEFORE)) ctx.res.header(name, value)
      ctx.res.cookie('sid', 'a')
      await next()
    }

    it('a global middleware that throws before next()', async () => {
      const app = await mount('global', writes({ ETag: '"r"' }), [
        async (ctx) => {
          for (const [name, value] of Object.entries(BEFORE)) ctx.res.header(name, value)
          ctx.res.cookie('sid', 'a')
          throw new HttpException(503, 'down')
        },
      ])
      const res = await get(app, '/f')
      expect(res.status).toBe(503)
      expect([...res.headers]).toEqual(EXPECTED)
      expect(await res.text()).toBe('{"statusCode":503,"error":"Service Unavailable","message":"down"}')
      await app.destroy()
    })

    it('an unmatched route under a global middleware', async () => {
      const app = await mount('global', writes({}), [setsAll])
      const res = await get(app, '/missing')
      expect(res.status).toBe(404)
      expect([...res.headers]).toEqual(EXPECTED)
      expect(await res.text()).toBe('{"statusCode":404,"error":"Not Found","message":"Cannot GET /missing"}')
      await app.destroy()
    })

    it('a 413 by declared length', async () => {
      const app = new Miia({ logger: false, maxBodySize: 4 }).use(setsAll)
      app.addRoute('POST', '/f', () => ({ ok: true }))
      await app.init()
      const res = await app.fetch(
        new Request('http://localhost/f', { method: 'POST', body: 'too large', headers: { 'Content-Length': '9' } }),
      )
      expect(res.status).toBe(413)
      expect([...res.headers]).toEqual(EXPECTED)
      await app.destroy()
    })
  })

  describe('a middleware that answers the error the route threw', () => {
    const catching =
      (answer: (ctx: RequestContext, error: unknown) => void): Middleware =>
      async (ctx, next) => {
        try {
          await next()
        } catch (error) {
          answer(ctx, error)
        }
      }

    it('status(e.statusCode).json(): without the headers of a body or the route policy', async () => {
      const handler = (ctx: RequestContext) => {
        write(ctx, ALL)
        throw new NotFoundException()
      }
      const answer = catching((ctx, error) => {
        ctx.res.status((error as HttpException).statusCode).json({ caught: true })
      })
      for (const async of [false, true]) {
        const route = async
          ? async (ctx: RequestContext) => {
              await Promise.resolve()
              return handler(ctx)
            }
          : handler
        for (const before of [[], [sets({ 'Cache-Control': 'no-store' })]]) {
          const app = await mount('global', route, [answer], before)
          const res = await get(app, '/f')
          expect(res.status).toBe(404)
          expect(res.headers.get('content-type')).toBe('application/json')
          expectNoneOf(res, [...Object.keys(GONE).map((name) => name.toLowerCase()), 'transfer-encoding'])
          expect(pick(res, POLICY_NAMES)).toEqual({
            ...nulls(POLICY_NAMES),
            ...(before.length > 0 ? { 'cache-control': 'no-store' } : {}),
          })
          expect(pick(res, ['www-authenticate', 'retry-after', 'etag'])).toEqual({
            'www-authenticate': KEPT['WWW-Authenticate'],
            'retry-after': KEPT['Retry-After'],
            etag: null,
          })
          expect(await res.json()).toEqual({ caught: true })
          await app.destroy()
        }
      }
    })

    describe('mounted on the route (@Use), over an error of the handler', () => {
      /** What the handler sets before it fails: framing, a download name, a permissive policy, a challenge. */
      const SET = {
        'Content-Length': '2',
        'Content-Encoding': 'br',
        'Content-Disposition': 'attachment; filename="a.bin"',
        'Cache-Control': 'public, max-age=600',
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      }
      type Failure = 'sync' | 'async' | 'bigint'
      const FAILURES: Failure[] = ['sync', 'async', 'bigint']

      function failing(failure: Failure): (ctx: RequestContext) => unknown {
        const set = (ctx: RequestContext) => {
          for (const [name, value] of Object.entries(SET)) ctx.res.header(name, value)
        }
        if (failure === 'sync') {
          return (ctx) => {
            set(ctx)
            throw new UnauthorizedException()
          }
        }
        if (failure === 'async') {
          return async (ctx) => {
            await Promise.resolve()
            set(ctx)
            throw new UnauthorizedException()
          }
        }
        return (ctx) => {
          set(ctx)
          return { n: 1n }
        }
      }

      const answer401 = catching((ctx) => {
        ctx.res.status(401).json({ caught: true })
      })

      /** `/c/f` with `catcher` as class or method `@Use`, `globals` in front. */
      async function routeCatcher(
        level: 'class' | 'method',
        catcher: Middleware,
        handler: (ctx: RequestContext) => unknown,
        globals: Middleware[] = [],
      ): Promise<Miia> {
        const app = new Miia({ logger: false })
        if (globals.length > 0) app.use(...globals)
        if (level === 'class') {
          @Controller('/c')
          @Use(catcher)
          class Ctrl {
            @Get('/f')
            f(ctx: RequestContext) {
              return handler(ctx)
            }
          }
          @Module({ controllers: [Ctrl] })
          class M {}
          app.register(M)
        } else {
          @Controller('/c')
          class Ctrl {
            @Get('/f')
            @Use(catcher)
            f(ctx: RequestContext) {
              return handler(ctx)
            }
          }
          @Module({ controllers: [Ctrl] })
          class M {}
          app.register(M)
        }
        await app.init()
        return app
      }

      for (const level of ['class', 'method'] as const) {
        for (const failure of FAILURES) {
          it(`${level} @Use, ${failure}: the same drops and restore as a global catcher`, async () => {
            for (const globals of [[], [sets({ 'Cache-Control': 'no-store' })]]) {
              const app = await routeCatcher(level, answer401, failing(failure), globals)
              const res = await get(app, '/c/f')
              expect(res.status).toBe(401)
              expect(res.headers.get('content-type')).toBe('application/json')
              expectNoneOf(res, ['content-length', 'content-encoding', 'transfer-encoding', 'content-disposition'])
              expect(res.headers.get('cache-control')).toBe(globals.length === 0 ? null : 'no-store')
              expect(res.headers.get('www-authenticate')).toBe(SET['WWW-Authenticate'])
              expect(await res.json()).toEqual({ caught: true })
              await app.destroy()
            }
          })
        }
      }

      it("the catcher's own Cache-Control, before or after its json(), stays", async () => {
        const before = catching((ctx) => {
          ctx.res.header('Cache-Control', 'public, max-age=30').status(401).json({ caught: true })
        })
        const after = catching((ctx) => {
          ctx.res.status(401).json({ caught: true }).header('Cache-Control', 'public, max-age=30')
        })
        for (const level of ['class', 'method'] as const) {
          for (const catcher of [before, after]) {
            for (const failure of FAILURES) {
              const app = await routeCatcher(level, catcher, failing(failure))
              const res = await get(app, '/c/f')
              expect([level, failure, res.status, res.headers.get('cache-control')]).toEqual([
                level,
                failure,
                401,
                'public, max-age=30',
              ])
              expectNoneOf(res, ['content-length', 'content-encoding', 'content-disposition'])
              await app.destroy()
            }
          }
        }
      })

      it('a catcher that swallows the error with a 2xx does not keep the route policy either', async () => {
        const swallow = catching((ctx) => {
          ctx.res.status(200).json({ fallback: true })
        })
        for (const level of ['class', 'method'] as const) {
          for (const failure of FAILURES) {
            const app = await routeCatcher(level, swallow, failing(failure))
            const res = await get(app, '/c/f')
            expect([level, failure, res.status, res.headers.get('cache-control')]).toEqual([level, failure, 200, null])
            expectNoneOf(res, ['content-length', 'content-encoding', 'content-disposition'])
            await app.destroy()
          }
        }
      })

      it('a catcher that rethrows: the error is handled once, under the same rule', async () => {
        const rethrow: Middleware = async (ctx, next) => {
          try {
            await next()
          } catch {
            ctx.res.header('X-Caught', '1').header('Surrogate-Control', 'max-age=5')
            throw new HttpException(503, 'down')
          }
        }
        for (const level of ['class', 'method'] as const) {
          for (const failure of FAILURES) {
            for (const globals of [[], [sets({ 'Cache-Control': 'no-store' })]]) {
              const app = await routeCatcher(level, rethrow, failing(failure), globals)
              const res = await get(app, '/c/f')
              expect(res.status).toBe(503)
              const entries = [...res.headers]
              for (const name of ['x-caught', 'www-authenticate', 'surrogate-control']) {
                expect([name, entries.filter(([n]) => n === name).length]).toEqual([name, 1])
              }
              expect(res.headers.get('cache-control')).toBe(globals.length === 0 ? null : 'no-store')
              expectNoneOf(res, ['content-length', 'content-encoding', 'content-disposition'])
              expect(await res.json()).toEqual({ statusCode: 503, error: 'Service Unavailable', message: 'down' })
              await app.destroy()
            }
          }
        }
      })

      it('next to a global catcher: whichever answers, the same result', async () => {
        const globalAnswer = catching((ctx) => {
          ctx.res.status(503).json({ global: true })
        })
        const rethrow: Middleware = async (_ctx, next) => {
          try {
            await next()
          } catch (error) {
            throw error
          }
        }
        for (const level of ['class', 'method'] as const) {
          for (const failure of FAILURES) {
            // The route catcher answers, the global one has nothing to catch
            const routeAnswers = await routeCatcher(level, answer401, failing(failure), [globalAnswer])
            const first = await get(routeAnswers, '/c/f')
            expect([first.status, first.headers.get('cache-control')]).toEqual([401, null])
            expectNoneOf(first, ['content-length', 'content-encoding', 'content-disposition'])
            expect(await first.json()).toEqual({ caught: true })
            await routeAnswers.destroy()

            // The route catcher rethrows, the global one answers
            const globalAnswers = await routeCatcher(level, rethrow, failing(failure), [globalAnswer])
            const second = await get(globalAnswers, '/c/f')
            expect([second.status, second.headers.get('cache-control')]).toEqual([503, null])
            expectNoneOf(second, ['content-length', 'content-encoding', 'content-disposition'])
            expect(second.headers.get('www-authenticate')).toBe(SET['WWW-Authenticate'])
            expect(await second.json()).toEqual({ global: true })
            await globalAnswers.destroy()
          }
        }
      })
    })

    it('its own Cache-Control and Content-Disposition written after the call stay', async () => {
      const handler = (ctx: RequestContext) => {
        write(ctx, ALL)
        throw new NotFoundException()
      }
      const answer = catching((ctx) => {
        ctx.res
          .status(404)
          .json({ caught: true })
          .header('Cache-Control', 'public, max-age=30')
          .header('Content-Disposition', 'inline')
      })
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [answer])
        const res = await get(app, '/f')
        expect(res.status).toBe(404)
        expect(pick(res, ['cache-control', 'content-disposition'])).toEqual({
          'cache-control': 'public, max-age=30',
          'content-disposition': 'inline',
        })
        await app.destroy()
      }
    })

    it('one that swallows the error with a 200 does not keep the route policy either', async () => {
      const handler = (ctx: RequestContext) => {
        ctx.res.header('Cache-Control', 'public, max-age=600')
        throw new NotFoundException()
      }
      const swallow = catching((ctx) => {
        ctx.res.status(200).json({ fallback: true })
      })
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [swallow])
        const res = await get(app, '/f')
        expect(res.status).toBe(200)
        expect(res.headers.get('cache-control')).toBeNull()
        await app.destroy()
      }
    })

    // The Content-Type the answer goes out under; undefined: not checked (no body of its own)
    for (const [name, answer, type] of [
      ['text()', (ctx: RequestContext) => ctx.res.status(500).text('x'), 'text/plain; charset=utf-8'],
      ['html()', (ctx: RequestContext) => ctx.res.status(500).html('x'), 'text/html; charset=utf-8'],
      ['body()', (ctx: RequestContext) => ctx.res.status(500).body(new TextEncoder().encode('x')), null],
      ['stream()', (ctx: RequestContext) => ctx.res.status(500).stream(trackedBody('x').stream), null],
      ['redirect()', (ctx: RequestContext) => ctx.res.redirect('/oops', 303), undefined],
      ['a bare status()', (ctx: RequestContext) => ctx.res.status(500), undefined],
    ] as const) {
      it(`${name}: the same drops`, async () => {
        const handler = (ctx: RequestContext) => {
          write(ctx, ALL)
          throw new Error('boom')
        }
        const app = await mount('global', handler, [catching(answer)])
        const res = await get(app, '/f')
        expect(res.status).toBeGreaterThanOrEqual(300)
        expectNoneOf(res, POLICY_NAMES)
        if (name !== 'a bare status()') {
          expectNoneOf(res, ['content-disposition', 'content-md5', 'content-digest', 'repr-digest', 'digest'])
        }
        if (type !== undefined) expect(res.headers.get('content-type')).toBe(type)
        await app.destroy()
      })
    }
  })

  it('the documented way to cache an error: answer it through ctx.res', async () => {
    const handler = (ctx: RequestContext) => {
      return ctx.res.status(404).header('Cache-Control', 'public, max-age=60').json({ missing: true })
    }
    for (const around of ['none', 'route', 'global'] as const) {
      const app =
        around === 'none' ? await mount('global', handler, []) : await mount(around, handler, [sets({ 'X-Id': '1' })])
      const res = await get(app, '/f')
      expect(res.status).toBe(404)
      expect(res.headers.get('cache-control')).toBe('public, max-age=60')
      expect(await res.json()).toEqual({ missing: true })
      await app.destroy()
    }
  })

  it('a value that does not serialize fails as a throw would: its ETag and permissive policy go', async () => {
    const handler = (ctx: RequestContext) => {
      ctx.res.header('ETag', '"x"').header('Cache-Control', 'public, max-age=60')
      return { n: 1n }
    }
    const caught: Middleware = async (ctx, next) => {
      try {
        await next()
      } catch {
        ctx.res.status(500).json({ caught: true })
      }
    }
    for (const where of ['global', 'route'] as const) {
      const uncaught = await mount(where, handler, [sets({ 'X-Id': '1' })])
      const res = await get(uncaught, '/f')
      expect(res.status).toBe(500)
      expect(pick(res, ['etag', 'cache-control', 'x-id'])).toEqual({
        etag: null,
        'cache-control': null,
        'x-id': '1',
      })
      expect(await res.json()).toEqual(INTERNAL)
      await uncaught.destroy()

      const answered = await mount(where, handler, [caught])
      const caughtRes = await get(answered, '/f')
      expect(caughtRes.status).toBe(500)
      expect(pick(caughtRes, ['etag', 'cache-control'])).toEqual({ etag: null, 'cache-control': null })
      expect(await caughtRes.json()).toEqual({ caught: true })
      await answered.destroy()
    }
  })

  it('a route without any pipeline: its answer as before, its throw under the same rule', async () => {
    const app = new Miia({ logger: false })
    app.addRoute('GET', '/ok', (ctx) => {
      ctx.res.header('ETag', '"x"').header('Cache-Control', 'public, max-age=60').text('ok')
    })
    app.addRoute('GET', '/fail', (ctx) => {
      ctx.res.header('ETag', '"x"').header('Cache-Control', 'public, max-age=60').header('Content-Length', '2')
      throw new NotFoundException()
    })
    await app.init()
    const ok = await get(app, '/ok')
    expect(pick(ok, ['etag', 'cache-control'])).toEqual({ etag: '"x"', 'cache-control': 'public, max-age=60' })
    expect(await ok.text()).toBe('ok')
    const fail = await get(app, '/fail')
    expect(fail.status).toBe(404)
    expect(pick(fail, ['etag', 'cache-control', 'content-length'])).toEqual({
      etag: null,
      'cache-control': null,
      'content-length': null,
    })
    await app.destroy()
  })

  it("a middleware that catches an error the handler threw keeps the handler's restrictive policy, not its ETag", async () => {
    const caught: Middleware = async (ctx, next) => {
      try {
        await next()
      } catch {
        ctx.res.status(500).json({ caught: true })
      }
    }
    const handler = (ctx: RequestContext) => {
      ctx.res.header('ETag', '"x"').header('Cache-Control', 'private, max-age=60').header('Content-Language', 'en')
      throw new Error('boom')
    }
    for (const where of ['global', 'route'] as const) {
      const app = await mount(where, handler, [caught])
      const res = await get(app, '/f')
      expect(res.status).toBe(500)
      expect(pick(res, ['etag', 'cache-control', 'content-language'])).toEqual({
        etag: null,
        'cache-control': 'private, max-age=60',
        'content-language': 'en',
      })
      expect(await res.json()).toEqual({ caught: true })
      await app.destroy()
    }
  })
})

describe('the Content-Type of a body() or stream() answer to a route that threw', () => {
  const BYTES = new TextEncoder().encode('oops')

  const catching =
    (answer: (ctx: RequestContext) => void): Middleware =>
    async (ctx, next) => {
      try {
        await next()
      } catch {
        answer(ctx)
      }
    }

  const ANSWERS: [label: string, answer: (ctx: RequestContext) => void][] = [
    ['body()', (ctx) => ctx.res.status(500).body(BYTES)],
    ['stream()', (ctx) => ctx.res.status(500).stream(trackedBody('oops').stream)],
  ]

  const ROUTE_TYPES: [label: string, handler: (ctx: RequestContext) => void][] = [
    [
      'header()',
      (ctx) => {
        ctx.res.header('Content-Type', 'text/html; charset=utf-8')
        throw new Error('boom')
      },
    ],
    [
      'html()',
      (ctx) => {
        ctx.res.html('<p>page</p>')
        throw new Error('boom')
      },
    ],
  ]

  for (const [answered, answer] of ANSWERS) {
    for (const [written, handler] of ROUTE_TYPES) {
      it(`${answered} after a type the handler wrote with ${written}: none, or the one from before the route`, async () => {
        for (const where of ['global', 'route'] as const) {
          const bare = await mount(where, handler, [catching(answer)])
          const res = await get(bare, '/f')
          expect([where, res.status, res.headers.get('content-type')]).toEqual([where, 500, null])
          await bare.destroy()

          const before = await mount(where, handler, [catching(answer)], [sets({ 'Content-Type': 'text/plain' })])
          const restored = await get(before, '/f')
          expect([where, restored.headers.get('content-type')]).toEqual([where, 'text/plain'])
          await before.destroy()
        }
      })
    }
  }

  it("the catching middleware's own Content-Type stays, set before body() or after it", async () => {
    const answers: Middleware[] = [
      catching((ctx) => ctx.res.status(500).header('Content-Type', 'text/plain').body(BYTES)),
      catching((ctx) => ctx.res.status(500).body(BYTES).header('Content-Type', 'text/plain')),
      catching((ctx) => ctx.res.status(500).header('Content-Type', 'text/plain').stream(trackedBody('x').stream)),
    ]
    for (const answer of answers) {
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, ROUTE_TYPES[0]![1], [answer])
        const res = await get(app, '/f')
        expect([where, res.headers.get('content-type')]).toEqual([where, 'text/plain'])
        await app.destroy()
      }
    }
  })

  it("a Blob's type is the type of the answer when no other is left", async () => {
    // Bun gives a Blob of a string a charset of its own
    const blobType = new Blob(['oops'], { type: 'text/plain' }).type
    const blob = catching((ctx) => ctx.res.status(500).body(new Blob(['oops'], { type: 'text/plain' })))
    const plain = (ctx: RequestContext) => {
      throw new Error('boom')
    }
    for (const handler of [plain, ROUTE_TYPES[0]![1], ROUTE_TYPES[1]![1]]) {
      const app = await mount('global', handler, [blob])
      const res = await get(app, '/f')
      expect(res.headers.get('content-type')).toBe(blobType)
      expect(await res.text()).toBe('oops')
      await app.destroy()
    }
    // A type from before the route is set, as for any body(): the Blob's does not replace it
    const before = await mount('global', ROUTE_TYPES[0]![1], [blob], [sets({ 'Content-Type': 'application/xml' })])
    const res = await get(before, '/f')
    expect(res.headers.get('content-type')).toBe('application/xml')
    await before.destroy()
  })

  it('json(), text() and html() after the throw set their own type, and a later body() keeps it', async () => {
    const answer = catching((ctx) => {
      ctx.res.status(500).json({ caught: true })
      ctx.res.body(BYTES)
    })
    const app = await mount('global', ROUTE_TYPES[1]![1], [answer], [sets({ 'Content-Type': 'text/plain' })])
    const res = await get(app, '/f')
    expect(res.headers.get('content-type')).toBe('application/json')
    await app.destroy()
  })

  it('a route middleware that answers its own error: the type it set before next() goes, set it again after', async () => {
    const own =
      (again: boolean): Middleware =>
      async (ctx, next) => {
        ctx.res.header('Content-Type', 'application/problem+json')
        try {
          await next()
        } catch {
          if (again) ctx.res.header('Content-Type', 'application/problem+json')
          ctx.res.status(500).body(BYTES)
        }
      }
    const handler = () => {
      throw new Error('boom')
    }
    const gone = await mount('route', handler, [own(false)])
    expect((await get(gone, '/f')).headers.get('content-type')).toBeNull()
    await gone.destroy()
    const again = await mount('route', handler, [own(true)])
    expect((await get(again, '/f')).headers.get('content-type')).toBe('application/problem+json')
    await again.destroy()
  })

  it('a guard that throws after a route middleware set the type: the answer does not carry it', async () => {
    class Refuse implements CanActivate {
      canActivate(): boolean {
        throw new ForbiddenException()
      }
    }
    @Controller('/g')
    @Use(sets({ 'Content-Type': 'text/html; charset=utf-8' }))
    class Guarded {
      @Get()
      @UseGuard(Refuse)
      get() {
        return { reached: true }
      }
    }
    @Module({ controllers: [Guarded] })
    class GuardedModule {}
    const app = new Miia({ logger: false })
      .register(GuardedModule)
      .use(catching((ctx) => ctx.res.status(403).body(BYTES)))
    await app.init()
    const res = await get(app, '/g')
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toBeNull()
    await app.destroy()
  })

  it('a route middleware that swallows the error answers for the route: a later transform keeps its type', async () => {
    const handler = (ctx: RequestContext) => {
      ctx.res.html('<p>page</p>')
      throw new Error('boom')
    }
    const swallow: Middleware = async (_ctx, next) => {
      try {
        await next()
      } catch {}
    }
    const transform: Middleware = async (ctx, next) => {
      await next()
      ctx.res.body(new TextEncoder().encode('gz'))
    }
    const app = await mount('route', handler, [swallow], [transform])
    const res = await get(app, '/f')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('gz')
    await app.destroy()
  })
})

describe('a guard or a schema of the route that fails', () => {
  /** What a class middleware of a download controller sets before the method guards and the schemas run. */
  const CLASS_SETS = {
    'Cache-Control': 'public, max-age=600',
    'Content-Disposition': 'attachment; filename="r.csv"',
    'Content-Length': '7',
  }
  const classPolicy: Middleware = async (ctx, next) => {
    for (const [name, value] of Object.entries(CLASS_SETS)) ctx.res.header(name, value)
    await next()
  }
  const catcher: Middleware = async (ctx, next) => {
    try {
      await next()
    } catch (error) {
      const status = error instanceof HttpException ? error.statusCode : 500
      ctx.res.status(status).json({ caught: status })
    }
  }

  function check<T>(parse: (data: any) => T | undefined): ZodLike<T> {
    return {
      safeParse(data) {
        const value = parse(data)
        return value === undefined
          ? { success: false, error: { issues: [{ path: [], message: 'invalid' }] } }
          : { success: true, data: value }
      },
    }
  }
  const idParams = check((p) => (/^\d+$/.test(p.id) ? { id: Number(p.id) } : undefined))
  const pageQuery = check((q) => (/^\d+$/.test(q.page) ? { page: Number(q.page) } : undefined))
  const nameBody = check((b) => (typeof b?.name === 'string' ? b : undefined))

  class FalseGuard implements CanActivate {
    canActivate() {
      return false
    }
  }
  class UnauthGuard implements CanActivate {
    canActivate(ctx: RequestContext): boolean {
      ctx.res.header('WWW-Authenticate', 'Bearer error="expired"')
      throw new UnauthorizedException()
    }
  }
  class AsyncRejectGuard implements CanActivate {
    async canActivate(): Promise<boolean> {
      await Promise.resolve()
      throw new UnauthorizedException()
    }
  }
  class PassGuard implements CanActivate {
    canActivate() {
      return true
    }
  }
  class AsyncPassGuard implements CanActivate {
    async canActivate() {
      await Promise.resolve()
      return true
    }
  }

  /** The routes, under the class middleware `classMws`. */
  function controller(classMws: Middleware[]) {
    @Controller('/g')
    @Use(...classMws)
    class Ctrl {
      @Get('/false')
      @UseGuard(FalseGuard)
      notAllowed() {
        return { ok: true }
      }

      @Get('/unauth')
      @UseGuard(UnauthGuard)
      unauth() {
        return { ok: true }
      }

      @Get('/async')
      @UseGuard(AsyncRejectGuard)
      asyncReject() {
        return { ok: true }
      }

      @Post('/body', { body: nameBody })
      body() {
        return { ok: true }
      }

      @Get('/query', { query: pageQuery })
      query() {
        return { ok: true }
      }

      @Get('/p/:id', { params: idParams })
      params() {
        return { ok: true }
      }
    }
    return Ctrl
  }

  const FAILURES: [label: string, request: () => Request, status: number][] = [
    ['a method guard returning false', () => new Request('http://localhost/g/false'), 403],
    ['a method guard throwing UnauthorizedException', () => new Request('http://localhost/g/unauth'), 401],
    ['an async method guard rejecting', () => new Request('http://localhost/g/async'), 401],
    [
      'a body schema failing',
      () =>
        new Request('http://localhost/g/body', {
          method: 'POST',
          body: '{}',
          headers: { 'Content-Type': 'application/json', 'Content-Length': '2' },
        }),
      422,
    ],
    [
      'malformed JSON',
      () =>
        new Request('http://localhost/g/body', {
          method: 'POST',
          body: '{',
          headers: { 'Content-Type': 'application/json', 'Content-Length': '1' },
        }),
      400,
    ],
    ['a query schema failing', () => new Request('http://localhost/g/query?page=x'), 422],
    ['a params schema failing', () => new Request('http://localhost/g/p/abc'), 422],
  ]

  async function app(classMws: Middleware[], globals: Middleware[] = []): Promise<Miia> {
    const Ctrl = controller(classMws)
    @Module({ controllers: [Ctrl] })
    class M {}
    const created = new Miia({ logger: false })
    if (globals.length > 0) created.use(...globals)
    created.register(M)
    await created.init()
    return created
  }

  for (const [label, request, status] of FAILURES) {
    it(`${label}, a class @Use catcher answers: the thrown-error drops and the restore`, async () => {
      for (const globals of [[], [sets({ 'Cache-Control': 'no-store' })]]) {
        const created = await app([classPolicy, catcher], globals)
        const res = await created.fetch(request())
        expect([label, res.status]).toEqual([label, status])
        expect(await res.json()).toEqual({ caught: status })
        expect(res.headers.get('cache-control')).toBe(globals.length === 0 ? null : 'no-store')
        expectNoneOf(res, ['content-disposition', 'content-length'])
        if (label.includes('UnauthorizedException')) {
          expect(res.headers.get('www-authenticate')).toBe('Bearer error="expired"')
        }
        await created.destroy()
      }
    })

    it(`${label}, no catcher: the same through the built-in handler`, async () => {
      const created = await app([classPolicy])
      const res = await created.fetch(request())
      expect(res.status).toBe(status)
      expect(res.headers.get('content-type')).toBe('application/json')
      expectNoneOf(res, ['cache-control', 'content-disposition', 'content-length'])
      await created.destroy()
    })
  }

  it('a global guard runs before the class middleware: its failure goes past a class catcher, under the same rule', async () => {
    class GlobalReject implements CanActivate {
      canActivate(ctx: RequestContext): Promise<boolean> {
        ctx.res.header('Cache-Control', 'public, max-age=600').header('Content-Disposition', 'attachment')
        return Promise.reject(new UnauthorizedException())
      }
    }
    const globalCatcher: Middleware = async (ctx, next) => {
      try {
        await next()
      } catch {
        ctx.res.status(401).json({ global: true })
      }
    }
    for (const globals of [[], [globalCatcher]]) {
      const Ctrl = controller([catcher])
      @Module({ controllers: [Ctrl] })
      class M {}
      const created = new Miia({ logger: false })
      if (globals.length > 0) created.use(...globals)
      created.register(M).useGuard(GlobalReject)
      await created.init()
      const res = await created.fetch(new Request('http://localhost/g/query?page=1'))
      expect(res.status).toBe(401)
      expectNoneOf(res, ['cache-control', 'content-disposition'])
      if (globals.length > 0) expect(await res.json()).toEqual({ global: true })
      await created.destroy()
    }
  })

  it('the limit: a route middleware that throws inside a class catcher leaves the answer the route own', async () => {
    const throwing: Middleware = async () => {
      throw new HttpException(503, 'down')
    }
    @Controller('/l')
    @Use(classPolicy, catcher)
    class Ctrl {
      @Get('/')
      @Use(throwing)
      f() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}
    const created = new Miia({ logger: false }).register(M)
    const res = await created.fetch(new Request('http://localhost/l/'))
    expect(res.status).toBe(503)
    // Not marked: throw from a guard, or let the error reach a global catching middleware
    expect(pick(res, ['cache-control', 'content-disposition'])).toEqual({
      'cache-control': CLASS_SETS['Cache-Control'],
      'content-disposition': CLASS_SETS['Content-Disposition'],
    })
    await created.destroy()

    // The same error past the class catcher, at a global one, is under the rule
    const globalCatcher: Middleware = async (ctx, next) => {
      try {
        await next()
      } catch {
        ctx.res.status(503).json({ global: true })
      }
    }
    @Controller('/l')
    @Use(classPolicy)
    class Bare {
      @Get('/')
      @Use(throwing)
      f() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Bare] })
    class B {}
    const global = new Miia({ logger: false }).use(globalCatcher).register(B)
    const globalRes = await global.fetch(new Request('http://localhost/l/'))
    expect(globalRes.status).toBe(503)
    expectNoneOf(globalRes, ['cache-control', 'content-disposition'])
    await global.destroy()
  })

  it('guards and schemas that pass leave the route as it was', async () => {
    const seen: [where: string, route: number][] = []
    const outer: Middleware = async (ctx, next) => {
      await next()
      seen.push(['after the route', ctx.res._route])
    }
    @Controller('/ok')
    @Use(classPolicy)
    @UseGuard(PassGuard)
    class Ctrl {
      @Post('/:id', { params: idParams, query: pageQuery, body: nameBody })
      @UseGuard(AsyncPassGuard)
      f(ctx: RequestContext) {
        seen.push(['in the handler', ctx.res._route])
        ctx.res.header('ETag', '"ok"')
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}
    const created = new Miia({ logger: false }).use(outer).register(M).useGuard(PassGuard)
    const res = await created.fetch(
      new Request('http://localhost/ok/1?page=2', {
        method: 'POST',
        body: '{"name":"a"}',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '12' },
      }),
    )
    expect(res.status).toBe(200)
    expect(seen).toEqual([
      ['in the handler', 1],
      ['after the route', 2],
    ])
    expect(pick(res, ['cache-control', 'etag'])).toEqual({ 'cache-control': CLASS_SETS['Cache-Control'], etag: '"ok"' })
    await created.destroy()
  })
})

describe('an answer in place of a route that threw', () => {
  const ROUTE_POLICY = {
    'Cache-Control': 'public, max-age=600',
    ETag: '"r"',
    'Last-Modified': 'Wed, 01 Jan 2020 00:00:00 GMT',
  }
  const routePolicy: Middleware = async (ctx, next) => {
    for (const [name, value] of Object.entries(ROUTE_POLICY)) ctx.res.header(name, value)
    await next()
  }
  class Reject implements CanActivate {
    canActivate(): boolean {
      throw new UnauthorizedException()
    }
  }
  const pageQuery: ZodLike<{ page: number }> = {
    safeParse: (q: any) =>
      /^\d+$/.test(q.page)
        ? { success: true, data: { page: Number(q.page) } }
        : { success: false, error: { issues: [{ path: [], message: 'page' }] } },
  }
  const catching =
    (answer: (ctx: RequestContext) => void): Middleware =>
    async (ctx, next) => {
      try {
        await next()
      } catch {
        answer(ctx)
      }
    }

  type Failure = 'a handler throw' | 'a guard rejection' | 'a schema failure'
  const FAILURES: Failure[] = ['a handler throw', 'a guard rejection', 'a schema failure']

  /** `/t/f` whose route writes ROUTE_POLICY and fails as `failure`, with `catcher` global or as a class @Use. */
  async function failing(failure: Failure, catcher: Middleware, where: 'global' | 'route'): Promise<Miia> {
    const globals = [sets({ 'Cache-Control': 'no-store' }), ...(where === 'global' ? [catcher] : [])]
    const classMws = where === 'route' ? [routePolicy, catcher] : [routePolicy]
    let Ctrl: new () => unknown
    if (failure === 'a handler throw') {
      @Controller('/t')
      @Use(...classMws)
      class C {
        @Get('/f')
        f() {
          throw new NotFoundException()
        }
      }
      Ctrl = C
    } else if (failure === 'a guard rejection') {
      @Controller('/t')
      @Use(...classMws)
      class C {
        @Get('/f')
        @UseGuard(Reject)
        f() {
          return { ok: true }
        }
      }
      Ctrl = C
    } else {
      @Controller('/t')
      @Use(...classMws)
      class C {
        @Get('/f', { query: pageQuery })
        f() {
          return { ok: true }
        }
      }
      Ctrl = C
    }
    @Module({ controllers: [Ctrl] })
    class M {}
    const app = new Miia({ logger: false }).use(...globals).register(M)
    await app.init()
    return app
  }

  for (const failure of FAILURES) {
    for (const where of ['global', 'route'] as const) {
      it(`${failure}, a ${where} catcher answers 200: the route's policy and validators do not stay`, async () => {
        const app = await failing(
          failure,
          catching((ctx) => ctx.res.status(200).json({ fallback: true })),
          where,
        )
        const res = await get(app, '/t/f')
        expect(res.status).toBe(200)
        expect(pick(res, ['cache-control', 'etag', 'last-modified'])).toEqual({
          'cache-control': 'no-store',
          etag: null,
          'last-modified': null,
        })
        expect(await res.json()).toEqual({ fallback: true })
        await app.destroy()
      })

      it(`${failure}, a ${where} catcher: its own policy, before or after its json(), stays`, async () => {
        for (const answer of [
          (ctx: RequestContext) =>
            ctx.res.header('Cache-Control', 'public, max-age=5').status(200).json({ fallback: true }),
          (ctx: RequestContext) =>
            ctx.res.status(200).json({ fallback: true }).header('Cache-Control', 'public, max-age=5'),
        ]) {
          const app = await failing(failure, catching(answer), where)
          expect((await get(app, '/t/f')).headers.get('cache-control')).toBe('public, max-age=5')
          await app.destroy()
        }
      })

      it(`${failure}, a ${where} catcher answers 304: the policy and validators stay`, async () => {
        const app = await failing(
          failure,
          catching((ctx) => ctx.res.status(304)),
          where,
        )
        const res = await get(app, '/t/f')
        expect(res.status).toBe(304)
        expect(pick(res, ['cache-control', 'etag', 'last-modified'])).toEqual({
          'cache-control': ROUTE_POLICY['Cache-Control'],
          etag: ROUTE_POLICY.ETag,
          'last-modified': ROUTE_POLICY['Last-Modified'],
        })
        await app.destroy()
      })
    }
  }

  it('validators: a thrown 404, 500, Error or 416 drops them, a 412 keeps them; a catcher by its status', async () => {
    const thrown: [error: () => unknown, status: number, kept: boolean][] = [
      [() => new NotFoundException(), 404, false],
      [() => new HttpException(500, 'x'), 500, false],
      [() => new Error('boom'), 500, false],
      [() => new HttpException(416, 'Range Not Satisfiable'), 416, false],
      [() => new HttpException(412, 'Precondition Failed'), 412, true],
    ]
    for (const [error, status, kept] of thrown) {
      const handler = (ctx: RequestContext) => {
        ctx.res.header('ETag', '"v"').header('Last-Modified', 'Wed, 01 Jan 2020 00:00:00 GMT')
        if (status === 416) ctx.res.header('Content-Range', 'bytes */10')
        throw error()
      }
      for (const where of ['none', 'global', 'route'] as const) {
        const app = where === 'none' ? await mount('global', handler, []) : await mount(where, handler, [sets({})])
        const res = await get(app, '/f')
        expect([
          status,
          where,
          res.status,
          res.headers.get('etag') !== null,
          res.headers.get('last-modified') !== null,
        ]).toEqual([status, where, status, kept, kept])
        if (status === 416) expect(res.headers.get('content-range')).toBe('bytes */10')
        await app.destroy()
      }
    }
    for (const [answer, status, kept] of [
      [(ctx: RequestContext) => ctx.res.status(404).json({ missing: true }), 404, false],
      [(ctx: RequestContext) => ctx.res.status(412).json({ stale: true }), 412, true],
      [(ctx: RequestContext) => ctx.res.status(304), 304, true],
    ] as const) {
      const handler = (ctx: RequestContext) => {
        ctx.res.header('ETag', '"v"').header('Last-Modified', 'Wed, 01 Jan 2020 00:00:00 GMT')
        throw new Error('boom')
      }
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [catching(answer)])
        const res = await get(app, '/f')
        expect([status, where, res.status, res.headers.get('etag') !== null]).toEqual([status, where, status, kept])
        await app.destroy()
      }
    }
  })
})

describe('the smaller rules', () => {
  it("a late status() marks only a change: the handler's own 404 set again keeps its policy, a 410 does not", async () => {
    const handler = (ctx: RequestContext) => {
      ctx.res.status(404).header('Cache-Control', 'public, max-age=60').json({ missing: true })
    }
    for (const [code, kept] of [
      [404, true],
      [410, false],
    ] as const) {
      for (const where of ['global', 'route'] as const) {
        const app = await mount(where, handler, [
          async (ctx, next) => {
            await next()
            ctx.res.status(code)
          },
        ])
        const res = await get(app, '/f')
        expect([code, where, res.status, res.headers.get('cache-control')]).toEqual([
          code,
          where,
          code,
          kept ? 'public, max-age=60' : null,
        ])
        await app.destroy()
      }
    }
  })

  it("a late redirect() under the handler's own 302 still restores", async () => {
    const handler = (ctx: RequestContext) => {
      ctx.res.header('Cache-Control', 'public, max-age=60').redirect('/a')
    }
    const app = await mount('global', handler, [
      async (ctx, next) => {
        await next()
        ctx.res.redirect('/b')
      },
    ])
    const res = await get(app, '/f')
    expect([res.status, res.headers.get('location'), res.headers.get('cache-control')]).toEqual([302, '/b', null])
    await app.destroy()
  })

  it('a late redirect() drops the Content-Type of an answer without a body: HEAD, a 416', async () => {
    const noBody = (ctx: RequestContext) => {
      ctx.res
        .header('Content-Type', 'text/javascript; charset=utf-8')
        .header('Content-Range', 'bytes */10')
        .header('ETag', '"f"')
        .status(416)
    }
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res.redirect('/elsewhere')
    }
    for (const where of ['global', 'route'] as const) {
      for (const [handler, method] of [
        [noBody, 'GET'],
        [fileRoute().handler, 'HEAD'],
      ] as const) {
        const app = await mount(where, handler, [late])
        const res = await get(app, '/f', undefined, method)
        expect([where, method, res.status]).toEqual([where, method, 302])
        expectNoneOf(res, ['content-type', 'content-range', 'etag', 'content-length'])
        await app.destroy()
      }
    }
  })

  it('Vercel-CDN-Cache-Control and Netlify-CDN-Cache-Control go back like CDN-Cache-Control, in any case', async () => {
    for (const name of [
      'Vercel-CDN-Cache-Control',
      'Netlify-CDN-Cache-Control',
      'VERCEL-CDN-CACHE-CONTROL',
      'netlify-cdn-cache-control',
    ]) {
      const permissive = await mount(
        'global',
        writes({ [name]: 'max-age=86400' }),
        [throwsAfterNext(() => new Error('boom'))],
        [sets({ [name.toLowerCase()]: 'no-store' })],
      )
      expect([name, (await get(permissive, '/f')).headers.get(name)]).toEqual([name, 'no-store'])
      await permissive.destroy()

      const removed = await mount('global', writes({ [name]: 'max-age=86400' }), [
        throwsAfterNext(() => new Error('boom')),
      ])
      expect([name, (await get(removed, '/f')).headers.get(name)]).toEqual([name, null])
      await removed.destroy()

      const restrictive = await mount('global', writes({ [name]: 'private, max-age=0' }), [
        throwsAfterNext(() => new Error('boom')),
      ])
      expect([name, (await get(restrictive, '/f')).headers.get(name)]).toEqual([name, 'private, max-age=0'])
      await restrictive.destroy()
    }
  })
})

describe('the value from before the route comes back only when it is restrictive', () => {
  // [label, before the route (null: none), what the route writes, what the replaced answer carries]
  const TABLE: [label: string, before: string | null, route: string, carried: string | null][] = [
    [
      'a zero max-age over a global permissive one',
      'public, max-age=3600',
      'max-age=0, must-revalidate',
      'max-age=0, must-revalidate',
    ],
    // A zero lifetime next to a positive one lets some cache keep the answer: not restrictive
    ['a zero s-maxage next to a positive max-age', 'public, max-age=3600', 'public, s-maxage=0, max-age=60', null],
    ['a permissive one over a global permissive one', 'public, max-age=3600', 'public, max-age=31536000', null],
    ['a permissive one over a global no-store', 'no-store', 'public, max-age=31536000', 'no-store'],
    ['a permissive one with none before', null, 'public, max-age=600', null],
    ['over max-age=0 next to a positive s-maxage', 'max-age=0, s-maxage=3600', 'public, max-age=60', null],
    ['over s-maxage=0 next to a positive max-age', 's-maxage=0, max-age=3600', 'max-age=60', null],
    ['a zero max-age next to a positive s-maxage', null, 'max-age=0, s-maxage=600', null],
    ['a zero max-age next to stale-while-revalidate', null, 'max-age=0, stale-while-revalidate=60', null],
    ['a zero max-age next to stale-if-error', null, 'max-age=0, stale-if-error=86400', null],
    ['over a bare max-age=0', 'max-age=0', 'public, max-age=31536000', 'max-age=0'],
    ['over both lifetimes 0', 'max-age=0, s-maxage=0', 'public, max-age=31536000', 'max-age=0, s-maxage=0'],
    [
      'over a bare no-store next to a positive s-maxage',
      'no-store, s-maxage=600',
      'public, max-age=31536000',
      'no-store, s-maxage=600',
    ],
  ]

  type Path =
    | 'thrown, no pipeline'
    | 'thrown, route pipeline'
    | 'thrown, global pipeline'
    | 'thrown, global and route pipeline'
    | 'an error after the handler'
    | "a catcher's 503 after a throw"
    | "a catcher's 200 after a throw"
    | 'a late status(503) after the handler'
    | 'a late status(503).json() after the handler'
  const PATHS: Path[] = [
    'thrown, no pipeline',
    'thrown, route pipeline',
    'thrown, global pipeline',
    'thrown, global and route pipeline',
    'an error after the handler',
    "a catcher's 503 after a throw",
    "a catcher's 200 after a throw",
    'a late status(503) after the handler',
    'a late status(503).json() after the handler',
  ]

  /** The route writes `name: value`, then the path replaces its answer; `before` is set by a global middleware. */
  async function replaced(
    path: Path,
    before: Record<string, string> | null,
    name: string,
    value: string,
  ): Promise<Response> {
    const throwing = path.startsWith('thrown') || path.includes('after a throw')
    const handler = (ctx: RequestContext) => {
      ctx.res.header(name, value)
      if (throwing) throw new NotFoundException()
      ctx.res.body(new TextEncoder().encode('ok'))
    }
    const catcher = (status: number): Middleware => {
      return async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.status(status).json({ caught: true })
        }
      }
    }
    const late: Record<string, Middleware> = {
      'an error after the handler': throwsAfterNext(() => new Error('boom')),
      "a catcher's 503 after a throw": catcher(503),
      "a catcher's 200 after a throw": catcher(200),
      'a late status(503) after the handler': async (ctx, next) => {
        await next()
        ctx.res.status(503)
      },
      'a late status(503).json() after the handler': async (ctx, next) => {
        await next()
        ctx.res.status(503).json({ down: true })
      },
    }
    const globals: Middleware[] = []
    if (before !== null) globals.push(sets(before))
    if (path === 'thrown, global pipeline' || path === 'thrown, global and route pipeline') globals.push(sets({}))
    if (late[path] !== undefined) globals.push(late[path]!)
    const app = new Miia({ logger: false })
    if (globals.length > 0) app.use(...globals)
    const routed = path === 'thrown, route pipeline' || path === 'thrown, global and route pipeline'
    app.addRoute('GET', '/f', handler, routed ? { middlewares: [sets({})] } : {})
    await app.init()
    const res = await get(app, '/f')
    await app.destroy()
    return res
  }

  for (const path of PATHS) {
    // No middleware before the route without a global pipeline
    const rows =
      path === 'thrown, no pipeline' || path === 'thrown, route pipeline' ? TABLE.filter(([, b]) => b === null) : TABLE
    it(`${path}: the table`, async () => {
      for (const [label, before, route, carried] of rows) {
        const res = await replaced(path, before === null ? null : { 'Cache-Control': before }, 'Cache-Control', route)
        expect([label, res.headers.get('cache-control')]).toEqual([label, carried])
      }
    })
  }

  it('a zero freshness lifetime is restrictive in any case and spacing; a fraction or a number is not', async () => {
    const restrictive = ['MAX-AGE = 0', 'max-age=00', 's-maxage=0', 'public, S-MAXAGE=0', 'max-age=0 , public']
    const permissive = [
      'max-age=0.5',
      'max-age=10',
      'max-age=01',
      'stale-while-revalidate=0, max-age=60',
      'x-max-age=0',
      'max-age=0, s-maxage=3600',
      'S-MAXAGE = 0, MAX-AGE = 3600',
      'max-age=0, stale-while-revalidate=60',
      'max-age=00, stale-if-error=86400',
    ]
    for (const value of restrictive) {
      const res = await replaced('thrown, global pipeline', null, 'Cache-Control', value)
      expect([value, res.headers.get('cache-control')]).toEqual([value, value])
      // As the value from before the route, it comes back
      const back = await replaced(
        'thrown, global pipeline',
        { 'Cache-Control': value },
        'Cache-Control',
        'public, max-age=60',
      )
      expect([value, back.headers.get('cache-control')]).toEqual([value, value])
    }
    for (const value of permissive) {
      const res = await replaced('thrown, global pipeline', null, 'Cache-Control', value)
      expect([value, res.headers.get('cache-control')]).toEqual([value, null])
      const back = await replaced(
        'thrown, global pipeline',
        { 'Cache-Control': value },
        'Cache-Control',
        'public, max-age=60',
      )
      expect([value, back.headers.get('cache-control')]).toEqual([value, null])
    }
  })

  it('Expires and the CDN headers: a future earlier value does not come back, a past one does', async () => {
    const cases: [name: string, future: string, past: string, route: string][] = [
      ['Expires', 'Fri, 01 Jan 2100 00:00:00 GMT', 'Thu, 01 Jan 1970 00:00:00 GMT', 'Wed, 01 Jan 2099 00:00:00 GMT'],
      ['CDN-Cache-Control', 'public, max-age=3600', 'no-store', 'max-age=86400'],
      // A zero lifetime next to a positive one is as permissive as the positive one
      ['CDN-Cache-Control', 'max-age=0, stale-if-error=86400', 'max-age=0', 'max-age=86400'],
      ['Vercel-CDN-Cache-Control', 's-maxage=0, max-age=3600', 'max-age=0, s-maxage=0', 'max-age=86400'],
      ['Cloudflare-CDN-Cache-Control', 'public, max-age=3600', 'max-age=0', 'max-age=86400'],
      ['Vercel-CDN-Cache-Control', 'public, max-age=3600', 'private', 'max-age=86400'],
      ['Netlify-CDN-Cache-Control', 'public, max-age=3600', 'no-cache', 'max-age=86400'],
      ['Surrogate-Control', 'max-age=3600', 'no-store', 'max-age=86400'],
    ]
    for (const path of [
      "a catcher's 503 after a throw",
      'thrown, global pipeline',
      'an error after the handler',
    ] as const) {
      for (const [name, future, past, route] of cases) {
        const permissiveBefore = await replaced(path, { [name]: future }, name, route)
        expect([path, name, permissiveBefore.headers.get(name)]).toEqual([path, name, null])
        const restrictiveBefore = await replaced(path, { [name]: past }, name, route)
        expect([path, name, restrictiveBefore.headers.get(name)]).toEqual([path, name, past])
      }
    }
  })
})

describe('limits', () => {
  it('a header of the list a late writer sets before json() goes with the old ones: it is set after', async () => {
    const late: Middleware = async (ctx, next) => {
      await next()
      ctx.res.header('ETag', '"late"').header('Cache-Control', 'no-store').json({ late: true })
    }
    const app = await mount('global', fileRoute().handler, [late])
    const res = await get(app, '/f')
    expect(res.headers.get('etag')).toBeNull()
    expect(res.headers.get('cache-control')).toBe('no-store')
    await app.destroy()
  })
})
