import { describe, it, expect } from 'bun:test'
import { Miia } from '../src/app/index.js'
import { Controller, Module, Get, Post, BodyLimit, Use } from '../src/decorators/index.js'
import { PayloadTooLargeException } from '../src/exceptions.js'
import { countingLimitStream, applyBodyCeiling, DEFAULT_BODY_LIMIT } from '../src/body-limit.js'
import { denoListenFetch } from '../src/app/app.js'
import { isBodyLimitError } from '../src/index.js'
import type { Middleware, RequestContext } from '../src/types.js'

async function request(
  app: Miia,
  method: string,
  path: string,
  options: { body?: string; headers?: Record<string, string> } = {},
) {
  // Bun does not auto-add content-length to constructed Requests (unlike real
  // HTTP requests received by a server), so set it explicitly for the check.
  const headers: Record<string, string> = { ...options.headers }
  if (typeof options.body === 'string' && headers['content-length'] === undefined) {
    headers['content-length'] = String(new TextEncoder().encode(options.body).byteLength)
  }
  const req = new Request(`http://localhost${path}`, {
    method,
    body: options.body,
    headers,
  })
  return app.fetch(req)
}

/** Request with a real string body of `bytes` length (CL set by the runtime). */
function bigBody(bytes: number): string {
  return 'x'.repeat(bytes)
}

describe('body limit - app-level maxBodySize', () => {
  it('rejects POST with Content-Length over the default 1MB limit with 413', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      create() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)
    const res = await request(app, 'POST', '/items', { body: bigBody(DEFAULT_BODY_LIMIT + 1) })
    expect(res.status).toBe(413)
    const json = await res.json()
    expect(json.statusCode).toBe(413)
    expect(json.error).toBe('Payload Too Large')
  })

  it('accepts POST under the limit', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      create() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)
    const res = await request(app, 'POST', '/items', { body: '{"a":1}' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('does not check GET requests even with a huge Content-Length header', async () => {
    @Controller('/')
    class Ctrl {
      @Get('/items')
      list() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)
    const res = await request(app, 'GET', '/items', { headers: { 'content-length': '99999999' } })
    expect(res.status).toBe(200)
  })

  it('maxBodySize: false disables the check entirely', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      create() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false, maxBodySize: false }).register(M)
    const res = await request(app, 'POST', '/items', { body: bigBody(2 * DEFAULT_BODY_LIMIT) })
    expect(res.status).toBe(200)
  })

  it('maxBodySize lowers the default for all routes', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      create() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false, maxBodySize: 100 }).register(M)
    const res = await request(app, 'POST', '/items', { body: bigBody(101) })
    expect(res.status).toBe(413)

    const ok = await request(app, 'POST', '/items', { body: bigBody(100) })
    expect(ok.status).toBe(200)
  })
})

describe('body limit - @BodyLimit decorator', () => {
  it('method-level @BodyLimit overrides the app default', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/tiny')
      @BodyLimit(10)
      tiny() {
        return { ok: true }
      }

      @Post('/normal')
      normal() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)

    const tooBig = await request(app, 'POST', '/tiny', { body: bigBody(20) })
    expect(tooBig.status).toBe(413)

    const normal = await request(app, 'POST', '/normal', { body: bigBody(20) })
    expect(normal.status).toBe(200)
  })

  it('class-level @BodyLimit applies to all methods; method-level wins both directions', async () => {
    @Controller('/')
    @BodyLimit(50)
    class Ctrl {
      @Post('/a')
      a() {
        return { ok: true }
      }

      @Post('/smaller')
      @BodyLimit(10)
      smaller() {
        return { ok: true }
      }

      @Post('/bigger')
      @BodyLimit(200)
      bigger() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)

    expect((await request(app, 'POST', '/a', { body: bigBody(60) })).status).toBe(413)
    expect((await request(app, 'POST', '/a', { body: bigBody(50) })).status).toBe(200)

    expect((await request(app, 'POST', '/smaller', { body: bigBody(20) })).status).toBe(413)
    expect((await request(app, 'POST', '/bigger', { body: bigBody(150) })).status).toBe(200)
  })

  it('@BodyLimit larger than the global default lets big bodies through on that route only', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/upload')
      @BodyLimit(50 * 1024 * 1024)
      upload() {
        return { ok: true }
      }

      @Post('/plain')
      plain() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)
    const big = bigBody(2 * DEFAULT_BODY_LIMIT)

    expect((await request(app, 'POST', '/upload', { body: big })).status).toBe(200)
    expect((await request(app, 'POST', '/plain', { body: big })).status).toBe(413)
  })

  it('throws TypeError for invalid byte values at class-definition time', () => {
    expect(() => {
      @Controller('/')
      class _Bad {
        @Post('/x')
        @BodyLimit(-1)
        x() {}
      }
    }).toThrow(TypeError)

    expect(() => {
      @Controller('/')
      class _AlsoBad {
        @Post('/x')
        @BodyLimit(Number.NaN)
        x() {}
      }
    }).toThrow(TypeError)
  })
})

