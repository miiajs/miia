import { describe, expect, it } from 'bun:test'
import type { CanActivate, Middleware, RequestContext, ZodLike } from '../src/index.js'
import {
  BadRequestException,
  Controller,
  Get,
  Miia,
  Module,
  ResponseBuilder,
  Status,
  Use,
  UseGuard,
} from '../src/index.js'

type Handler = (ctx: RequestContext) => unknown

const INTERNAL = '{"statusCode":500,"error":"Internal Server Error","message":"Internal Server Error"}'

const passThrough: Middleware = (_ctx, next) => next()

class Allow implements CanActivate {
  canActivate() {
    return true
  }
}

const anyQuery: ZodLike = {
  safeParse: (data: unknown) => ({ success: true as const, data }),
}

/** Answers 503 for an error it catches, which it records. */
function catcher(seen: unknown[] = []): Middleware {
  return async (ctx, next) => {
    try {
      await next()
    } catch (error) {
      seen.push(error)
      ctx.res.status(503).json({ caught: true })
    }
  }
}

/** Records an error that reaches it and passes it on. */
function observer(seen: unknown[]): Middleware {
  return async (_ctx, next) => {
    try {
      await next()
    } catch (error) {
      seen.push(error)
      throw error
    }
  }
}

const unserializable: Record<string, () => unknown> = {
  bigint: () => ({ id: 1n }),
  cycle: () => {
    const value: Record<string, unknown> = {}
    value.self = value
    return value
  },
  'a throwing toJSON()': () => ({
    toJSON() {
      throw new Error('toJSON failed')
    },
  }),
  'a function': () => () => 1,
  'a symbol': () => Symbol('value'),
  'a toJSON() that returns undefined': () => ({
    toJSON() {
      return undefined
    },
  }),
}

function returning(value: () => unknown): Record<string, Handler> {
  return {
    sync: () => value(),
    async: async () => {
      await null
      return value()
    },
  }
}

/** A value whose toJSON() calls are counted. */
function counted(...json: [unknown?]) {
  const counter = { calls: 0 }
  const value = () => ({
    toJSON() {
      counter.calls++
      return json.length === 0 ? { a: 1 } : json[0]
    },
  })
  return { counter, value }
}

function routeApp(handler: Handler, options: { use?: Middleware[]; guard?: boolean; query?: boolean } = {}): Miia {
  @Controller('/')
  class Ctrl {
    @Get('/', options.query ? { query: anyQuery } : {})
    @Use(...(options.use ?? []))
    @UseGuard(...(options.guard ? [Allow] : []))
    handle(ctx: RequestContext) {
      return handler(ctx)
    }
  }

  @Module({ controllers: [Ctrl] })
  class M {}

  return new Miia({ logger: false }).register(M)
}

async function send(app: Miia, method = 'GET') {
  const res = await app.fetch(new Request('http://localhost/', { method }))
  return {
    status: res.status,
    type: res.headers.get('content-type'),
    location: res.headers.get('location'),
    body: await res.text(),
  }
}

const CAUGHT = { status: 503, type: 'application/json', location: null, body: '{"caught":true}' }
const UNCAUGHT = { status: 500, type: 'application/json', location: null, body: INTERNAL }

describe('a returned value that does not serialize', () => {
  for (const [kind, value] of Object.entries(unserializable)) {
    for (const [mode, handler] of Object.entries(returning(value))) {
      describe(`${kind}, ${mode} handler`, () => {
        it('reaches a global middleware as an error', async () => {
          const seen: unknown[] = []
          const app = new Miia({ logger: false }).use(catcher(seen)).addRoute('GET', '/', handler)
          expect(await send(app)).toEqual(CAUGHT)
          expect(seen).toHaveLength(1)
          expect(seen[0]).toBeInstanceOf(Error)
        })

        it('reaches a route middleware (@Use) as an error', async () => {
          const seen: unknown[] = []
          expect(await send(routeApp(handler, { use: [catcher(seen)] }))).toEqual(CAUGHT)
          expect(seen).toHaveLength(1)
          expect(seen[0]).toBeInstanceOf(Error)
        })

        it('ends in the standard 500 without middleware', async () => {
          expect(await send(new Miia({ logger: false }).addRoute('GET', '/', handler))).toEqual(UNCAUGHT)
        })

        it('ends in the standard 500 when no middleware catches it', async () => {
          const seen: unknown[] = []
          expect(await send(routeApp(handler, { use: [observer(seen)] }).use(observer(seen)))).toEqual(UNCAUGHT)
          expect(seen).toHaveLength(2)
        })
      })
    }
  }

  for (const mode of ['sync', 'async']) {
    it(`stays with a route middleware that answers it under a global one, serialized once - ${mode} handler`, async () => {
      const counter = { calls: 0 }
      const handler = returning(() => ({
        toJSON() {
          counter.calls++
          throw new Error('toJSON failed')
        },
      }))[mode]
      const outer: unknown[] = []
      const inner: unknown[] = []
      const app = routeApp(handler, { use: [catcher(inner)] }).use(observer(outer))
      expect(await send(app)).toEqual(CAUGHT)
      expect(inner).toHaveLength(1)
      expect(outer).toHaveLength(0)
      expect(counter.calls).toBe(1)
    })
  }
})

