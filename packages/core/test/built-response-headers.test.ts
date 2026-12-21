import { afterEach, describe, expect, it } from 'bun:test'
import type { ListenInfo, Middleware, RequestContext } from '../src/index.js'
import { createToken, Miia, provider, REQUEST_CONTEXT, ResponseBuilder } from '../src/index.js'
import { LightResponse } from '../../node-server/src/index.js'

// The platform Response copies the headers it is given, node-server's and uws-server's LightResponse keeps them. A
// write to ctx.res after the response is built - a middleware after next() over `return ctx.res.build()`, a
// request-scoped onDestroy() - must reach neither. The adapter here is a listen() stub that hands core LightResponse.

const LATE = createToken<{ onDestroy(): void }>('LateWriter')

const lateWriter = provider(
  LATE,
  (resolve) => {
    const ctx = resolve(REQUEST_CONTEXT)
    return {
      onDestroy() {
        ctx.res.header('X-Late', 'destroy').cookie('late', 'destroy').status(599)
      },
    }
  },
  { scope: 'request' },
)

const afterNext: Middleware = async (ctx, next) => {
  try {
    await next()
  } finally {
    ctx.res.header('X-Mw', 'after').cookie('mw', 'after')
  }
}

/** Async, so an adapter writes the response after the microtask that runs onDestroy(). */
function scoped(handler: (ctx: RequestContext) => unknown): (ctx: RequestContext) => Promise<unknown> {
  return async (ctx) => {
    ctx.resolve(LATE)
    await null
    return handler(ctx)
  }
}

function newApp(middleware?: Middleware): Miia {
  const app = new Miia({ logger: false, shutdownHooks: false }).provide(lateWriter)
  if (middleware) app.use(middleware)
  return app
    .addRoute(
      'GET',
      '/value',
      scoped((ctx) => {
        ctx.res.header('X-Own', '1').cookie('own', '1')
        return { ok: true }
      }),
    )
    .addRoute(
      'GET',
      '/inline',
      scoped(() => ({ ok: true })),
    )
    .addRoute(
      'GET',
      '/built',
      scoped((ctx) => ctx.res.header('X-Own', '1').cookie('own', '1').text('built').build()),
    )
    .addRoute(
      'GET',
      '/snapshot',
      scoped((ctx) => {
        const built = ctx.res.header('X-Own', '1').text('built').build()
        ctx.res.header('X-After', '1').cookie('after', '1').status(500)
        return built
      }),
    )
    .addRoute(
      'GET',
      '/empty',
      scoped((ctx) => {
        ctx.res.status(204).header('X-Own', '1')
        return { dropped: true }
      }),
    )
    .addRoute(
      'GET',
      '/not-modified',
      scoped((ctx) => {
        ctx.res.status(304).header('ETag', '"e"').header('X-Own', '1')
      }),
    )
    .addRoute(
      'GET',
      '/boom',
      scoped((ctx) => {
        ctx.res.header('X-Own', '1').cookie('own', '1')
        throw new Error('boom')
      }),
    )
    .addRoute(
      'GET',
      '/own',
      scoped(() => new Response('own', { headers: { 'X-Own': '1' } })),
    )
}

const CASES: [method: string, path: string][] = [
  ['GET', '/value'],
  ['HEAD', '/value'],
  ['GET', '/inline'],
  ['GET', '/built'],
  ['HEAD', '/built'],
  ['GET', '/snapshot'],
  ['GET', '/empty'],
  ['GET', '/not-modified'],
  ['GET', '/boom'],
  ['HEAD', '/boom'],
  ['GET', '/own'],
  ['HEAD', '/own'],
]

const apps: Miia[] = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.destroy()))
})

/** listen() through a stub adapter that sets LightResponse; resolves to its fetch. */
async function listenLight(app: Miia): Promise<ListenInfo['fetch']> {
  let fetch!: ListenInfo['fetch']
  await app.listen(4030, (info) => {
    info.setResponseClass?.(LightResponse)
    fetch = info.fetch
  })
  apps.push(app)
  return fetch
}

interface Answer {
  status: number
  headers: [string, string][]
  body: string
}

async function answer(res: Response): Promise<Answer> {
  return { status: res.status, headers: [...res.headers], body: await res.text() }
}

const request = (method: string, path: string) => new Request(`http://localhost${path}`, { method })

/** Every case through app.fetch (the platform Response) and through the adapter (LightResponse). */
async function bothWays(app: Miia): Promise<Map<string, Answer>> {
  const adapter = await listenLight(app)
  const answers = new Map<string, Answer>()
  for (const [method, path] of CASES) {
    const platform = await answer(await app.fetch(request(method, path)))
    const light = await answer(await adapter(request(method, path)))
    expect({ method, path, ...light }).toEqual({ method, path, ...platform })
    answers.set(`${method} ${path}`, platform)
  }
  return answers
}

const names = (answer: Answer) => answer.headers.map(([name]) => name)
const cookies = (answer: Answer) => answer.headers.filter(([name]) => name === 'set-cookie').map(([, value]) => value)