describe('body limit - global middleware pipeline', () => {
  it('413 bubbles through the onion and is observable by global middleware', async () => {
    let observed: unknown = null
    const mw: Middleware = async (_ctx, next) => {
      try {
        await next()
      } catch (e) {
        observed = e
        throw e
      }
    }

    @Controller('/')
    class Ctrl {
      @Post('/items')
      create() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false, maxBodySize: 10 }).register(M).use(mw)
    const res = await request(app, 'POST', '/items', { body: bigBody(20) })
    expect(res.status).toBe(413)
    expect(observed).toBeInstanceOf(PayloadTooLargeException)
  })
})

describe('body limit - adapter error contract', () => {
  it("maps an Error named 'PayloadTooLargeError' thrown by a handler to 413", async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      create() {
        // Simulates node-server/uws-server erroring the body stream mid-read
        throw Object.assign(new Error('Request body exceeded 100 byte limit'), {
          name: 'PayloadTooLargeError',
        })
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false }).register(M)
    const res = await request(app, 'POST', '/items', { body: '{}' })
    expect(res.status).toBe(413)
    const json = await res.json()
    expect(json.error).toBe('Payload Too Large')
    expect(json.message).toBe('Request body exceeded 100 byte limit')
  })

  it('a route body schema rethrows the body-limit error as 413 instead of degrading to 422', async () => {
    const schema = {
      safeParse(value: unknown) {
        return { success: true as const, data: value }
      },
    }

    @Controller('/')
    class Ctrl {
      @Post('/items', { body: schema })
      create(_ctx: RequestContext) {
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false, maxBodySize: false }).register(M)

    // Chunked request (stream body, no CL) wrapped by the Deno-style ceiling:
    // ctx.json() inside the body validation hits the counting stream's 413.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(200)))
        controller.close()
      },
    })
    const raw = new Request('http://localhost/items', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    const capped = applyBodyCeiling(raw, 100)

    const res = await app.fetch(capped)
    expect(res.status).toBe(413)
  })
})