describe('a middleware that catches a value that does not serialize', () => {
  const handlers = returning(() => ({ id: 1n }))
  const answers: Record<string, { mw: Middleware; expected: Awaited<ReturnType<typeof send>> }> = {
    'status(500).json()': {
      mw: async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.status(500).json({ error: 'serialization' })
        }
      },
      expected: { status: 500, type: 'application/json', location: null, body: '{"error":"serialization"}' },
    },
    'status(503) alone': {
      mw: async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.status(503)
        }
      },
      expected: { status: 503, type: null, location: null, body: '' },
    },
    'redirect()': {
      mw: async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.redirect('/login')
        }
      },
      expected: { status: 302, type: null, location: '/login', body: '' },
    },
    'an HttpException': {
      mw: async (_ctx, next) => {
        try {
          await next()
        } catch {
          throw new BadRequestException('bad value')
        }
      },
      expected: {
        status: 400,
        type: 'application/json',
        location: null,
        body: '{"statusCode":400,"error":"Bad Request","message":"bad value"}',
      },
    },
  }

  for (const [answer, { mw, expected }] of Object.entries(answers)) {
    for (const [mode, handler] of Object.entries(handlers)) {
      it(`answers with ${answer} - global and route middleware, ${mode} handler`, async () => {
        expect(await send(new Miia({ logger: false }).use(mw).addRoute('GET', '/', handler))).toEqual(expected)
        expect(await send(routeApp(handler, { use: [mw] }))).toEqual(expected)
      })
    }
  }

  it('a catcher that writes only a body keeps the status already on ctx.res (@Status)', async () => {
    const answer: Middleware = async (ctx, next) => {
      try {
        await next()
      } catch {
        ctx.res.json({ caught: true })
      }
    }

    @Controller('/')
    class Ctrl {
      @Get('/')
      @Status(201)
      handle() {
        return { id: 1n }
      }
    }

    @Module({ controllers: [Ctrl] })
    class M {}

    const res = await send(new Miia({ logger: false }).register(M).use(answer))
    expect(res).toEqual({ status: 201, type: 'application/json', location: null, body: '{"caught":true}' })
  })
})

describe('a value that does not serialize under a route pipeline of a guard or a schema only', () => {
  for (const [pipeline, options] of [
    ['a guard', { guard: true }],
    ['a schema', { query: true }],
  ] as const) {
    for (const [mode, handler] of Object.entries(returning(() => ({ id: 1n })))) {
      it(`${pipeline}, ${mode} handler: the standard 500, or what a global middleware answers`, async () => {
        expect(await send(routeApp(handler, options))).toEqual(UNCAUGHT)
        expect(await send(routeApp(handler, options).use(catcher()))).toEqual(CAUGHT)
      })
    }
  }
})

describe('ctx.res.json() of a value JSON cannot express', () => {
  for (const [kind, value] of [
    ['undefined', undefined],
    ['a function', () => {}],
  ] as const) {
    it(`${kind}: TypeError where it is called, the standard 500 from a handler`, async () => {
      expect(() => new ResponseBuilder().json(value)).toThrow(TypeError)
      const handler = (ctx: RequestContext) => {
        ctx.res.json(value)
      }
      expect(await send(new Miia({ logger: false }).addRoute('GET', '/', handler))).toEqual(UNCAUGHT)
    })
  }
})

const lateHeader: Middleware = async (ctx, next) => {
  await next()
  ctx.res.header('X-Late', '1')
}

