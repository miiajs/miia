import { describe, it, expect } from 'bun:test'
import { Miia } from '../src/app/index.js'
import { Controller, Module, Get, Post, BodyLimit, Use } from '../src/decorators/index.js'
import { PayloadTooLargeException } from '../src/exceptions.js'
import { countingLimitStream, DEFAULT_BODY_LIMIT } from '../src/body-limit.js'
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

    const app = new Miia({ logger: false, maxBodySize: 100 }).register(M)

    // Chunked request (stream body, no CL): ctx.json() inside the body
    // validation hits the counting stream's 413.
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

    const res = await app.fetch(raw)
    expect(res.status).toBe(413)
  })
})

describe('body limit - Bun maxRequestBodySize error', () => {
  // Bun rejects every body read past maxRequestBodySize with a plain Error. Core's own listen() sets no such cap, an
  // adapter over Bun.serve may. The Content-Length keeps core from wrapping the body.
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
    expect(errors).toEqual(['Unhandled error in POST /items'])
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

  it('holds a body a global middleware reads before routing to the ceiling, not to the limit of the route', async () => {
    let text = ''
    const { res } = await observe(chunked('/peek', 4 * KB), async (ctx) => {
      text = await ctx.req.text()
    })
    expect(res.status).toBe(200)
    expect(text).toHaveLength(4 * KB)
  })

  it('holds a body a global middleware locked before routing to the limit of the route from there on', async () => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const { res } = await observe(chunked('/peek', 4 * KB), (ctx) => {
      reader = ctx.req.body!.getReader()
    })
    expect(res.status).toBe(200)
    let read = 0
    const error = await (async () => {
      for (;;) {
        const { done, value } = await reader!.read()
        if (done) return null
        read += value.byteLength
      }
    })().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PayloadTooLargeException)
    expect(read).toBe(KB)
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

  describe("under Bun's own server", () => {
    @Controller('/')
    class Routes {
      @Post('/cap')
      async cap(ctx: RequestContext) {
        return { len: (await ctx.text()).length }
      }

      @Post('/tight')
      @BodyLimit(KB)
      tight(ctx: RequestContext) {
        return ctx.text()
      }
    }
    @Module({ controllers: [Routes] })
    class RoutesModule {}

    it('counts the body on every route, one whose limit is the ceiling included', async () => {
      const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize: 4 * KB }).register(RoutesModule)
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
        expect(await (await served('/cap', 4 * KB)).json()).toEqual({ len: 4 * KB })
        for (const [path, limit] of [
          ['/cap', 4 * KB],
          ['/tight', KB],
        ] as const) {
          const res = await served(path, 8 * KB)
          expect(res.status).toBe(413)
          expect((await res.json()).message).toBe(`Request body exceeded ${limit} byte limit`)
        }
      } finally {
        await app.destroy()
      }
    })

    it('holds a @BodyLimit route when maxBodySize is false', async () => {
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

describe('body limit - before routing, on a request the runtime owns', () => {
  /** A request with no Content-Length: a body of `size` bytes in chunks of 64. */
  function chunked(size: number, path = '/items'): Request {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let sent = 0; sent < size; sent += 64)
          controller.enqueue(new Uint8Array(Math.min(64, size - sent)).fill(120))
        controller.close()
      },
    })
    return new Request(`http://localhost${path}`, {
      method: 'POST',
      body,
      headers: { 'x-custom': 'yes' },
      duplex: 'half',
    } as RequestInit)
  }

  function declared(size: number): Request {
    return new Request('http://localhost/items', {
      method: 'POST',
      body: 'x'.repeat(size),
      headers: { 'content-length': String(size) },
    })
  }

  /** An app with one global middleware, whose routes do not read the body. */
  function appWith(middleware: Middleware, maxBodySize: number | false = 100): Miia {
    const app = new Miia({ logger: false, maxBodySize })
    app.use(middleware)
    for (const method of ['GET', 'HEAD', 'POST'] as const) app.addRoute(method, '/items', () => ({ ok: true }))
    return app
  }

  for (const [name, build] of [
    ['a chunked body', chunked],
    ['a body that declares too much', declared],
  ] as const) {
    it(`${name}: a global middleware that reads past the ceiling gets a PayloadTooLargeException`, async () => {
      let observed: unknown
      const app = appWith(async (ctx, next) => {
        try {
          await ctx.req.text()
        } catch (error) {
          observed = error
          throw error
        }
        await next()
      })
      const res = await app.fetch(build(200))
      expect(observed).toBeInstanceOf(PayloadTooLargeException)
      expect(res.status).toBe(413)
      expect((await res.json()).message).toBe('Request body exceeded 100 byte limit')
    })
  }

  it('a chunked body within the ceiling reaches it whole, method, url and headers kept', async () => {
    let seen: Request | undefined
    let text = ''
    const app = appWith(async (ctx, next) => {
      seen = ctx.req
      text = await ctx.req.text()
      await next()
    })
    const res = await app.fetch(chunked(100, '/items?q=1'))
    expect(res.status).toBe(200)
    expect(text).toBe('x'.repeat(100))
    expect(seen!.method).toBe('POST')
    expect(seen!.url).toBe('http://localhost/items?q=1')
    expect(seen!.headers.get('x-custom')).toBe('yes')
  })

  it('the ceiling is the largest limit of a route, not maxBodySize', async () => {
    const app = appWith(async (ctx, next) => {
      await ctx.req.text()
      await next()
    })
    app.addRoute('POST', '/upload', () => ({ ok: true }), { bodyLimit: 1000 })
    expect((await app.fetch(chunked(1000))).status).toBe(200)
    expect((await app.fetch(chunked(1001))).status).toBe(413)
  })

  /** `ctx.req` as a global middleware sees it. */
  async function seenBy(req: Request, maxBodySize?: number | false): Promise<Request> {
    let seen: Request | undefined
    await appWith((ctx, next) => {
      seen = ctx.req
      return next()
    }, maxBodySize).fetch(req)
    return seen!
  }

  it('leaves a body that declares no more than the ceiling as it is - on Deno `req.body` makes a stream', async () => {
    const req = declared(100)
    let reads = 0
    Object.defineProperty(req, 'body', {
      get() {
        reads++
        return null
      },
    })
    expect(await seenBy(req)).toBe(req)
    expect(reads).toBe(0)
  })

  it('leaves a POST without a body, and one whose body is read or locked already, as it is', async () => {
    const empty = new Request('http://localhost/items', { method: 'POST' })
    expect(await seenBy(empty)).toBe(empty)
    const read = chunked(10)
    await read.text()
    expect(await seenBy(read)).toBe(read)
    const locked = chunked(10)
    locked.body!.getReader()
    expect(await seenBy(locked)).toBe(locked)
  })

  it('leaves a GET and a HEAD as they are, their body and headers unread', async () => {
    for (const method of ['GET', 'HEAD']) {
      const req = new Request('http://localhost/items', { method })
      let reads = 0
      for (const key of ['body', 'headers']) {
        Object.defineProperty(req, key, {
          get() {
            reads++
            return null
          },
        })
      }
      expect(await seenBy(req)).toBe(req)
      expect(reads).toBe(0)
    }
  })

  it('leaves every body as it is when maxBodySize is false', async () => {
    const req = chunked(200)
    expect(await seenBy(req, false)).toBe(req)
  })

  it('a request nobody read stays usable for the caller of app.fetch', async () => {
    const app = appWith((_ctx, next) => next())
    const unmatched = chunked(80, '/missing')
    expect((await app.fetch(unmatched)).status).toBe(404)
    expect(unmatched.bodyUsed).toBe(false)
    expect(await unmatched.text()).toBe('x'.repeat(80))
  })

  it('a route without a limit takes a body over the ceiling, whether or not there is a global middleware', async () => {
    for (const global of [false, true]) {
      for (const build of [chunked, declared]) {
        const app = new Miia({ logger: false, maxBodySize: 100 })
        if (global) app.use((_ctx, next) => next())
        app.addRoute('POST', '/items', async (ctx) => ({ len: (await ctx.text()).length }), { bodyLimit: false })
        const res = await app.fetch(build(5000))
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ len: 5000 })
      }
    }
  })

  it('a lower cap an adapter put on the request stays on a route without a limit', async () => {
    const app = new Miia({ logger: false, maxBodySize: 100 })
    const seen: unknown[] = []
    app.addRoute('POST', '/items', (ctx) => void seen.push((ctx.req as Request & { _bodyLimit: number })._bodyLimit), {
      bodyLimit: false,
    })
    for (const cap of [50, 100, 5000]) await app.fetch(Object.assign(chunked(10), { _bodyLimit: cap }))
    expect(seen).toEqual([50, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY])
  })

  describe('a request that cannot be wrapped', () => {
    const passthrough: Middleware = (_ctx, next) => next()

    function build(global: boolean): Miia {
      const app = new Miia({ logger: false, maxBodySize: 100 })
      if (global) app.use(passthrough)
      app.addRoute('POST', '/items', (ctx) => ctx.text())
      return app
    }

    it('a relative url, which is what Bun makes of an invalid Host: a 400', async () => {
      for (const global of [false, true]) {
        const req = Object.defineProperty(chunked(10), 'url', { value: '/items' })
        const res = await build(global).fetch(req)
        expect(res.status).toBe(400)
        expect((await res.json()).message).toBe('Invalid Host header')
      }
    })

    it('anything else: a 500, not a rejection of app.fetch()', async () => {
      const PlatformRequest = globalThis.Request
      for (const global of [false, true]) {
        const app = build(global)
        await app.init()
        const req = chunked(10)
        let res: Response
        globalThis.Request = class {
          constructor() {
            throw new Error('not today')
          }
        } as unknown as typeof Request
        try {
          res = await app.fetch(req)
        } finally {
          globalThis.Request = PlatformRequest
        }
        expect(res.status).toBe(500)
      }
    })
  })
})