describe('body limit - Bun maxRequestBodySize error', () => {
  // Bun rejects every body read past maxRequestBodySize with a plain Error. The Content-Length keeps core from
  // wrapping the body, as it does not for a route whose limit is Bun's own cap.
  function bunRequest(path: string, message = 'Request body exceeded maxRequestBodySize'): Request {
    const req = new Request(`http://localhost${path}`, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json', 'content-length': '2' },
    })
    for (const method of ['text', 'arrayBuffer']) {
      Object.defineProperty(req, method, { value: () => Promise.reject(new Error(message)) })
    }
    return req
  }

  function capturingApp(controller: new () => unknown, errors: string[]): Miia {
    @Module({ controllers: [controller] })
    class M {}

    return new Miia({
      logger: {
        log() {},
        error(message) {
          errors.push(message)
        },
        warn() {},
      },
    }).register(M)
  }

  it('answers 413 before the body schema runs', async () => {
    let calls = 0
    const schema = {
      safeParse(value: unknown) {
        calls++
        return { success: true as const, data: value }
      },
    }

    @Controller('/')
    class Ctrl {
      @Post('/items', { body: schema })
      create() {
        return { ok: true }
      }
    }

    const errors: string[] = []
    const res = await capturingApp(Ctrl, errors).fetch(bunRequest('/items'))
    expect(res.status).toBe(413)
    expect((await res.json()).message).toBe('Request body exceeded maxRequestBodySize')
    expect(calls).toBe(0)
    expect(errors).toEqual([])
  })

  it('answers 413 from ctx.text()', async () => {
    let observed: unknown
    @Controller('/')
    class Ctrl {
      @Post('/items')
      async create(ctx: RequestContext) {
        try {
          return await ctx.text()
        } catch (error) {
          observed = error
          throw error
        }
      }
    }

    const errors: string[] = []
    const res = await capturingApp(Ctrl, errors).fetch(bunRequest('/items'))
    expect(res.status).toBe(413)
    expect(observed).toBeInstanceOf(PayloadTooLargeException)
    expect(errors).toEqual([])
  })

  it('answers 413 from a raw read without logging an unhandled error', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      async create(ctx: RequestContext) {
        await ctx.req.arrayBuffer()
        return { ok: true }
      }
    }

    const errors: string[] = []
    const res = await capturingApp(Ctrl, errors).fetch(bunRequest('/items'))
    expect(res.status).toBe(413)
    expect(errors).toEqual([])
  })

  it('leaves any other plain Error a 500', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      async create(ctx: RequestContext) {
        await ctx.req.arrayBuffer()
        return { ok: true }
      }
    }

    const errors: string[] = []
    const res = await capturingApp(Ctrl, errors).fetch(bunRequest('/items', 'Request body exceeded the limit'))
    expect(res.status).toBe(500)
    expect(errors).toEqual(['Unhandled error'])
  })
})

describe("body limit - an adapter's PayloadTooLargeError read through ctx", () => {
  // node-server/uws-server reject a chunked body past their cap with an Error named 'PayloadTooLargeError'; their
  // requests carry the `_bodyLimit` slot, so core leaves the body to them
  function adapterRequest(path: string): Request {
    const req = new Request(`http://localhost${path}`, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    })
    const error = () =>
      Object.assign(new Error('Request body exceeded 100 byte limit'), { name: 'PayloadTooLargeError' })
    for (const method of ['text', 'arrayBuffer']) {
      Object.defineProperty(req, method, { value: () => Promise.reject(error()) })
    }
    return Object.assign(req, { _bodyLimit: 100 })
  }

  let calls = 0
  const schema = {
    safeParse(value: unknown) {
      calls++
      return { success: true as const, data: value }
    },
  }

  @Controller('/')
  class Ctrl {
    @Post('/text')
    text(ctx: RequestContext) {
      return ctx.text()
    }

    @Post('/json')
    json(ctx: RequestContext) {
      return ctx.json()
    }

    @Post('/schema', { body: schema })
    validated() {
      return { ok: true }
    }
  }
  @Module({ controllers: [Ctrl] })
  class M {}

  async function observe(path: string): Promise<{ status: number; observed: unknown }> {
    let observed: unknown
    const app = new Miia({ logger: false }).register(M)
    app.use(async (_ctx, next) => {
      try {
        await next()
      } catch (error) {
        observed = error
        throw error
      }
    })
    const res = await app.fetch(adapterRequest(path))
    return { status: res.status, observed }
  }

  for (const path of ['/text', '/json']) {
    it(`reaches a catching middleware as PayloadTooLargeException from ctx.${path.slice(1)}()`, async () => {
      const { status, observed } = await observe(path)
      expect(status).toBe(413)
      expect(observed).toBeInstanceOf(PayloadTooLargeException)
      expect((observed as PayloadTooLargeException).message).toBe('Request body exceeded 100 byte limit')
    })
  }

  it('answers 413 from a route body schema, which never runs', async () => {
    calls = 0
    const { status, observed } = await observe('/schema')
    expect(status).toBe(413)
    expect(observed).toBeInstanceOf(PayloadTooLargeException)
    expect(calls).toBe(0)
  })

  it("isBodyLimitError is exported and recognises the named error and Bun's, nothing else", () => {
    const named = Object.assign(new Error('x'), { name: 'PayloadTooLargeError' })
    expect(isBodyLimitError(named)).toBe(true)
    expect(isBodyLimitError(new Error('Request body exceeded maxRequestBodySize'))).toBe(true)
    expect(isBodyLimitError(new Error('Request body exceeded the limit'))).toBe(false)
    expect(isBodyLimitError(new PayloadTooLargeException())).toBe(false)
    expect(isBodyLimitError({ name: 'PayloadTooLargeError', message: 'x' })).toBe(false)
    expect(isBodyLimitError(null)).toBe(false)
  })
})