// Each one reaches respond() in app.ts its own way
const setups: Record<string, (handler: Handler) => Miia> = {
  'no middleware': (handler) => new Miia({ logger: false }).addRoute('GET', '/', handler),
  'route middleware': (handler) => routeApp(handler, { use: [passThrough] }),
  'global middleware': (handler) => new Miia({ logger: false }).use(passThrough).addRoute('GET', '/', handler),
  'global and route middleware': (handler) => routeApp(handler, { use: [passThrough] }).use(passThrough),
  'a route guard under global middleware': (handler) => routeApp(handler, { guard: true }).use(passThrough),
  'a header written after next()': (handler) =>
    new Miia({ logger: false }).use(lateHeader).addRoute('GET', '/', handler),
}

describe('a returned value is serialized once', () => {
  for (const [name, setup] of Object.entries(setups)) {
    describe(name, () => {
      for (const mode of ['sync', 'async']) {
        it(`a value with toJSON() - ${mode} handler`, async () => {
          const { counter, value } = counted()
          const res = await send(setup(returning(value)[mode]))
          expect(res).toMatchObject({ status: 200, type: 'application/json', body: '{"a":1}' })
          expect(counter.calls).toBe(1)
        })
      }

      it('under the Content-Type the handler set', async () => {
        const { counter, value } = counted()
        const res = await send(
          setup((ctx) => {
            ctx.res.header('Content-Type', 'application/vnd.api+json')
            return value()
          }),
        )
        expect(res).toMatchObject({ status: 200, type: 'application/vnd.api+json', body: '{"a":1}' })
        expect(counter.calls).toBe(1)
      })

      it('a toJSON() that returns undefined: the standard 500', async () => {
        const { counter, value } = counted(undefined)
        expect(await send(setup(value))).toEqual(UNCAUGHT)
        expect(counter.calls).toBe(1)
      })

      it('a returned function: the standard 500', async () => {
        expect(await send(setup(() => () => 1))).toEqual(UNCAUGHT)
      })

      it('a returned symbol: the standard 500', async () => {
        expect(await send(setup(() => Symbol('value')))).toEqual(UNCAUGHT)
      })

      for (const mode of ['sync', 'async']) {
        it(`a returned undefined: an empty 200 - ${mode} handler`, async () => {
          expect(await send(setup(returning(() => undefined)[mode]))).toMatchObject({
            status: 200,
            type: null,
            body: '',
          })
        })

        it(`a returned null: null as JSON - ${mode} handler`, async () => {
          const handler = returning(() => null)[mode]
          expect(await send(setup(handler))).toMatchObject({ status: 200, type: 'application/json', body: 'null' })
          expect(await send(setup(handler), 'HEAD')).toMatchObject({ status: 200, type: 'application/json', body: '' })
        })
      }

      it('a returned null keeps the status, the headers and the Content-Type of the handler', async () => {
        const handler = (ctx: RequestContext) => {
          ctx.res.status(201).header('Content-Type', 'application/vnd.api+json')
          return null
        }
        expect(await send(setup(handler))).toMatchObject({
          status: 201,
          type: 'application/vnd.api+json',
          body: 'null',
        })
      })

      it('a returned null under 204, 205 and 304: no body', async () => {
        for (const status of [204, 205, 304]) {
          const handler = (ctx: RequestContext) => {
            ctx.res.status(status)
            return null
          }
          expect(await send(setup(handler))).toMatchObject({ status, type: null, body: '' })
        }
      })

      it('a returned null next to a body on ctx.res: that body', async () => {
        const handler = (ctx: RequestContext) => {
          ctx.res.text('own')
          return null
        }
        expect(await send(setup(handler))).toMatchObject({ type: 'text/plain; charset=utf-8', body: 'own' })
      })

      for (const [kind, value] of [
        ['an object', { a: 1 }],
        ['null', null],
        ['nothing', undefined],
      ] as const) {
        it(`redirect(), then ${kind} returned: the redirect without a body`, async () => {
          const handler = (ctx: RequestContext) => {
            ctx.res.redirect('/login')
            return value
          }
          const redirect = { status: 302, type: null, location: '/login', body: '' }
          expect(await send(setup(handler))).toEqual(redirect)
          expect(await send(setup(handler), 'HEAD')).toEqual(redirect)
        })
      }

      it('redirect() taken back with status(200): the returned value', async () => {
        const handler = (ctx: RequestContext) => {
          ctx.res.redirect('/login').status(200)
          return { a: 1 }
        }
        expect(await send(setup(handler))).toMatchObject({ status: 200, type: 'application/json', body: '{"a":1}' })
      })

      it('redirect(), then a returned Response: the Response', async () => {
        const handler = (ctx: RequestContext) => {
          ctx.res.redirect('/login')
          return new Response('raw', { status: 201 })
        }
        expect(await send(setup(handler))).toMatchObject({ status: 201, location: null, body: 'raw' })
      })

      it('redirect() replaced by json(): the JSON under the status of the redirect', async () => {
        const handler = (ctx: RequestContext) => {
          ctx.res.redirect('/login').json({ own: true })
          return { a: 1 }
        }
        expect(await send(setup(handler))).toMatchObject({
          status: 302,
          type: 'application/json',
          body: '{"own":true}',
        })
      })

      it('HEAD never serializes it', async () => {
        const { counter, value } = counted()
        const res = await send(setup(value), 'HEAD')
        expect(res).toMatchObject({ status: 200, type: 'application/json', body: '' })
        expect(counter.calls).toBe(0)
      })

      it('not under a 204 the handler set', async () => {
        const { counter, value } = counted()
        const res = await send(
          setup((ctx) => {
            ctx.res.status(204)
            return value()
          }),
        )
        expect(res).toMatchObject({ status: 204, type: null, body: '' })
        expect(counter.calls).toBe(0)
      })

      it('not next to a body the handler set on ctx.res', async () => {
        const { counter, value } = counted()
        const res = await send(
          setup((ctx) => {
            ctx.res.text('own')
            return value()
          }),
        )
        expect(res).toMatchObject({ status: 200, type: 'text/plain; charset=utf-8', body: 'own' })
        expect(counter.calls).toBe(0)
      })

      it('a returned Response goes out as it is', async () => {
        const res = await send(setup(() => new Response('raw', { status: 201 })))
        expect(res).toMatchObject({ status: 201, body: 'raw' })
      })

      it('a returned ctx.res is the same as returning nothing', async () => {
        const res = await send(setup((ctx) => ctx.res))
        expect(res).toMatchObject({ status: 200, type: null, body: '' })
      })
    })
  }
})