describe('a write to ctx.res after the response is built', () => {
  it('the adapter path builds with LightResponse', async () => {
    const adapter = await listenLight(newApp(afterNext))
    for (const path of ['/value', '/built', '/empty', '/boom']) {
      expect({ path, light: (await adapter(request('GET', path))) instanceof LightResponse }).toEqual({
        path,
        light: true,
      })
    }
  })

  it("a request-scoped onDestroy(): the same answers on both, none with the hook's writes", async () => {
    const answers = await bothWays(newApp())
    for (const [key, answer] of answers) {
      expect({ key, late: names(answer).includes('x-late'), status: answer.status === 599 }).toEqual({
        key,
        late: false,
        status: false,
      })
      expect(cookies(answer).filter((cookie) => cookie.startsWith('late='))).toEqual([])
    }
    expect(answers.get('GET /value')!.status).toBe(200)
    expect(cookies(answers.get('GET /value')!)).toEqual(['own=1; Path=/'])
  })

  it('a middleware after next() and onDestroy(): the same answers on both', async () => {
    const answers = await bothWays(newApp(afterNext))
    for (const [key, answer] of answers) {
      expect({ key, late: names(answer).includes('x-late') }).toEqual({ key, late: false })
    }
    // Written before the response was built: there on every answer core builds from ctx.res
    for (const key of ['GET /value', 'HEAD /value', 'GET /empty', 'GET /not-modified', 'GET /boom', 'HEAD /boom']) {
      const got = answers.get(key)!
      expect({ key, mw: got.headers.find(([name]) => name === 'x-mw')?.[1] }).toEqual({ key, mw: 'after' })
      expect({ key, cookies: cookies(got).includes('mw=after; Path=/') }).toEqual({ key, cookies: true })
    }
    // After `return ctx.res.build()`: the Response as it was built
    for (const key of ['GET /built', 'HEAD /built', 'GET /snapshot']) {
      const got = answers.get(key)!
      expect({ key, mw: names(got).includes('x-mw'), cookies: cookies(got) }).toEqual({
        key,
        mw: false,
        cookies: key === 'GET /snapshot' ? [] : ['own=1; Path=/'],
      })
    }
  })

  it('build() in the handler, ctx.res changed after it, that Response returned: what build() saw', async () => {
    const answers = await bothWays(newApp())
    const got = answers.get('GET /snapshot')!
    expect(got.status).toBe(200)
    expect(got.body).toBe('built')
    expect(names(got)).toEqual(['content-type', 'x-own'])
  })
})

describe('ResponseBuilder.build() with an adapter class', () => {
  it('without headers', async () => {
    const res = new ResponseBuilder(LightResponse).build()
    expect(res).toBeInstanceOf(LightResponse)
    expect(res.status).toBe(200)
    expect([...res.headers]).toEqual([])
  })

  it('keeps every Set-Cookie, and nothing written after it reaches the Response', async () => {
    for (const responseClass of [LightResponse, Response]) {
      const builder = new ResponseBuilder(responseClass).cookie('a', '1').cookie('b', '2').header('X-A', '1')
      const res = builder.build()
      builder.cookie('c', '3').header('X-B', '2').status(500)
      expect(res.status).toBe(200)
      expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
      expect(res.headers.get('x-b')).toBeNull()
      expect(builder.getHeader('x-a')).toBe('1')
      expect(builder.getHeader('x-b')).toBe('2')
    }
  })

  it('_detachHeaders(): reads stay, a later write does not reach what was built before', () => {
    const builder = new ResponseBuilder(LightResponse).status(201).header('X-A', '1').cookie('a', '1')
    const res = builder._build()
    builder._detachHeaders()
    expect(builder.getStatus()).toBe(201)
    expect(builder.getHeader('x-a')).toBe('1')
    expect(builder.getHeader('set-cookie')).toBe('a=1; Path=/')
    builder.header('X-B', '2')
    expect(res.headers.get('x-b')).toBeNull()
    expect(res.headers.get('x-a')).toBe('1')
  })

  it('a request without a request scope does not copy its headers', async () => {
    const detach = ResponseBuilder.prototype._detachHeaders
    let calls = 0
    ResponseBuilder.prototype._detachHeaders = function (this: ResponseBuilder) {
      calls++
      detach.call(this)
    }
    try {
      const app = new Miia({ logger: false })
        .provide(lateWriter)
        .addRoute('GET', '/plain', (ctx) => {
          ctx.res.header('X-Own', '1')
          return { ok: true }
        })
        .addRoute('GET', '/plain-boom', (ctx) => {
          ctx.res.header('X-Own', '1')
          throw new Error('boom')
        })
        .addRoute('GET', '/scoped', (ctx) => {
          ctx.resolve(LATE)
          ctx.res.header('X-Own', '1')
          return { ok: true }
        })
      apps.push(app)
      await app.init()
      await app.fetch(request('GET', '/plain'))
      await app.fetch(request('GET', '/plain-boom'))
      expect(calls).toBe(0)
      await app.fetch(request('GET', '/scoped'))
      expect(calls).toBe(1)
    } finally {
      ResponseBuilder.prototype._detachHeaders = detach
    }
  })
})