describe('body limit - narrowing the adapter slot on a chunked body', () => {
  // Stands in for node-server/uws-server, whose request objects own the body
  // stream and expose `_bodyLimit` for the limit to be written into.
  function adapterRequest(path: string, options: { contentLength?: string; consume?: boolean } = {}) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(64)))
        controller.close()
      },
    })
    const headers: Record<string, string> = {}
    if (options.contentLength !== undefined) headers['content-length'] = options.contentLength
    const req = new Request(`http://localhost${path}`, {
      method: 'POST',
      body: stream,
      headers,
      duplex: 'half',
    } as RequestInit) as Request & { _bodyLimit: number | null }
    req._bodyLimit = null
    return req
  }

  @Controller('/')
  class Ctrl {
    @Post('/tight')
    @BodyLimit(4096)
    tight() {
      return { ok: true }
    }

    @Post('/default')
    plain() {
      return { ok: true }
    }
  }
  @Module({ controllers: [Ctrl] })
  class M {}

  const build = () => new Miia({ logger: false }).register(M)

  it("writes the route's limit into the slot", async () => {
    const req = adapterRequest('/tight')
    await build().fetch(req)
    expect(req._bodyLimit).toBe(4096)
  })

  it('writes the app default for a route without @BodyLimit', async () => {
    const req = adapterRequest('/default')
    await build().fetch(req)
    expect(req._bodyLimit).toBe(DEFAULT_BODY_LIMIT)
  })

  it('narrows a stricter cap the adapter already set, never widens it', async () => {
    const req = adapterRequest('/tight')
    req._bodyLimit = 512
    await build().fetch(req)
    expect(req._bodyLimit).toBe(512)
  })

  it('leaves the slot alone when the body declares a length', async () => {
    const req = adapterRequest('/tight', { contentLength: '64' })
    await build().fetch(req)
    expect(req._bodyLimit).toBeNull()
  })

  it('still rejects an oversized declared length', async () => {
    const req = adapterRequest('/tight', { contentLength: '99999' })
    const res = await build().fetch(req)
    expect(res.status).toBe(413)
  })

  it('narrows a malformed Content-Length, which cannot be checked on its face', async () => {
    const req = adapterRequest('/tight', { contentLength: 'not-a-number' })
    await build().fetch(req)
    expect(req._bodyLimit).toBe(4096)
  })

  it('leaves the slot alone once the body has been read', async () => {
    const req = adapterRequest('/tight')
    await req.text()
    await build().fetch(req)
    expect(req._bodyLimit).toBeNull()
  })

  it("wraps the body of a runtime's own request, which has no slot, in a counter that has one", async () => {
    const req = new Request('http://localhost/tight', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.close()
        },
      }),
      duplex: 'half',
    } as RequestInit)
    let seen: Request | undefined
    const app = build()
    app.use(async (ctx, next) => {
      await next()
      seen = ctx.req
    })
    const res = await app.fetch(req)
    expect(res.status).toBe(200)
    expect('_bodyLimit' in req).toBe(false)
    expect(seen).not.toBe(req)
    expect((seen as Request & { _bodyLimit: number })._bodyLimit).toBe(4096)
  })

  it('does not narrow when the app disables the limit', async () => {
    @Controller('/')
    class Free {
      @Post('/any')
      any() {
        return { ok: true }
      }
    }
    @Module({ controllers: [Free] })
    class FreeModule {}

    const req = adapterRequest('/any')
    await new Miia({ logger: false, maxBodySize: false }).register(FreeModule).fetch(req)
    expect(req._bodyLimit).toBeNull()
  })

  it('narrows through the global middleware pipeline too', async () => {
    const passthrough: Middleware = async (_ctx, next) => {
      await next()
    }
    const req = adapterRequest('/tight')
    const app = new Miia({ logger: false }).register(M)
    app.use(passthrough)
    await app.fetch(req)
    expect(req._bodyLimit).toBe(4096)
  })
})