describe('a redirect() of a middleware', () => {
  const redirectTo =
    (when: 'before' | 'after'): Middleware =>
    async (ctx, next) => {
      if (when === 'before') ctx.res.redirect('/login')
      await next()
      if (when === 'after') ctx.res.redirect('/login')
    }

  for (const when of ['before', 'after'] as const) {
    for (const [kind, value] of [
      ['an object', { a: 1 }],
      ['null', null],
      ['nothing', undefined],
    ] as const) {
      it(`${when} next(), ${kind} returned: the redirect without a body - global and route middleware`, async () => {
        const redirect = { status: 302, type: null, location: '/login', body: '' }
        const mw = redirectTo(when)
        expect(await send(new Miia({ logger: false }).use(mw).addRoute('GET', '/', () => value))).toEqual(redirect)
        expect(await send(routeApp(() => value, { use: [mw] }))).toEqual(redirect)
      })
    }
  }

  it('before next(), then status(200) in the handler: the returned value', async () => {
    const handler = (ctx: RequestContext) => {
      ctx.res.status(200)
      return null
    }
    const answer = { status: 200, type: 'application/json', body: 'null' }
    const mw = redirectTo('before')
    expect(await send(new Miia({ logger: false }).use(mw).addRoute('GET', '/', handler))).toMatchObject(answer)
    expect(await send(routeApp(handler, { use: [mw] }))).toMatchObject(answer)
  })

  it('replaced by json() after next(): the JSON', async () => {
    const answer: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(503).json({ late: true })
    }
    const app = routeApp(() => null, { use: [redirectTo('before')] }).use(answer)
    expect(await send(app)).toMatchObject({ status: 503, type: 'application/json', body: '{"late":true}' })
  })

  it('a value it hides is not serialized', async () => {
    const handler = () => ({ id: 1n })
    const app = new Miia({ logger: false }).use(redirectTo('before')).addRoute('GET', '/', handler)
    expect(await send(app)).toEqual({ status: 302, type: null, location: '/login', body: '' })
  })
})

