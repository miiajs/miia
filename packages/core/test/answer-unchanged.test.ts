import { describe, expect, it } from 'bun:test'
import type { Middleware, RequestContext } from '../src/index.js'
import { cors, HttpException, Miia } from '../src/index.js'

// Answers the replaced-answer rules must leave exactly as they were: status, every header and the body. The snapshots
// were recorded with packages/core/src checked out from 5135af2 (`git show 5135af2:<file>` for app/app.ts,
// response.ts, middleware.ts and validation.ts, then `bun test --update-snapshots` on this file), so a difference here
// is a change against that release.

interface Answer {
  status: number
  headers: [string, string][]
  body: string
}

async function answer(res: Response): Promise<Answer> {
  return { status: res.status, headers: [...res.headers], body: await res.text() }
}

const passThrough: Middleware = (_ctx, next) => next()

async function app(
  route: (ctx: RequestContext) => unknown,
  globals: Middleware[] = [],
  setup?: (app: Miia) => void,
): Promise<Miia> {
  const created = new Miia({ logger: false })
  if (globals.length > 0) created.use(...globals)
  created.addRoute('GET', '/r', route)
  setup?.(created)
  await created.init()
  return created
}

async function fetchOnce(created: Miia, path = '/r', init?: RequestInit): Promise<Answer> {
  const res = await answer(await created.fetch(new Request(`http://localhost${path}`, init)))
  await created.destroy()
  return res
}

describe('answers the rules leave as they were', () => {
  for (const [label, globals] of [
    ['no middleware', []],
    ['a global middleware', [passThrough]],
  ] as const) {
    it(`a plain JSON route, ${label}`, async () => {
      expect(await fetchOnce(await app(() => ({ a: 1 }), [...globals]))).toMatchSnapshot()
    })

    it(`the handler's own headers, ETag and Cache-Control, ${label}`, async () => {
      const route = (ctx: RequestContext) => {
        ctx.res.header('X-Custom', 'c').header('ETag', '"v1"').header('Cache-Control', 'public, max-age=600')
        return { a: 1 }
      }
      expect(await fetchOnce(await app(route, [...globals]))).toMatchSnapshot()
    })

    it(`cookies and deleteCookie on success, ${label}`, async () => {
      const route = (ctx: RequestContext) => {
        ctx.res.cookie('sid', 'abc', { httpOnly: true, secure: true, sameSite: 'lax' }).deleteCookie('old')
        return { ok: true }
      }
      expect(await fetchOnce(await app(route, [...globals]))).toMatchSnapshot()
    })

    it(`204, 304 and HEAD on success, ${label}`, async () => {
      const noContent = await app(
        (ctx) => {
          ctx.res.status(204).header('Cache-Control', 'no-cache')
          return { ignored: true }
        },
        [...globals],
      )
      expect(await fetchOnce(noContent)).toMatchSnapshot()
      const notModified = await app(
        (ctx) => {
          ctx.res.status(304).header('ETag', '"v1"').header('Cache-Control', 'public, max-age=60')
        },
        [...globals],
      )
      expect(await fetchOnce(notModified)).toMatchSnapshot()
      const head = await app(
        (ctx) => {
          ctx.res.header('ETag', '"v1"')
          return { a: 1 }
        },
        [...globals],
      )
      expect(await fetchOnce(head, '/r', { method: 'HEAD' })).toMatchSnapshot()
    })

    it(`a returned Response and a returned ctx.res, ${label}`, async () => {
      const response = await app(
        () => new Response('raw', { status: 201, headers: { 'Content-Type': 'text/plain', ETag: '"raw"' } }),
        [...globals],
      )
      expect(await fetchOnce(response)).toMatchSnapshot()
      const builder = await app(
        (ctx) => ctx.res.status(202).header('Cache-Control', 'private').text('built'),
        [...globals],
      )
      expect(await fetchOnce(builder)).toMatchSnapshot()
    })
  }

  it('cors(): a simple request and a preflight', async () => {
    const policy = cors({ origin: 'http://o.test', credentials: true, exposedHeaders: ['X-Id'] })
    expect(
      await fetchOnce(await app(() => ({ a: 1 }), [policy]), '/r', { headers: { Origin: 'http://o.test' } }),
    ).toMatchSnapshot()
    expect(
      await fetchOnce(await app(() => ({ a: 1 }), [policy]), '/r', {
        method: 'OPTIONS',
        headers: { Origin: 'http://o.test', 'Access-Control-Request-Method': 'POST' },
      }),
    ).toMatchSnapshot()
  })

  describe('an error before the route', () => {
    const before: Middleware = async (ctx, next) => {
      ctx.res
        .header('Cache-Control', 'public, max-age=60')
        .header('ETag', '"g"')
        .header('Content-Disposition', 'attachment')
        .cookie('sid', 'abc')
      await next()
    }

    it('a global middleware that throws before next()', async () => {
      const throwing: Middleware = async (ctx) => {
        ctx.res.header('Cache-Control', 'public, max-age=60').header('X-Id', '1')
        throw new HttpException(503, 'down')
      }
      expect(await fetchOnce(await app(() => ({ a: 1 }), [throwing]))).toMatchSnapshot()
    })

    it('an unmatched route, with and without a global middleware', async () => {
      expect(await fetchOnce(await app(() => ({ a: 1 })), '/missing')).toMatchSnapshot()
      expect(await fetchOnce(await app(() => ({ a: 1 }), [before]), '/missing')).toMatchSnapshot()
    })

    it('a 413 by declared length', async () => {
      const created = new Miia({ logger: false, maxBodySize: 4 }).use(before)
      created.addRoute('POST', '/r', () => ({ ok: true }))
      await created.init()
      expect(
        await fetchOnce(created, '/r', { method: 'POST', body: 'too large', headers: { 'Content-Length': '9' } }),
      ).toMatchSnapshot()
    })
  })
})