describe("body limit - a chunked body on a runtime's own Request", () => {
  const KB = 1024

  /** A body with no Content-Length, as a chunked upload reaches Bun, Deno or `app.fetch`: a JSON string of `size` bytes. */
  function chunked(path: string, size: number): Request {
    const bytes = new TextEncoder().encode(JSON.stringify('x'.repeat(size - 2)))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.byteLength; i += 256) controller.enqueue(bytes.subarray(i, i + 256))
        controller.close()
      },
    })
    return new Request(`http://localhost${path}`, { method: 'POST', body, duplex: 'half' } as RequestInit)
  }

  const passthrough = {
    safeParse(value: unknown) {
      return { success: true as const, data: value }
    },
  }

  @Controller('/')
  @BodyLimit(KB)
  class Ctrl {
    @Post('/json')
    async json(ctx: RequestContext) {
      return { len: (await ctx.json<string>()).length }
    }

    @Post('/text')
    async text(ctx: RequestContext) {
      return { len: (await ctx.text()).length }
    }

    @Post('/raw')
    async raw(ctx: RequestContext) {
      return { len: (await ctx.req.arrayBuffer()).byteLength }
    }

    @Post('/stream')
    async stream(ctx: RequestContext) {
      let len = 0
      for await (const chunk of ctx.req.body!) len += chunk.byteLength
      return { len }
    }

    @Post('/schema', { body: passthrough })
    async schema(ctx: RequestContext) {
      return { len: (await ctx.json<string>()).length }
    }

    @Post('/peek')
    peek(ctx: RequestContext) {
      return { slot: '_bodyLimit' in ctx.req }
    }

    @Post('/ip')
    ip(ctx: RequestContext) {
      return { ip: ctx.ip, port: ctx.conn.remotePort, slot: '_bodyLimit' in ctx.req }
    }
  }
  @Module({ controllers: [Ctrl] })
  class M {}

  const lengths: Record<string, number> = { '/json': 98, '/text': 100, '/raw': 100, '/stream': 100, '/schema': 98 }

  for (const global of [false, true]) {
    const build = () => {
      const app = new Miia({ logger: false }).register(M)
      if (global) app.use((_ctx, next) => next())
      return app
    }
    for (const path of Object.keys(lengths)) {
      it(`holds ${path.slice(1)} to the route's limit${global ? ' under a global middleware' : ''}`, async () => {
        const over = await build().fetch(chunked(path, 4 * KB))
        expect(over.status).toBe(413)
        expect((await over.json()).message).toBe(`Request body exceeded ${KB} byte limit`)

        const under = await build().fetch(chunked(path, 100))
        expect(under.status).toBe(200)
        expect(await under.json()).toEqual({ len: lengths[path] })
      })
    }
  }

  /** The app's answer, and what `ctx.req` was once the route had run. */
  async function observe(
    req: Request,
    before?: (ctx: RequestContext) => unknown,
  ): Promise<{ res: Response; seen: Request }> {
    let seen: Request | undefined
    const app = new Miia({ logger: false }).register(M)
    app.use(async (ctx, next) => {
      await before?.(ctx)
      await next()
      seen = ctx.req
    })
    const res = await app.fetch(req)
    return { res, seen: seen! }
  }

  it('keeps ctx.ip from the connection an adapter or TestApp injected', async () => {
    const req = Object.assign(chunked('/ip', 10), { _conn: { remoteAddress: '10.0.0.1', remotePort: 4321 } })
    const res = await new Miia({ logger: false }).register(M).fetch(req)
    expect(await res.json()).toEqual({ ip: '10.0.0.1', port: 4321, slot: true })
  })

  it("keeps ctx.ip from Bun's server, which knows only the original request", async () => {
    const req = chunked('/ip', 10)
    const env = {
      requestIP: (r: Request) => (r === req ? { address: '10.0.0.2', port: 4321, family: 'IPv4' } : null),
    }
    const res = await new Miia({ logger: false }).register(M).fetch(req, env)
    expect(await res.json()).toEqual({ ip: '10.0.0.2', port: 4321, slot: true })
  })

  it('leaves a body a global middleware read before routing as it is', async () => {
    const req = chunked('/peek', 4 * KB)
    const { res, seen } = await observe(req, async (ctx) => {
      await ctx.req.text()
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ slot: false })
    expect(seen).toBe(req)
  })

  it('leaves a body a global middleware locked before routing as it is', async () => {
    const req = chunked('/peek', 4 * KB)
    const { res, seen } = await observe(req, (ctx) => {
      ctx.req.body!.getReader()
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ slot: false })
    expect(seen).toBe(req)
  })

  it('leaves a request with a Content-Length as it is', async () => {
    const req = new Request('http://localhost/peek', {
      method: 'POST',
      body: '"x"',
      headers: { 'content-length': '3' },
    })
    const { res, seen } = await observe(req)
    expect(await res.json()).toEqual({ slot: false })
    expect(seen).toBe(req)
  })

  it('leaves an object that is not a Request alone, even with Request.prototype in its chain', async () => {
    for (const proto of [Object.prototype, Request.prototype]) {
      // Own data properties: Request.prototype has getters of the same names
      const fake = Object.create(proto, {
        method: { value: 'POST' },
        url: { value: 'http://localhost/peek' },
        headers: { value: new Headers() },
        body: { value: new ReadableStream<Uint8Array>() },
        bodyUsed: { value: false },
      }) as Request
      const { res, seen } = await observe(fake)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ slot: false })
      expect(seen).toBe(fake)
    }
  })

  it("holds the body to the route's limit under denoListenFetch, below the ceiling", async () => {
    const app = new Miia({ logger: false }).register(M)
    const res = await denoListenFetch(app.fetch, DEFAULT_BODY_LIMIT)(chunked('/text', 4 * KB))
    expect(res.status).toBe(413)
    expect((await res.json()).message).toBe(`Request body exceeded ${KB} byte limit`)
  })

  describe("under Bun's own server", () => {
    @Controller('/')
    class Routes {
      @Post('/cap')
      cap(ctx: RequestContext) {
        return { slot: '_bodyLimit' in ctx.req }
      }

      @Post('/tight')
      @BodyLimit(KB)
      tight(ctx: RequestContext) {
        return ctx.text()
      }

      @Post('/read')
      read(ctx: RequestContext) {
        return ctx.text()
      }
    }
    @Module({ controllers: [Routes] })
    class RoutesModule {}

    it('leaves a route whose limit is the cap Bun enforces to Bun, and wraps one below it', async () => {
      const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize: 4 * KB }).register(RoutesModule)
      // Before listen() nothing caps the body, so core wraps it
      expect(await (await app.fetch(chunked('/cap', 10))).json()).toEqual({ slot: true })
      const port = 20000 + Math.floor(Math.random() * 20000)
      await app.listen(port, '127.0.0.1')
      try {
        // `Connection: close`: after a body left half read Bun now and then holds a kept connection, and stop() with it
        const served = (path: string, size: number) =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            method: 'POST',
            headers: { connection: 'close' },
            body: chunked(path, size).body,
            duplex: 'half',
          } as RequestInit)
        expect(await (await served('/cap', 10)).json()).toEqual({ slot: false })
        expect((await served('/tight', 2 * KB)).status).toBe(413)
      } finally {
        await app.destroy()
      }
    })

    it("counts a request that reaches app.fetch past Bun's server, which Bun's cap does not hold", async () => {
      const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize: 4 * KB }).register(RoutesModule)
      await app.listen(20000 + Math.floor(Math.random() * 20000), '127.0.0.1')
      try {
        expect(await (await app.fetch(chunked('/cap', 10))).json()).toEqual({ slot: true })
        const res = await app.fetch(chunked('/read', 8 * KB))
        expect(res.status).toBe(413)
      } finally {
        await app.destroy()
      }
    })

    it('wraps a @BodyLimit route when maxBodySize is false and Bun gets no cap', async () => {
      const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize: false }).register(RoutesModule)
      await app.listen(0, '127.0.0.1')
      try {
        expect((await app.fetch(chunked('/tight', 2 * KB))).status).toBe(413)
      } finally {
        await app.destroy()
      }
    })
  })
})