describe('null and a middleware that writes after next()', () => {
  it('a body replaces it, a status alone keeps it, a 204 drops it', async () => {
    const answers: [(ctx: RequestContext) => void, { status: number; type: string | null; body: string }][] = [
      [(ctx) => ctx.res.status(418).text('teapot'), { status: 418, type: 'text/plain; charset=utf-8', body: 'teapot' }],
      [(ctx) => ctx.res.status(503), { status: 503, type: 'application/json', body: 'null' }],
      [(ctx) => ctx.res.status(204), { status: 204, type: null, body: '' }],
    ]
    for (const [write, expected] of answers) {
      const mw: Middleware = async (ctx, next) => {
        await next()
        write(ctx)
      }
      expect(await send(new Miia({ logger: false }).use(mw).addRoute('GET', '/', () => null))).toMatchObject(expected)
      expect(await send(routeApp(() => null, { use: [mw] }))).toMatchObject(expected)
    }
  })

  it('a middleware that does not call next() still answers with an empty body', async () => {
    const stop: Middleware = async () => {}
    const app = new Miia({ logger: false }).use(stop).addRoute('GET', '/', () => null)
    expect(await send(app)).toMatchObject({ status: 200, type: null, body: '' })
  })
})

describe('serialized before the code a middleware runs after next()', () => {
  const late = (write: (ctx: RequestContext) => void, ran: { after: boolean }): Middleware => {
    return async (ctx, next) => {
      await next()
      ran.after = true
      write(ctx)
    }
  }

  for (const [mode, handler] of Object.entries(returning(() => ({ id: 1n })))) {
    it(`a body written after next() no longer hides a value that does not serialize - ${mode} handler`, async () => {
      const ran = { after: false }
      const mw = late((ctx) => ctx.res.status(418).text('teapot'), ran)
      expect(await send(new Miia({ logger: false }).use(mw).addRoute('GET', '/', handler))).toEqual(UNCAUGHT)
      expect(await send(routeApp(handler, { use: [mw] }))).toEqual(UNCAUGHT)
      expect(ran.after).toBe(false)
    })

    it(`a 204 set after next() no longer hides a value that does not serialize - ${mode} handler`, async () => {
      const ran = { after: false }
      const mw = late((ctx) => ctx.res.status(204), ran)
      expect(await send(new Miia({ logger: false }).use(mw).addRoute('GET', '/', handler))).toEqual(UNCAUGHT)
      expect(await send(routeApp(handler, { use: [mw] }))).toEqual(UNCAUGHT)
      expect(ran.after).toBe(false)
    })
  }

  it('a body written after next() still replaces a value that serializes, serialized all the same', async () => {
    const { counter, value } = counted()
    const ran = { after: false }
    const mw = late((ctx) => ctx.res.status(418).text('teapot'), ran)
    for (const app of [
      new Miia({ logger: false }).use(mw).addRoute('GET', '/', value),
      routeApp(value, { use: [mw] }),
    ]) {
      counter.calls = 0
      ran.after = false
      expect(await send(app)).toEqual({
        status: 418,
        type: 'text/plain; charset=utf-8',
        location: null,
        body: 'teapot',
      })
      expect(ran.after).toBe(true)
      expect(counter.calls).toBe(1)
    }
  })

  it('a change to the returned object after next() is not in the body', async () => {
    const returned = { a: 1 }
    const mutate: Middleware = async (_ctx, next) => {
      await next()
      returned.a = 2
    }
    for (const app of [
      new Miia({ logger: false }).use(mutate).addRoute('GET', '/', () => returned),
      routeApp(() => returned, { use: [mutate] }),
    ]) {
      returned.a = 1
      expect(await send(app)).toMatchObject({ status: 200, body: '{"a":1}' })
    }
  })

  it('a value under a 204 the handler set that a middleware turns back to 200 is serialized when the response is built', async () => {
    const { counter, value } = counted()
    const back: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(200)
    }
    const handler = (ctx: RequestContext) => {
      ctx.res.status(204)
      return value()
    }
    expect(await send(new Miia({ logger: false }).use(back).addRoute('GET', '/', handler))).toMatchObject({
      status: 200,
      type: 'application/json',
      body: '{"a":1}',
    })
    expect(counter.calls).toBe(1)

    // There a value that does not serialize is past every middleware
    const seen: unknown[] = []
    const catchingBack: Middleware = async (ctx, next) => {
      await catcher(seen)(ctx, next)
      ctx.res.status(200)
    }
    const bigint = (ctx: RequestContext) => {
      ctx.res.status(204)
      return { id: 1n }
    }
    expect(await send(new Miia({ logger: false }).use(catchingBack).addRoute('GET', '/', bigint))).toEqual(UNCAUGHT)
    expect(seen).toHaveLength(0)
  })
})
