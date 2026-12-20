import type { Middleware, RequestContext } from '../../src/index.js'
import { Miia, NotFoundException } from '../../src/index.js'

// Every way an answer can take the place of the route's, for a cache-policy header the route writes over a value a
// global middleware set before the route. Public API only, so the same matrix runs on any version of core.

export const PATHS = [
  'thrown, no pipeline',
  'thrown, route pipeline',
  'thrown, global pipeline',
  'an error after the handler',
  'a global catcher after a throw',
  'a route catcher after a throw',
  'a late status(503) after the handler',
  'a late status(503).json() after the handler',
] as const
export type Path = (typeof PATHS)[number]

/** A zero lifetime next to a positive one, and a zero one on its own. */
const MIXED = [
  'max-age=0, s-maxage=3600',
  's-maxage=0, max-age=3600',
  'max-age=0, stale-if-error=86400',
  'max-age=0, stale-while-revalidate=60',
  'max-age=0, s-maxage=0',
]

const PAST = 'Thu, 01 Jan 1970 00:00:00 GMT'
const FUTURE = 'Fri, 01 Jan 2100 00:00:00 GMT'

/** Per header: the values before the route and the values the route writes, null for none. */
export const VALUES: Record<string, { before: (string | null)[]; route: (string | null)[] }> = {
  'cache-control': {
    before: [
      null,
      'no-store',
      'private',
      'no-cache',
      'max-age=0',
      'public, max-age=3600',
      'public, s-maxage=600',
      ...MIXED,
    ],
    route: [
      null,
      'no-store',
      'private',
      'no-cache',
      'max-age=0',
      'public, max-age=3600',
      'public, s-maxage=600',
      'public, max-age=31536000, immutable',
      ...MIXED,
    ],
  },
  expires: { before: [null, PAST, FUTURE], route: [null, PAST, FUTURE] },
  'cdn-cache-control': {
    before: [null, 'no-store', 'max-age=3600'],
    route: [null, 'no-store', 'max-age=0', 'max-age=86400'],
  },
  'surrogate-control': {
    before: [null, 'no-store', 'max-age=3600'],
    route: [null, 'no-store', 'max-age=0', 'max-age=86400'],
  },
}

/** No middleware runs before the route without a global pipeline. */
export function applies(path: Path, before: string | null): boolean {
  return before === null || path !== 'thrown, no pipeline'
}

export function key(header: string, path: Path, before: string | null, route: string | null): string {
  return `${header} | ${path} | ${before ?? '-'} | ${route ?? '-'}`
}

function catcher(): Middleware {
  return async (ctx, next) => {
    try {
      await next()
    } catch {
      ctx.res.status(503).json({ caught: true })
    }
  }
}

/** The value of `header` on the answer that goes out instead of the route's. */
export async function answer(
  path: Path,
  header: string,
  before: string | null,
  route: string | null,
): Promise<string | null> {
  const throwing = path.startsWith('thrown') || path.includes('after a throw')
  const handler = (ctx: RequestContext) => {
    if (route !== null) ctx.res.header(header, route)
    if (throwing) throw new NotFoundException()
    ctx.res.body(new TextEncoder().encode('ok'))
  }
  const globals: Middleware[] = []
  if (before !== null) {
    globals.push(async (ctx, next) => {
      ctx.res.header(header, before)
      await next()
    })
  }
  if (path === 'thrown, global pipeline') globals.push((_ctx, next) => next())
  if (path === 'an error after the handler') {
    globals.push(async (_ctx, next) => {
      await next()
      throw new Error('boom')
    })
  }
  if (path === 'a global catcher after a throw') globals.push(catcher())
  if (path === 'a late status(503) after the handler') {
    globals.push(async (ctx, next) => {
      await next()
      ctx.res.status(503)
    })
  }
  if (path === 'a late status(503).json() after the handler') {
    globals.push(async (ctx, next) => {
      await next()
      ctx.res.status(503).json({ down: true })
    })
  }
  const middlewares =
    path === 'thrown, route pipeline'
      ? [(_ctx: RequestContext, next: () => Promise<void>) => next()]
      : path === 'a route catcher after a throw'
        ? [catcher()]
        : undefined

  const app = new Miia({ logger: false })
  if (globals.length > 0) app.use(...globals)
  app.addRoute('GET', '/f', handler, middlewares ? { middlewares } : {})
  await app.init()
  const res = await app.fetch(new Request('http://localhost/f'))
  await app.destroy()
  return res.headers.get(header)
}
