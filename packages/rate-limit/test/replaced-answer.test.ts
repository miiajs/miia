import { describe, expect, it } from 'bun:test'
import type { Middleware, RequestContext } from '@miiajs/core'
import { Controller, Get, Module, Use } from '@miiajs/core'
import { TestApp } from '@miiajs/testing'
import { RateLimit, RateLimitGuard, RateLimitModule, rateLimit } from '../src/index.js'

// The rate-limit headers describe the client's budget, not a body: they stay on a 429 the guard throws before the
// handler, and on an error a middleware throws after the handler returned.

const RATE_HEADERS = ['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'ratelimit-policy']

function pick(res: Response, names: string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((name) => [name, res.headers.get(name)]))
}

const requestId: Middleware = async (ctx, next) => {
  ctx.res.header('X-Request-Id', 'r1')
  await next()
}

const throwsAfterNext: Middleware = async (_ctx, next) => {
  await next()
  throw new Error('boom')
}

@Controller('/r')
class RController {
  @Get('/')
  hit(ctx: RequestContext) {
    ctx.res.header('Cache-Control', 'public, max-age=60').header('ETag', '"r"')
    return { ok: true }
  }

  @Get('/tight')
  @RateLimit({ limit: 1, window: '1m' })
  tight(_ctx: RequestContext) {
    return { ok: true }
  }
}

@Module({
  imports: [RateLimitModule.configure({ limit: 1, window: '1m' }, { global: true })],
  controllers: [RController],
})
class GuardModule {}

@Module({ controllers: [RController] })
class PlainModule {}

// Class middleware runs before method guards: its policy is the route's, which the guard's 429 does not keep
@Controller('/p')
@Use(async (ctx, next) => {
  ctx.res.header('Cache-Control', 'public, max-age=600').header('Content-Disposition', 'attachment')
  await next()
})
class PolicyController {
  @Get('/')
  @RateLimit({ limit: 1, window: '1m' })
  hit(_ctx: RequestContext) {
    return { ok: true }
  }
}

@Module({ imports: [RateLimitModule.configure({ limit: 100, window: '1m' })], controllers: [PolicyController] })
class PolicyModule {}

describe('rate limiting: headers on a replaced answer', () => {
  it("the guard's 429 keeps Retry-After and the RateLimit-* headers", async () => {
    const app = await TestApp.create(GuardModule).use(requestId).useGuard(RateLimitGuard).compile()
    for (const path of ['/r/', '/r/tight']) {
      expect((await app.request('GET', path, { ip: '1.1.1.1' })).status).toBe(200)
      const blocked = await app.request('GET', path, { ip: '1.1.1.1' })
      expect(blocked.status).toBe(429)
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
      expect(blocked.headers.get('ratelimit-limit')).toBe('1')
      expect(blocked.headers.get('ratelimit-remaining')).toBe('0')
      expect(blocked.headers.get('x-request-id')).toBe('r1')
      expect(blocked.headers.get('content-type')).toBe('application/json')
    }
    await app.close()
  })

  it('a middleware that catches the 429 and answers with json() keeps Retry-After', async () => {
    const caught: Middleware = async (ctx, next) => {
      try {
        await next()
      } catch {
        ctx.res.status(429).json({ slowDown: true })
      }
    }
    const app = await TestApp.create(GuardModule).use(caught).useGuard(RateLimitGuard).compile()
    await app.request('GET', '/r/', { ip: '2.2.2.2' })
    const blocked = await app.request('GET', '/r/', { ip: '2.2.2.2' })
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect(blocked.headers.get('ratelimit-remaining')).toBe('0')
    expect(await blocked.json()).toEqual({ slowDown: true })
    await app.close()
  })

  it('an error after the handler keeps the RateLimit-* headers and drops what the handler set', async () => {
    const app = await TestApp.create(GuardModule).use(requestId, throwsAfterNext).useGuard(RateLimitGuard).compile()
    const res = await app.request('GET', '/r/', { ip: '3.3.3.3' })
    expect(res.status).toBe(500)
    expect(pick(res, RATE_HEADERS)).toEqual({
      'ratelimit-limit': '1',
      'ratelimit-remaining': '0',
      'ratelimit-reset': res.headers.get('ratelimit-reset'),
      'ratelimit-policy': '1;w=60',
    })
    expect(res.headers.get('ratelimit-reset')).not.toBeNull()
    expect(pick(res, ['cache-control', 'etag', 'x-request-id'])).toEqual({
      'cache-control': null,
      etag: null,
      'x-request-id': 'r1',
    })
    await app.close()
  })

  it("the perimeter middleware's 429 and its headers on an error after the handler", async () => {
    const app = await TestApp.create(PlainModule)
      .use(rateLimit({ limit: 1, window: '1m' }), throwsAfterNext)
      .compile()
    const failed = await app.request('GET', '/r/', { ip: '4.4.4.4' })
    expect(failed.status).toBe(500)
    expect(failed.headers.get('ratelimit-limit')).toBe('1')
    expect(failed.headers.get('cache-control')).toBeNull()
    const blocked = await app.request('GET', '/r/', { ip: '4.4.4.4' })
    expect(blocked.status).toBe(429)
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    await app.close()
  })

  it("the guard's 429 after a route policy: Retry-After and RateLimit-* once each, the policy gone", async () => {
    const app = await TestApp.create(PolicyModule).use(requestId).compile()
    const ok = await app.request('GET', '/p/', { ip: '5.5.5.5' })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('public, max-age=600')
    const blocked = await app.request('GET', '/p/', { ip: '5.5.5.5' })
    expect(blocked.status).toBe(429)
    const entries = [...blocked.headers]
    for (const name of ['retry-after', ...RATE_HEADERS, 'x-request-id']) {
      expect([name, entries.filter(([n]) => n === name).length]).toEqual([name, 1])
    }
    expect(pick(blocked, ['cache-control', 'content-disposition', 'content-type'])).toEqual({
      'cache-control': null,
      'content-disposition': null,
      'content-type': 'application/json',
    })
    await app.close()
  })
})
