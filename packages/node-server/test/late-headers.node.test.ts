import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { createToken, Miia, provider, REQUEST_CONTEXT } from '@miiajs/core'
import type { Middleware, RequestContext } from '@miiajs/core'
import { serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): LightResponse keeps the Headers core gives it, the platform Response
// copies them. A write to ctx.res after the response is built - a middleware after next() over
// `return ctx.res.build()`, a request-scoped onDestroy() - must reach the wire here no more than through app.fetch.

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

/** Async, so the adapter writes the response after the microtask that runs onDestroy(). */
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

const PICKED = ['content-type', 'etag', 'x-own', 'x-after', 'x-mw', 'x-late'] as const

const apps = new Set<Miia>()

afterEach(async () => {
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

async function start(app: Miia): Promise<number> {
  const port = await freePort()
  await app.listen(port, '127.0.0.1', serve)
  apps.add(app)
  return port
}

interface Answer {
  status: number
  headers: Record<string, string | null>
  cookies: string[]
  body: string
}

/** One request on a connection of its own. */
function onTheWire(port: number, method: string, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const headers: Record<string, string | null> = {}
        for (const name of PICKED) headers[name] = (res.headers[name] as string | undefined) ?? null
        resolve({
          status: res.statusCode!,
          headers,
          cookies: res.headers['set-cookie'] ?? [],
          body: Buffer.concat(chunks).toString(),
        })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

async function throughFetch(app: Miia, method: string, path: string): Promise<Answer> {
  const res = await app.fetch(new Request(`http://localhost${path}`, { method }))
  const headers: Record<string, string | null> = {}
  for (const name of PICKED) headers[name] = res.headers.get(name)
  return { status: res.status, headers, cookies: res.headers.getSetCookie(), body: await res.text() }
}

/** Every case on the wire and through app.fetch (the platform Response): the same. */
async function bothWays(app: Miia): Promise<Map<string, Answer>> {
  const port = await start(app)
  const answers = new Map<string, Answer>()
  for (const [method, path] of CASES) {
    const wire = await onTheWire(port, method, path)
    const platform = await throughFetch(app, method, path)
    assert.deepEqual({ method, path, ...wire }, { method, path, ...platform })
    answers.set(`${method} ${path}`, wire)
  }
  return answers
}

describe('node-server: a write to ctx.res after the response is built', () => {
  it("a request-scoped onDestroy(): the same answers as app.fetch, none with the hook's writes", async () => {
    const answers = await bothWays(newApp())
    for (const [key, answer] of answers) {
      assert.deepEqual(
        { key, late: answer.headers['x-late'], status: answer.status === 599, cookies: answer.cookies },
        { key, late: null, status: false, cookies: answer.cookies.filter((cookie) => !cookie.startsWith('late=')) },
      )
    }
  })

  it('a middleware after next() and onDestroy(): the same answers as app.fetch', async () => {
    const answers = await bothWays(newApp(afterNext))
    for (const [key, answer] of answers) {
      assert.deepEqual({ key, late: answer.headers['x-late'] }, { key, late: null })
    }
    for (const key of ['GET /value', 'HEAD /value', 'GET /empty', 'GET /not-modified', 'GET /boom', 'HEAD /boom']) {
      const got = answers.get(key)!
      assert.deepEqual(
        { key, mw: got.headers['x-mw'], cookie: got.cookies.includes('mw=after; Path=/') },
        { key, mw: 'after', cookie: true },
      )
    }
    for (const key of ['GET /built', 'HEAD /built', 'GET /snapshot']) {
      const got = answers.get(key)!
      assert.deepEqual(
        { key, mw: got.headers['x-mw'], after: got.headers['x-after'], cookies: got.cookies },
        { key, mw: null, after: null, cookies: key === 'GET /snapshot' ? [] : ['own=1; Path=/'] },
      )
    }
    assert.equal(answers.get('GET /snapshot')!.status, 200)
  })
})
