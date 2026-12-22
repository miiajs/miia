import { describe, expect, it } from 'bun:test'
import type { Middleware, RequestContext } from '@miiajs/core'
import { Controller, Get, Module } from '@miiajs/core'
import { TestApp } from '@miiajs/testing'
import { SwaggerModule } from '../src/index.js'

// The spec, the initializer and the UI files are written into ctx.res: an error or a late json() a global middleware
// writes after next() goes out without their type, length, validators or the UI's Cache-Control.

@Controller('/users')
class UserController {
  @Get('/')
  list(_ctx: RequestContext) {
    return []
  }
}

@Module({
  imports: [SwaggerModule.configure({ title: 'Test API', version: '1.0.0' })],
  controllers: [UserController],
})
class AppModule {}

const INTERNAL = { statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' }
const STALE = ['content-length', 'content-encoding', 'content-range', 'etag', 'last-modified']
const PATHS = ['/docs/json', '/docs/swagger-initializer.js', '/docs/', '/docs/swagger-ui.css']

function pick(res: Response, names: string[]): Record<string, string | null> {
  return Object.fromEntries(names.map((name) => [name, res.headers.get(name)]))
}

function expectNoneOf(res: Response, names: string[]): void {
  expect(pick(res, names)).toEqual(Object.fromEntries(names.map((name) => [name, null])))
}

const throwsAfterNext: Middleware = async (_ctx, next) => {
  await next()
  throw new Error('boom')
}

describe('SwaggerModule endpoints under a middleware that replaces the answer', () => {
  it('as they go out without one', async () => {
    const app = await TestApp.create(AppModule).compile()
    const ui = await app.request('GET', '/docs/')
    expect(ui.status).toBe(200)
    expect(ui.headers.get('cache-control')).toBe('public, max-age=3600')
    expect(ui.headers.get('etag')).not.toBeNull()
    expect((await app.request('GET', '/docs/json')).headers.get('content-type')).toBe('application/json')
    await app.close()
  })

  it('an error after next(): the JSON error, none of the endpoint headers', async () => {
    const app = await TestApp.create(AppModule)
      .use(async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'r1')
        await next()
      }, throwsAfterNext)
      .compile()
    for (const path of PATHS) {
      const res = await app.request('GET', path)
      expect({ path, status: res.status }).toEqual({ path, status: 500 })
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('x-request-id')).toBe('r1')
      expectNoneOf(res, [...STALE, 'cache-control'])
      expect(await res.json()).toEqual(INTERNAL)
    }
    await app.close()
  })

  it("an error after next(): a middleware's no-store comes back instead of the UI's Cache-Control", async () => {
    const app = await TestApp.create(AppModule)
      .use(async (ctx, next) => {
        ctx.res.header('Cache-Control', 'no-store')
        await next()
      }, throwsAfterNext)
      .compile()
    for (const path of PATHS) {
      const res = await app.request('GET', path)
      expect(res.status).toBe(500)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expectNoneOf(res, STALE)
    }
    await app.close()
  })

  it('a status a middleware set before next() does not go out with the spec or the initializer', async () => {
    const app = await TestApp.create(AppModule)
      .use(async (ctx, next) => {
        ctx.res.status(503)
        await next()
      })
      .compile()
    const spec = await app.request('GET', '/docs/json')
    expect(spec.status).toBe(200)
    expect(spec.headers.get('content-type')).toBe('application/json')
    expect((await spec.json()).info).toEqual({ title: 'Test API', version: '1.0.0' })
    const initializer = await app.request('GET', '/docs/swagger-initializer.js')
    expect(initializer.status).toBe(200)
    expect(initializer.headers.get('content-type')).toBe('application/javascript')
    expect(await initializer.text()).toContain('/docs/json')
    await app.close()
  })

  it('a late status(503).json(): the JSON without the length or validators of the file', async () => {
    const app = await TestApp.create(AppModule)
      .use(async (ctx, next) => {
        await next()
        ctx.res.status(503).json({ down: true })
      })
      .compile()
    for (const path of PATHS) {
      const res = await app.request('GET', path)
      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toBe('application/json')
      expectNoneOf(res, STALE)
      expect(await res.json()).toEqual({ down: true })
    }
    await app.close()
  })
})
