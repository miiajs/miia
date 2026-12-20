import { describe, expect, it } from 'bun:test'
import type { RequestContext } from '@miiajs/core'
import { Controller, Get, Module } from '@miiajs/core'
import { TestApp } from '@miiajs/testing'
import { RateLimit, RateLimitModule, rateLimit } from '../src/index.js'

// A 429 as it went out before the replaced-answer rules: status, every header and the body. The snapshots were
// recorded with packages/core/src checked out from 5135af2 (`git show 5135af2:<file>` for app/app.ts, response.ts,
// middleware.ts and validation.ts, rebuilt, then `bun test --update-snapshots` on this file). RateLimit-Reset and
// Retry-After count the seconds left in the window, so they are checked as numbers and recorded as placeholders.

@Controller('/r')
class RController {
  @Get('/')
  @RateLimit({ limit: 1, window: '1m' })
  hit(_ctx: RequestContext) {
    return { ok: true }
  }
}

@Module({ imports: [RateLimitModule.configure({ limit: 100, window: '1m' })], controllers: [RController] })
class GuardModule {}

@Controller('/p')
class PlainController {
  @Get('/')
  hit(_ctx: RequestContext) {
    return { ok: true }
  }
}

@Module({ controllers: [PlainController] })
class PlainModule {}

const TIMED = new Set(['ratelimit-reset', 'retry-after'])

async function blocked(app: Awaited<ReturnType<ReturnType<typeof TestApp.create>['compile']>>, path: string) {
  await app.request('GET', path, { ip: '9.9.9.9' })
  const res = await app.request('GET', path, { ip: '9.9.9.9' })
  const headers = [...res.headers].map(([name, value]): [string, string] => {
    if (!TIMED.has(name)) return [name, value]
    expect(Number(value)).toBeGreaterThanOrEqual(1)
    return [name, '<seconds>']
  })
  const out = { status: res.status, headers, body: await res.text() }
  await app.close()
  return out
}

describe('rate-limit answers the rules leave as they were', () => {
  it("the guard's 429", async () => {
    expect(await blocked(await TestApp.create(GuardModule).compile(), '/r/')).toMatchSnapshot()
  })

  it("the perimeter middleware's 429", async () => {
    const app = await TestApp.create(PlainModule)
      .use(rateLimit({ limit: 1, window: '1m' }))
      .compile()
    expect(await blocked(app, '/p/')).toMatchSnapshot()
  })
})