describe('countingLimitStream', () => {
  it('errors with PayloadTooLargeException once the limit is exceeded', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(60))
        controller.enqueue(new Uint8Array(60))
        controller.close()
      },
    })
    const limited = source.pipeThrough(countingLimitStream(100))
    const reader = limited.getReader()

    await reader.read() // first 60 bytes pass
    expect(reader.read()).rejects.toBeInstanceOf(PayloadTooLargeException)
  })

  it('passes bytes through intact under the limit', async () => {
    const payload = new TextEncoder().encode('hello world')
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload)
        controller.close()
      },
    })
    const limited = source.pipeThrough(countingLimitStream(100))
    const text = await new Response(limited).text()
    expect(text).toBe('hello world')
  })
})

describe('applyBodyCeiling', () => {
  it('returns the same Request object when Content-Length is present', () => {
    const req = new Request('http://localhost/items', {
      method: 'POST',
      body: 'hello',
      headers: { 'content-length': '5' },
    })
    expect(req.headers.has('content-length')).toBe(true)
    expect(applyBodyCeiling(req, 100)).toBe(req)
  })

  it('reads no body of a request with a Content-Length - on Deno `req.body` makes a stream', () => {
    const req = new Request('http://localhost/items', {
      method: 'POST',
      body: 'hello',
      headers: { 'content-length': '5' },
    })
    let reads = 0
    Object.defineProperty(req, 'body', {
      get() {
        reads++
        return null
      },
    })
    expect(applyBodyCeiling(req, 100)).toBe(req)
    expect(reads).toBe(0)
  })

  it('returns the same Request object for bodyless requests', () => {
    const req = new Request('http://localhost/items', { method: 'GET' })
    expect(applyBodyCeiling(req, 100)).toBe(req)
  })

  it('gives the request it wraps a `_bodyLimit` slot that lowers the limit', async () => {
    const raw = new Request('http://localhost/items', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(200))
          controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit)
    const capped = applyBodyCeiling(raw, 1000) as Request & { _bodyLimit: number }
    expect(capped._bodyLimit).toBe(1000)
    capped._bodyLimit = 100
    expect(capped._bodyLimit).toBe(100)
    expect(capped.text()).rejects.toBeInstanceOf(PayloadTooLargeException)
  })

  it('returns a request whose body is already read or locked as it is', async () => {
    const chunked = () =>
      new Request('http://localhost/items', {
        method: 'POST',
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(10))
            controller.close()
          },
        }),
        duplex: 'half',
      } as RequestInit)
    const read = chunked()
    await read.text()
    expect(applyBodyCeiling(read, 100)).toBe(read)
    const locked = chunked()
    locked.body!.getReader()
    expect(applyBodyCeiling(locked, 100)).toBe(locked)
  })

  it('re-wraps chunked requests preserving method, url and headers', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hi'))
        controller.close()
      },
    })
    const raw = new Request('http://localhost/items?q=1', {
      method: 'POST',
      body: stream,
      headers: { 'x-custom': 'yes' },
      duplex: 'half',
    } as RequestInit)
    expect(raw.headers.has('content-length')).toBe(false)

    const wrapped = applyBodyCeiling(raw, 100)
    expect(wrapped).not.toBe(raw)
    expect(wrapped.method).toBe('POST')
    expect(wrapped.url).toBe('http://localhost/items?q=1')
    expect(wrapped.headers.get('x-custom')).toBe('yes')
    expect(await wrapped.text()).toBe('hi')
  })

  it('makes oversized chunked bodies reject and the app respond 413', async () => {
    @Controller('/')
    class Ctrl {
      @Post('/items')
      async create(ctx: RequestContext) {
        await ctx.text()
        return { ok: true }
      }
    }
    @Module({ controllers: [Ctrl] })
    class M {}

    const app = new Miia({ logger: false, maxBodySize: false }).register(M)

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(200)))
        controller.close()
      },
    })
    const raw = new Request('http://localhost/items', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    const capped = applyBodyCeiling(raw, 100)

    expect(capped.text()).rejects.toBeInstanceOf(PayloadTooLargeException)

    // Fresh request for the full fetch round-trip (body already consumed above)
    const stream2 = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(200)))
        controller.close()
      },
    })
    const raw2 = new Request('http://localhost/items', {
      method: 'POST',
      body: stream2,
      duplex: 'half',
    } as RequestInit)
    const res = await app.fetch(applyBodyCeiling(raw2, 100))
    expect(res.status).toBe(413)
  })
})
