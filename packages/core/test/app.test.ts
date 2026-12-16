import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { CanActivate, ListenInfo, Middleware, RequestContext, ResponseClass, ZodLike } from '../src/index.js'
import {
  BadRequestException,
  Controller,
  cors,
  createToken,
  ForbiddenException,
  Get,
  HttpException,
  inject,
  Injectable,
  Miia,
  Module,
  NotFoundException,
  Post,
  ResponseBuilder,
  SkipGuard,
  Status,
  UnauthorizedException,
  Use,
  UseGuard,
  GUARD_FACTORY,
} from '../src/index.js'
import { Container } from '../src/di-container.js'
import { assertWritableHeaders } from '../src/app/app.js'
import { headersOf } from '../src/response.js'

// Helper to make requests to the app
async function request(
  app: Miia,
  method: string,
  path: string,
  options: { body?: any; headers?: Record<string, string> } = {},
) {
  const init: RequestInit = { method, headers: options.headers }
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body)
    init.headers = {
      'Content-Type': 'application/json',
      ...options.headers,
    }
  }
  const req = new Request(`http://localhost${path}`, init)
  return app.fetch(req)
}

/** A finite body read through `pull()`, which tells whether it was cancelled. */
function trackedBody(text: string): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(text))
      else controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, cancelled: () => cancelled }
}

describe('Miia Application', () => {
  describe('basic routing', () => {
    it('should handle a simple GET route', async () => {
      @Controller('/hello')
      class HelloController {
        @Get('/')
        greet(_ctx: RequestContext) {
          return { message: 'Hello, World!' }
        }
      }

      @Module({ controllers: [HelloController] })
      class AppModule {}

      const app = new Miia().register(AppModule)
      const res = await request(app, 'GET', '/hello/')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ message: 'Hello, World!' })
    })

    it('should return 404 for unknown route', async () => {
      @Module({ controllers: [] })
      class EmptyModule {}

      const app = new Miia().register(EmptyModule)
      const res = await request(app, 'GET', '/nonexistent')
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ statusCode: 404, error: 'Not Found', message: 'Cannot GET /nonexistent' })
    })

    it('should extract params from URL', async () => {
      @Controller('/users')
      class UserCtrl {
        @Get('/:id')
        getUser(ctx: RequestContext) {
          return { id: ctx.params.id }
        }
      }

      @Module({ controllers: [UserCtrl] })
      class M {}

      const app = new Miia().register(M)
      const res = await request(app, 'GET', '/users/42')
      expect(await res.json()).toEqual({ id: '42' })
    })

    it('should extract query params', async () => {
      @Controller('/search')
      class SearchCtrl {
        @Get('/')
        search(ctx: RequestContext) {
          return { q: ctx.query.q, page: ctx.query.page }
        }
      }

      @Module({ controllers: [SearchCtrl] })
      class M {}

      const app = new Miia().register(M)
      const res = await request(app, 'GET', '/search/?q=test&page=2')
      expect(await res.json()).toEqual({ q: 'test', page: '2' })
    })
  })

  describe('module system', () => {
    it('should support nested module imports with prefixes', async () => {
      @Controller('/items')
      class ItemCtrl {
        @Get('/')
        list(_ctx: RequestContext) {
          return [{ id: 1 }]
        }
      }

      @Module({ controllers: [ItemCtrl], prefix: '/v1' })
      class ItemModule {}

      @Module({ imports: [ItemModule], prefix: '/api' })
      class AppModule {}

      const app = new Miia().register(AppModule)
      const res = await request(app, 'GET', '/api/v1/items/')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual([{ id: 1 }])
    })

    it('should register providers via factory', async () => {
      const MY_TOKEN = createToken<string>('MY_TOKEN')

      @Controller('/test')
      class TestCtrl {
        private val = inject(MY_TOKEN)

        @Get('/')
        handler(_ctx: RequestContext) {
          return { value: this.val }
        }
      }

      @Module({
        controllers: [TestCtrl],
        providers: [{ token: MY_TOKEN, factory: () => 'hello-factory' }],
      })
      class M {}

      const app = new Miia().register(M)
      const res = await request(app, 'GET', '/test/')
      expect(await res.json()).toEqual({ value: 'hello-factory' })
    })
  })

  describe('middleware', () => {
    it('should execute global middleware', async () => {
      const order: string[] = []

      const trackingMw: Middleware = async (_ctx, next) => {
        order.push('global')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(_ctx: RequestContext) {
          order.push('handler')
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia().use(trackingMw).register(M)
      await request(app, 'GET', '/')
      expect(order).toEqual(['global', 'handler'])
    })
  })

  describe('@Status decorator', () => {
    it('should set custom response status', async () => {
      @Controller('/items')
      class Ctrl {
        @Post('/')
        @Status(201)
        create(_ctx: RequestContext) {
          return { id: 1 }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia().register(M)
      const res = await request(app, 'POST', '/items/')
      expect(res.status).toBe(201)
      expect(await res.json()).toEqual({ id: 1 })
    })
  })

  describe('error handling', () => {
    it('should catch HttpException and return proper JSON', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/fail')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('Resource not found')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia().register(M)
      const res = await request(app, 'GET', '/fail')
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ statusCode: 404, error: 'Not Found', message: 'Resource not found' })
    })

    it('should handle unknown errors as 500', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/boom')
        handler(_ctx: RequestContext) {
          throw new Error('unexpected')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia().register(M)
      const res = await request(app, 'GET', '/boom')
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
    })

    it('answers 500 for a header value node:http and Deno cannot write', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(ctx: RequestContext) {
          ctx.res.header('x-file', 'a\x7fb')
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/file')
      expect(res.status).toBe(500)
      expect(res.headers.get('x-file')).toBeNull()
      expect(await res.json()).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
    })

    it('answers 500 for an HttpException whose status is not a response status', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/low')
        low(_ctx: RequestContext) {
          throw new HttpException(99, 'x')
        }

        @Get('/nan')
        nan(_ctx: RequestContext) {
          throw new HttpException(Number.NaN, 'x')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      for (const path of ['/low', '/nan']) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(500)
        expect(await res.json()).toEqual({
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'Internal Server Error',
        })
      }
    })

    it('cancels a stream set on ctx.res before the error, and answers the error as without it', async () => {
      const bodies: Record<string, ReturnType<typeof trackedBody>> = {}

      @Controller('/')
      class Ctrl {
        @Get('/bare')
        bare(ctx: RequestContext) {
          bodies.bare = trackedBody('x')
          ctx.res.stream(bodies.bare.stream)
          throw new BadRequestException('late')
        }

        @Get('/headed')
        headed(ctx: RequestContext) {
          bodies.headed = trackedBody('x')
          ctx.res.header('X-Request-Id', 'req-1').stream(bodies.headed.stream)
          throw new BadRequestException('late')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      for (const path of ['bare', 'headed']) {
        const res = await request(app, 'GET', `/${path}`)
        expect(res.status).toBe(400)
        expect(res.headers.get('content-type')).toBe('application/json')
        expect(res.headers.get('x-request-id')).toBe(path === 'headed' ? 'req-1' : null)
        expect(await res.json()).toEqual({ statusCode: 400, error: 'Bad Request', message: 'late' })
        expect(bodies[path].cancelled()).toBe(true)
      }
    })

    it('cancels a stream set on ctx.res when a catching middleware answers with json()', async () => {
      let body: ReturnType<typeof trackedBody> | undefined
      const errorHandler: Middleware = async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.status(503).json({ error: 'Unavailable' })
        }
      }

      @Controller('/')
      class Ctrl {
        @Get('/events')
        handler(ctx: RequestContext) {
          body = trackedBody('data: 1\n\n')
          ctx.res.header('Content-Type', 'text/event-stream').stream(body.stream)
          throw new Error('upstream gone')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(errorHandler)
      const res = await request(app, 'GET', '/events')
      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(await res.json()).toEqual({ error: 'Unavailable' })
      expect(body?.cancelled()).toBe(true)
    })
  })

  describe('error response headers', () => {
    // Global middleware is composed into a pre-route pipeline that wraps the
    // entire dispatch (including router.match). NotFoundException bubbles up
    // through the onion, so CORS headers set by global middleware DO appear on
    // 404 responses. This is the key correctness property of pre-route globals.
    it('preserves global middleware headers on unmatched route', async () => {
      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(cors({ origin: '*' }))
      const res = await request(app, 'GET', '/nope', { headers: { Origin: 'https://example.com' } })
      expect(res.status).toBe(404)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
    })

    it('preserves middleware header through HttpException', async () => {
      const addRequestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'abc-123')
        await next()
      }

      @Controller('/')
      @Use(addRequestId)
      class Ctrl {
        @Get('/denied')
        handler(_ctx: RequestContext) {
          throw new UnauthorizedException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/denied')
      expect(res.status).toBe(401)
      expect(res.headers.get('x-request-id')).toBe('abc-123')
    })

    it('preserves middleware header through unhandled error', async () => {
      const addRequestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'abc-123')
        await next()
      }

      @Controller('/')
      @Use(addRequestId)
      class Ctrl {
        @Get('/kaboom')
        handler(_ctx: RequestContext) {
          throw new Error('kaboom')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/kaboom')
      expect(res.status).toBe(500)
      expect(res.headers.get('x-request-id')).toBe('abc-123')
      expect(await res.json()).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
    })

    it('preserves headers when the async pipeline rejects', async () => {
      const addRequestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'async-1')
        await next()
      }

      @Controller('/')
      @Use(addRequestId)
      class Ctrl {
        @Get('/async-fail')
        async handler(_ctx: RequestContext) {
          return Promise.reject(new NotFoundException('gone'))
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/async-fail')
      expect(res.status).toBe(404)
      expect(res.headers.get('x-request-id')).toBe('async-1')
    })

    it('does not leak a stale middleware-set Content-Length into the error response', async () => {
      const setStaleLength: Middleware = async (ctx, next) => {
        ctx.res.header('Content-Length', '999')
        await next()
      }

      @Controller('/')
      @Use(setStaleLength)
      class Ctrl {
        @Get('/fail')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/fail')
      expect(res.status).toBe(404)
      expect(res.headers.get('content-length')).not.toBe('999')
      expect(await res.json()).toEqual({ statusCode: 404, error: 'Not Found', message: 'nope' })
    })

    it('strips a stale middleware-set Content-Encoding from the error response', async () => {
      const setStaleEncoding: Middleware = async (ctx, next) => {
        ctx.res.header('Content-Encoding', 'gzip')
        await next()
      }

      @Controller('/')
      @Use(setStaleEncoding)
      class Ctrl {
        @Get('/fail')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/fail')
      expect(res.headers.get('content-encoding')).toBeNull()
    })

    it('returns empty body for HEAD on matched route that throws', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/boom')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'HEAD', '/boom')
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('')
    })

    it('returns empty body for HEAD on unmatched route', async () => {
      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'HEAD', '/definitely-nope')
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('')
    })

    it('forces Content-Type to application/json even when middleware set text/html', async () => {
      const setHtml: Middleware = async (ctx, next) => {
        ctx.res.header('Content-Type', 'text/html')
        await next()
      }

      @Controller('/')
      @Use(setHtml)
      class Ctrl {
        @Get('/fail')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/fail')
      expect(res.headers.get('content-type')).toBe('application/json')
    })

    it('preserves CORS headers on thrown ForbiddenException (main fix scenario)', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/forbidden')
        handler(_ctx: RequestContext) {
          throw new ForbiddenException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(cors({ origin: '*' }))
      const res = await request(app, 'GET', '/forbidden', { headers: { Origin: 'https://example.com' } })
      expect(res.status).toBe(403)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
    })

    it('preserves Set-Cookie from middleware on error response', async () => {
      const setCookie: Middleware = async (ctx, next) => {
        ctx.res.header('Set-Cookie', 'sid=xyz')
        await next()
      }

      @Controller('/')
      @Use(setCookie)
      class Ctrl {
        @Get('/fail')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('nope')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/fail')
      expect(res.headers.getSetCookie()).toContain('sid=xyz')
    })

    it('preserves global middleware headers on the 500 for an unwritable header value', async () => {
      const requestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'req-7')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(ctx: RequestContext) {
          ctx.res.header('x-file', 'a\x7fb')
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(requestId)
      const res = await request(app, 'GET', '/file')
      expect(res.status).toBe(500)
      expect(res.headers.get('x-request-id')).toBe('req-7')
      expect(res.headers.get('x-file')).toBeNull()
      expect(await res.json()).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
    })

    it('preserves middleware headers on the 500 for an HttpException without a response status', async () => {
      const requestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'req-8')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/low')
        low(_ctx: RequestContext) {
          throw new HttpException(99, 'x')
        }

        @Get('/nan')
        nan(_ctx: RequestContext) {
          throw new HttpException(Number.NaN, 'x')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(requestId)
      for (const path of ['/low', '/nan']) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(500)
        expect(res.headers.get('x-request-id')).toBe('req-8')
        expect(((await res.json()) as { statusCode: number }).statusCode).toBe(500)
      }
    })
  })

  describe('pre-route global middleware', () => {
    it('observes 404 responses in middleware (requestLogger scenario)', async () => {
      const observed: { status?: number; error?: unknown }[] = []
      const requestLogger: Middleware = async (ctx, next) => {
        try {
          await next()
          observed.push({ status: ctx.res.getStatus() })
        } catch (err) {
          observed.push({ error: err })
          throw err
        }
      }

      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(requestLogger)
      const res = await request(app, 'GET', '/missing')
      expect(res.status).toBe(404)
      expect(observed).toHaveLength(1)
      expect(observed[0].error).toBeInstanceOf(NotFoundException)
    })

    it('injects X-Request-Id header on 404 via global middleware', async () => {
      const requestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'req-42')
        await next()
      }

      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(requestId)
      const res = await request(app, 'GET', '/nowhere')
      expect(res.status).toBe(404)
      expect(res.headers.get('x-request-id')).toBe('req-42')
    })

    it('middleware can catch and transform NotFoundException', async () => {
      const catchAll: Middleware = async (ctx, next) => {
        try {
          await next()
        } catch (err) {
          if (err instanceof NotFoundException) {
            ctx.res.status(404).json({ custom: true, message: err.message })
            return
          }
          throw err
        }
      }

      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(catchAll)
      const res = await request(app, 'GET', '/nothing')
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ custom: true, message: 'Cannot GET /nothing' })
    })

    it('the 404 a middleware catches has a string stack starting with its message', async () => {
      let stack: unknown
      const observe: Middleware = async (_ctx, next) => {
        try {
          await next()
        } catch (err) {
          stack = (err as Error).stack
          throw err
        }
      }

      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(observe)
      const res = await request(app, 'GET', '/gone')
      expect(res.status).toBe(404)
      expect(typeof stack).toBe('string')
      expect((stack as string).split('\n')[0]).toBe('NotFoundException: Cannot GET /gone')
    })

    it('onion order: global outer → per-route inner → handler', async () => {
      const trace: string[] = []
      const globalMw: Middleware = async (_ctx, next) => {
        trace.push('global-before')
        await next()
        trace.push('global-after')
      }
      const routeMw: Middleware = async (_ctx, next) => {
        trace.push('route-before')
        await next()
        trace.push('route-after')
      }

      @Controller('/')
      @Use(routeMw)
      class Ctrl {
        @Get('/ping')
        handler(_ctx: RequestContext) {
          trace.push('handler')
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(globalMw)
      const res = await request(app, 'GET', '/ping')
      expect(res.status).toBe(200)
      expect(trace).toEqual(['global-before', 'route-before', 'handler', 'route-after', 'global-after'])
    })

    it('sync fast path preserved when no global middleware is registered', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/fast')
        handler(_ctx: RequestContext) {
          return { fast: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/fast')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ fast: true })
      expect((app as any).compiledGlobalPipeline).toBeUndefined()
    })

    it('global guards are NOT invoked on 404 (spy never called, returns 404 not 403)', async () => {
      let canActivateCalls = 0

      class GlobalAuth implements CanActivate {
        canActivate(_ctx: RequestContext): boolean {
          canActivateCalls++
          return false
        }
      }

      @Module({ controllers: [] })
      class M {}

      const app = new Miia({ logger: false }).register(M).useGuard(GlobalAuth)
      const res = await request(app, 'GET', '/unknown')
      expect(res.status).toBe(404)
      expect(canActivateCalls).toBe(0)
    })

    it('global guards still run on matched routes', async () => {
      let canActivateCalls = 0

      class GlobalAuth implements CanActivate {
        canActivate(_ctx: RequestContext): boolean {
          canActivateCalls++
          return true
        }
      }

      @Controller('/')
      class Ctrl {
        @Get('/ok')
        handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).useGuard(GlobalAuth)
      const res = await request(app, 'GET', '/ok')
      expect(res.status).toBe(200)
      expect(canActivateCalls).toBe(1)
    })

    it('errors from handler bubble through both route and global pipelines', async () => {
      let globalSaw: unknown
      let routeSaw: unknown

      const globalMw: Middleware = async (_ctx, next) => {
        try {
          await next()
        } catch (err) {
          globalSaw = err
          throw err
        }
      }
      const routeMw: Middleware = async (_ctx, next) => {
        try {
          await next()
        } catch (err) {
          routeSaw = err
          throw err
        }
      }

      @Controller('/')
      @Use(routeMw)
      class Ctrl {
        @Get('/boom')
        handler(_ctx: RequestContext) {
          throw new NotFoundException('handler-boom')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(globalMw)
      const res = await request(app, 'GET', '/boom')
      expect(res.status).toBe(404)
      expect(routeSaw).toBeInstanceOf(NotFoundException)
      expect(globalSaw).toBeInstanceOf(NotFoundException)
    })

    it('header set in global middleware survives handler 500', async () => {
      const addRequestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'glob-1')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/kaboom')
        handler(_ctx: RequestContext) {
          throw new Error('kaboom')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(addRequestId)
      const res = await request(app, 'GET', '/kaboom')
      expect(res.status).toBe(500)
      expect(res.headers.get('x-request-id')).toBe('glob-1')
    })

    it('@SkipGuard filters global guards too (gap fix)', async () => {
      let canActivateCalls = 0

      class GlobalAuth implements CanActivate {
        canActivate(_ctx: RequestContext): boolean {
          canActivateCalls++
          return false
        }
      }

      @Controller('/public')
      class PublicCtrl {
        @Get('/open')
        @SkipGuard(GlobalAuth)
        handler(_ctx: RequestContext) {
          return { open: true }
        }
      }

      @Controller('/private')
      class PrivateCtrl {
        @Get('/data')
        handler(_ctx: RequestContext) {
          return { secret: 42 }
        }
      }

      @Module({ controllers: [PublicCtrl, PrivateCtrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).useGuard(GlobalAuth)

      const open = await request(app, 'GET', '/public/open')
      expect(open.status).toBe(200)
      expect(await open.json()).toEqual({ open: true })
      expect(canActivateCalls).toBe(0)

      const locked = await request(app, 'GET', '/private/data')
      expect(locked.status).toBe(403)
      expect(canActivateCalls).toBe(1)
    })

    it('Koa-style early termination: middleware does not call next()', async () => {
      let matchCalls = 0
      const authLike: Middleware = async (ctx, _next) => {
        ctx.res.status(401).json({ error: 'unauth' })
      }

      @Controller('/')
      class Ctrl {
        @Get('/protected')
        handler(_ctx: RequestContext) {
          matchCalls++
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(authLike)
      const res = await request(app, 'GET', '/protected')
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauth' })
      expect(matchCalls).toBe(0)
    })

    it('CORS header merges with JSON response (_modified fast-path invariant)', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/data')
        handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(cors({ origin: '*' }))
      const res = await request(app, 'GET', '/data', { headers: { Origin: 'https://example.com' } })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(await res.json()).toEqual({ ok: true })
    })

    it('ctx.params is {} in global middleware before next(), populated after for matched routes', async () => {
      let paramsBeforeNext: Record<string, string> | undefined
      let paramsAfterNext: Record<string, string> | undefined

      const paramsInspector: Middleware = async (ctx, next) => {
        paramsBeforeNext = { ...ctx.params }
        await next()
        paramsAfterNext = { ...ctx.params }
      }

      @Controller('/users')
      class Ctrl {
        @Get('/:id')
        handler(ctx: RequestContext) {
          return { id: ctx.params.id }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(paramsInspector)
      const res = await request(app, 'GET', '/users/42')
      expect(res.status).toBe(200)
      expect(paramsBeforeNext).toEqual({})
      expect(paramsAfterNext).toEqual({ id: '42' })
    })
  })

  describe('HEAD requests', () => {
    it('should return headers without body for HEAD via GET fallback', async () => {
      @Controller('/items')
      class Ctrl {
        @Get('/')
        list(_ctx: RequestContext) {
          return [{ id: 1 }, { id: 2 }]
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'HEAD', '/items/')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(await res.text()).toBe('')
    })

    it('cancels a stream set on ctx.res, answering with the status and headers a GET gets', async () => {
      const bodies: ReturnType<typeof trackedBody>[] = []

      @Controller('/')
      class Ctrl {
        @Get('/events')
        handler(ctx: RequestContext) {
          const body = trackedBody('data: 1\n\n')
          bodies.push(body)
          ctx.res.status(202).header('Content-Type', 'text/event-stream').stream(body.stream)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const get = await request(app, 'GET', '/events')
      expect(await get.text()).toBe('data: 1\n\n')
      expect(bodies[0].cancelled()).toBe(false)

      const head = await request(app, 'HEAD', '/events')
      expect(head.status).toBe(202)
      expect([...head.headers]).toEqual([...get.headers])
      expect(await head.text()).toBe('')
      expect(bodies[1].cancelled()).toBe(true)
    })

    it('cancels the body of a returned Response, keeping its headers', async () => {
      let body: ReturnType<typeof trackedBody> | undefined

      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(_ctx: RequestContext) {
          body = trackedBody('abc')
          return new Response(body.stream, { headers: { 'Content-Type': 'text/plain', 'X-Custom': 'yes' } })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'HEAD', '/file')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/plain')
      expect(res.headers.get('x-custom')).toBe('yes')
      expect(await res.text()).toBe('')
      expect(body?.cancelled()).toBe(true)
    })
  })

  describe('native Response return', () => {
    it('should pass through handler-returned Response', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/custom')
        handler(_ctx: RequestContext) {
          return new Response('raw body', {
            status: 201,
            headers: { 'X-Custom': 'yes' },
          })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/custom')
      expect(res.status).toBe(201)
      expect(res.headers.get('X-Custom')).toBe('yes')
      expect(await res.text()).toBe('raw body')
    })

    it('cancels the body of a returned Response when a global middleware throws after it', async () => {
      let body: ReturnType<typeof trackedBody> | undefined
      const late: Middleware = async (_ctx, next) => {
        await next()
        throw new Error('late')
      }

      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(_ctx: RequestContext) {
          body = trackedBody('abc')
          return new Response(body.stream)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(late)
      const res = await request(app, 'GET', '/file')
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal Server Error',
      })
      expect(body?.cancelled()).toBe(true)
    })

    it('cancels the body of a returned Response when a route middleware throws after it', async () => {
      const bodies: ReturnType<typeof trackedBody>[] = []
      const late: Middleware = async (_ctx, next) => {
        await next()
        throw new Error('late')
      }
      const passThrough: Middleware = (_ctx, next) => next()

      @Controller('/')
      class Ctrl {
        @Get('/file')
        @Use(late)
        handler(_ctx: RequestContext) {
          const body = trackedBody('abc')
          bodies.push(body)
          return new Response(body.stream)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      for (const app of [
        new Miia({ logger: false }).register(M),
        new Miia({ logger: false }).register(M).use(passThrough),
      ]) {
        const res = await request(app, 'GET', '/file')
        expect(res.status).toBe(500)
        expect(bodies.at(-1)?.cancelled()).toBe(true)
      }
      expect(bodies.length).toBe(2)
    })

    // The way out of respond() that Deno's header check of a returned Response takes; on Bun the end of the request
    // scope can throw there too, when the onDestroy() lookup of a request-scoped instance does
    it('cancels the body of a returned Response when respond() throws, with and without global middleware', async () => {
      const bodies: ReturnType<typeof trackedBody>[] = []

      @Injectable({ scope: 'request' })
      class Fragile {
        get onDestroy(): never {
          throw new Error('no hook')
        }
      }

      @Controller('/')
      class Ctrl {
        @Get('/sync')
        sync(ctx: RequestContext) {
          ctx.resolve(Fragile)
          const body = trackedBody('abc')
          bodies.push(body)
          return new Response(body.stream)
        }

        @Get('/async')
        async later(ctx: RequestContext) {
          await null
          return this.sync(ctx)
        }
      }

      @Module({ controllers: [Ctrl], providers: [Fragile] })
      class M {}

      const passThrough: Middleware = (_ctx, next) => next()
      for (const app of [
        new Miia({ logger: false }).register(M),
        new Miia({ logger: false }).register(M).use(passThrough),
      ]) {
        for (const path of ['/sync', '/async']) {
          const res = await request(app, 'GET', path)
          expect(res.status).toBe(500)
          expect(bodies.at(-1)?.cancelled()).toBe(true)
        }
      }
      expect(bodies.length).toBe(4)
    })
  })

  describe('a response written after the handler returned', () => {
    const passThrough: Middleware = (_ctx, next) => next()
    const teapot: Middleware = async (ctx, next) => {
      await next()
      ctx.res.status(418).text('teapot')
    }

    it('a middleware that catches an error thrown after the handler returned a Response answers with what it wrote', async () => {
      const bodies: ReturnType<typeof trackedBody>[] = []
      const catcher: Middleware = async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.status(503).json({ caught: true })
        }
      }
      const thrower: Middleware = async (_ctx, next) => {
        await next()
        throw new Error('late')
      }

      @Controller('/')
      class Ctrl {
        @Get('/sync')
        sync(_ctx: RequestContext) {
          const body = trackedBody('handler')
          bodies.push(body)
          return new Response(body.stream)
        }

        @Get('/async')
        async later(ctx: RequestContext) {
          await null
          return this.sync(ctx)
        }

        @Get('/route')
        @Use(thrower)
        route(ctx: RequestContext) {
          return this.sync(ctx)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const globalThrower = new Miia({ logger: false }).register(M).use(catcher, thrower)
      const routeThrower = new Miia({ logger: false }).register(M).use(catcher)
      for (const [app, path] of [
        [globalThrower, '/sync'],
        [globalThrower, '/async'],
        [routeThrower, '/route'],
      ] as const) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(503)
        expect(await res.json()).toEqual({ caught: true })
        expect(bodies.at(-1)?.cancelled()).toBe(true)
      }
      expect(bodies.length).toBe(3)
    })

    it('a body a middleware writes after the handler returned a Response replaces it, in either layer', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/sync')
        sync(_ctx: RequestContext) {
          return new Response('handler')
        }

        @Get('/async')
        async later(_ctx: RequestContext) {
          await null
          return new Response('handler')
        }

        @Get('/passing')
        @Use(passThrough)
        passing(_ctx: RequestContext) {
          return new Response('handler')
        }

        @Get('/route')
        @Use(teapot)
        route(_ctx: RequestContext) {
          return new Response('handler')
        }

        @Get('/route-async')
        @Use(teapot)
        async routeLater(_ctx: RequestContext) {
          await null
          return new Response('handler')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const globalWrite = new Miia({ logger: false }).register(M).use(teapot)
      const routeWrite = new Miia({ logger: false }).register(M)
      const routeWriteUnderGlobal = new Miia({ logger: false }).register(M).use(passThrough)
      for (const [app, path] of [
        [globalWrite, '/sync'],
        [globalWrite, '/async'],
        [globalWrite, '/passing'],
        [routeWrite, '/route'],
        [routeWrite, '/route-async'],
        [routeWriteUnderGlobal, '/route'],
        [routeWriteUnderGlobal, '/route-async'],
      ] as const) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(418)
        expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
        expect(await res.text()).toBe('teapot')
      }
    })

    it('cancels the body of the Response a late write replaced', async () => {
      let body: ReturnType<typeof trackedBody> | undefined

      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(_ctx: RequestContext) {
          body = trackedBody('abc')
          return new Response(body.stream)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(teapot)
      const res = await request(app, 'GET', '/file')
      expect(await res.text()).toBe('teapot')
      expect(body?.cancelled()).toBe(true)
    })

    it('a redirect a middleware writes after the handler returned a Response replaces it, with no body', async () => {
      const bodies: ReturnType<typeof trackedBody>[] = []
      const toLogin: Middleware = async (ctx, next) => {
        await next()
        ctx.res.redirect('/login')
      }

      @Controller('/')
      class Ctrl {
        @Get('/plain')
        plain(_ctx: RequestContext) {
          const body = trackedBody('handler')
          bodies.push(body)
          return new Response(body.stream, { headers: { 'Content-Type': 'text/plain' } })
        }

        @Get('/own')
        own(ctx: RequestContext) {
          ctx.res.json({ own: 1 })
          return this.plain(ctx)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(toLogin)
      for (const path of ['/plain', '/own']) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(302)
        expect(res.headers.get('location')).toBe('/login')
        expect(res.headers.get('content-type')).toBeNull()
        expect(await res.text()).toBe('')
        expect(bodies.at(-1)?.cancelled()).toBe(true)
      }
    })

    it('a late write replaces a returned ctx.res.build() over a stream, which it cancels', async () => {
      const bodies: ReturnType<typeof trackedBody>[] = []
      const lateJson: Middleware = async (ctx, next) => {
        await next()
        ctx.res.json({ late: true })
      }
      const lateRedirect: Middleware = async (ctx, next) => {
        await next()
        ctx.res.redirect('/login')
      }

      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(ctx: RequestContext) {
          const body = trackedBody('stream')
          bodies.push(body)
          ctx.res.stream(body.stream)
          return ctx.res.build()
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const json = await request(new Miia({ logger: false }).register(M).use(lateJson), 'GET', '/')
      expect(json.status).toBe(200)
      expect(await json.json()).toEqual({ late: true })
      expect(bodies[0].cancelled()).toBe(true)

      const redirect = await request(new Miia({ logger: false }).register(M).use(lateRedirect), 'GET', '/')
      expect(redirect.status).toBe(302)
      expect(redirect.headers.get('location')).toBe('/login')
      expect(await redirect.text()).toBe('')
      expect(bodies[1].cancelled()).toBe(true)
    })

    it('keeps the stream of a returned ctx.res.build() that a late stream() sets again', async () => {
      const body = trackedBody('whole')
      const again: Middleware = async (ctx, next) => {
        await next()
        ctx.res.status(206).stream(body.stream)
      }

      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(ctx: RequestContext) {
          ctx.res.stream(body.stream)
          return ctx.res.build()
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const res = await request(new Miia({ logger: false }).register(M).use(again), 'GET', '/')
      expect(res.status).toBe(206)
      expect(await res.text()).toBe('whole')
      expect(body.cancelled()).toBe(false)
    })

    it('HEAD: the late write gives the status and headers, without a body', async () => {
      let body: ReturnType<typeof trackedBody> | undefined

      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(_ctx: RequestContext) {
          body = trackedBody('abc')
          return new Response(body.stream, { headers: { 'X-Handler': 'yes' } })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(teapot)
      const res = await request(app, 'HEAD', '/file')
      expect(res.status).toBe(418)
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(res.headers.get('x-handler')).toBeNull()
      expect(await res.text()).toBe('')
      expect(body?.cancelled()).toBe(true)
    })

    it('status, headers and cookies written after the handler returned do not replace its Response', async () => {
      const decorate: Middleware = async (ctx, next) => {
        await next()
        ctx.res.status(418).header('X-Late', '1').cookie('late', '1')
      }

      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(_ctx: RequestContext) {
          return new Response('handler', { status: 201 })
        }

        @Get('/route')
        @Use(decorate)
        route(_ctx: RequestContext) {
          return new Response('handler', { status: 201 })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      for (const [app, path] of [
        [new Miia({ logger: false }).register(M).use(decorate), '/'],
        [new Miia({ logger: false }).register(M), '/route'],
      ] as const) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(201)
        expect(res.headers.get('x-late')).toBeNull()
        expect(res.headers.get('set-cookie')).toBeNull()
        expect(await res.text()).toBe('handler')
      }
    })

    it('a returned Response wins over what the handler or a middleware wrote to ctx.res before it returned', async () => {
      const early: Middleware = async (ctx, next) => {
        ctx.res.text('early')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/own')
        own(ctx: RequestContext) {
          ctx.res.json({ own: 1 })
          return new Response('handler')
        }

        @Get('/early')
        @Use(early)
        early(_ctx: RequestContext) {
          return new Response('handler')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      for (const app of [
        new Miia({ logger: false }).register(M),
        new Miia({ logger: false }).register(M).use(passThrough),
        new Miia({ logger: false }).register(M).use(early),
      ]) {
        for (const path of ['/own', '/early']) {
          const res = await request(app, 'GET', path)
          expect(res.status).toBe(200)
          expect(await res.text()).toBe('handler')
        }
      }
    })

    it('a redirect a middleware writes after catching a late error drops the value the handler returned', async () => {
      const toLogin: Middleware = async (ctx, next) => {
        try {
          await next()
        } catch {
          ctx.res.redirect('/login')
        }
      }
      const thrower: Middleware = async (_ctx, next) => {
        await next()
        throw new Error('late')
      }

      @Controller('/')
      class Ctrl {
        @Get('/sync')
        sync(_ctx: RequestContext) {
          return { secret: 'handler data' }
        }

        @Get('/async')
        async later(_ctx: RequestContext) {
          await null
          return { secret: 'handler data' }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(toLogin, thrower)
      for (const path of ['/sync', '/async']) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(302)
        expect(res.headers.get('location')).toBe('/login')
        expect(res.headers.get('content-type')).toBeNull()
        expect(await res.text()).toBe('')
      }
    })

    it('a body a middleware writes after the handler returned a value replaces the value', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(_ctx: RequestContext) {
          return { secret: 'handler data' }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const late: Middleware = async (ctx, next) => {
        await next()
        ctx.res.status(418).text('x')
      }
      const res = await request(new Miia({ logger: false }).register(M).use(late), 'GET', '/')
      expect(res.status).toBe(418)
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(await res.text()).toBe('x')
    })

    it('a status or a header written after the handler returned a value keeps the value', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(_ctx: RequestContext) {
          return { kept: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const decorate: Middleware = async (ctx, next) => {
        await next()
        ctx.res.status(202).header('X-Late', '1')
      }
      const res = await request(new Miia({ logger: false }).register(M).use(decorate), 'GET', '/')
      expect(res.status).toBe(202)
      expect(res.headers.get('x-late')).toBe('1')
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(await res.json()).toEqual({ kept: true })
    })
  })

  describe("the framework's own header reads and writes", () => {
    it('leave ctx.res untouched on the fast path and keep the headers a handler set', async () => {
      const builders: ResponseBuilder[] = []
      const requestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'req-1')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/plain')
        plain(ctx: RequestContext) {
          builders.push(ctx.res)
          return { a: 1 }
        }

        @Get('/typed')
        typed(ctx: RequestContext) {
          builders.push(ctx.res)
          ctx.res.header('Content-Type', 'application/vnd.api+json').cookie('sid', 'abc')
          return { a: 1 }
        }

        @Get('/fail')
        fail(ctx: RequestContext) {
          builders.push(ctx.res)
          throw new BadRequestException('no')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      // No middleware: the inline fast path serves the value, ctx.res untouched
      const plain = await request(new Miia({ logger: false }).register(M), 'GET', '/plain')
      expect(await plain.json()).toEqual({ a: 1 })
      expect(builders[0]._modified).toBe(false)

      const app = new Miia({ logger: false }).register(M).use(requestId, cors({ origin: ['http://a.test'] }))
      const headers = { origin: 'http://a.test' }
      const typed = await request(app, 'GET', '/typed', { headers })
      expect(typed.headers.get('content-type')).toBe('application/vnd.api+json')
      expect(typed.headers.get('vary')).toBe('Origin')
      expect((await request(app, 'HEAD', '/plain', { headers })).headers.get('content-type')).toBe('application/json')
      expect((await request(app, 'GET', '/fail', { headers })).status).toBe(400)
      expect(builders.length).toBe(4)
    })
  })

  describe('statuses without a body (204, 205, 304)', () => {
    it('answers an HttpException with that status with the standard 500, keeping middleware headers', async () => {
      const requestId: Middleware = async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'req-9')
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Get('/:code')
        handler(ctx: RequestContext) {
          throw new HttpException(Number(ctx.params.code), 'x')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(requestId)
      for (const code of [204, 205, 304]) {
        const res = await request(app, 'GET', `/${code}`)
        expect(res.status).toBe(500)
        expect(res.headers.get('content-type')).toBe('application/json')
        expect(res.headers.get('x-request-id')).toBe('req-9')
        expect(await res.json()).toEqual({
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'Internal Server Error',
        })
      }
    })

    it('does not serialize what a @Status(204) handler returns', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        @Status(204)
        handler(_ctx: RequestContext) {
          return { a: 1 }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/')
      expect(res.status).toBe(204)
      expect(await res.text()).toBe('')
      expect(res.headers.get('content-type')).toBeNull()
    })

    it('drops a body set on ctx.res with the headers that described it', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(ctx: RequestContext) {
          ctx.res.status(204).json({ a: 1 })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/')
      expect(res.status).toBe(204)
      expect(await res.text()).toBe('')
      expect(res.headers.get('content-type')).toBeNull()
      expect(res.headers.get('content-length')).toBeNull()
    })

    it('keeps the other headers of a 304 and ignores the returned value', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(ctx: RequestContext) {
          ctx.res.status(304).header('ETag', '"x"')
          return { a: 1 }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/')
      expect(res.status).toBe(304)
      expect(await res.text()).toBe('')
      expect(res.headers.get('etag')).toBe('"x"')
      expect(res.headers.get('content-type')).toBeNull()
    })

    it('cancels a stream set on ctx.res', async () => {
      let cancelled = false

      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(ctx: RequestContext) {
          let pulls = 0
          const readable = new ReadableStream({
            pull(controller) {
              if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('x'))
              else controller.close()
            },
            cancel() {
              cancelled = true
            },
          })
          ctx.res.status(204).stream(readable)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/')
      expect(res.status).toBe(204)
      expect(await res.text()).toBe('')
      expect(cancelled).toBe(true)
    })
  })

  describe('ctx.res.getHeader() and ctx.res.body()', () => {
    const bytes = new TextEncoder().encode('binary')
    const png = () => new Blob([bytes], { type: 'image/png' })

    it('getHeader() in a global middleware leaves the fast path of a returned value', async () => {
      const builders: ResponseBuilder[] = []
      const seen: (string | null)[] = []
      const reader: Middleware = async (ctx, next) => {
        seen.push(ctx.res.getHeader('cache-control'))
        await next()
        seen.push(ctx.res.getHeader('cache-control'))
      }

      @Controller('/')
      class Ctrl {
        @Get('/plain')
        plain(ctx: RequestContext) {
          builders.push(ctx.res)
          return { a: 1 }
        }

        @Get('/cached')
        cached(ctx: RequestContext) {
          ctx.res.header('Cache-Control', 'no-store')
          return { a: 1 }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(reader)
      const plain = await request(app, 'GET', '/plain')
      expect(plain.headers.get('content-type')).toBe('application/json')
      expect(await plain.json()).toEqual({ a: 1 })
      expect(builders[0]._modified).toBe(false)
      expect(headersOf(builders[0])).toBeNull()

      const cached = await request(app, 'GET', '/cached')
      expect(cached.headers.get('cache-control')).toBe('no-store')
      expect(seen).toEqual([null, null, null, 'no-store'])
    })

    it('HEAD gets the status and headers of a GET, the type of a Blob included, and no body', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/bytes')
        bytes(ctx: RequestContext) {
          ctx.res.status(203).header('X-Kind', 'bytes').body(bytes)
        }

        @Get('/blob')
        blob(ctx: RequestContext) {
          ctx.res.status(203).header('X-Kind', 'blob').body(png())
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      for (const [path, type] of [
        ['/bytes', null],
        ['/blob', 'image/png'],
      ] as const) {
        const get = await request(app, 'GET', path)
        expect(get.headers.get('content-type')).toBe(type)
        expect(await get.text()).toBe('binary')

        const head = await request(app, 'HEAD', path)
        expect(head.status).toBe(203)
        expect(head.headers.get('content-type')).toBe(type)
        expect(head.headers.get('x-kind')).toBe(get.headers.get('x-kind'))
        expect(await head.text()).toBe('')
      }
    })

    it('a status without a body drops it with the headers that described it', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/no-content')
        @Status(204)
        noContent(ctx: RequestContext) {
          ctx.res.header('Content-Length', String(bytes.length)).body(png())
        }

        @Get('/not-modified')
        notModified(ctx: RequestContext) {
          ctx.res
            .header('ETag', '"x"')
            .header('Content-Type', 'application/octet-stream')
            .header('Content-Length', String(bytes.length))
            .body(bytes)
            .status(304)
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      for (const [path, status] of [
        ['/no-content', 204],
        ['/not-modified', 304],
      ] as const) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(status)
        expect(await res.text()).toBe('')
        expect(res.headers.get('content-type')).toBeNull()
        expect(res.headers.get('content-length')).toBeNull()
      }
      expect((await request(app, 'GET', '/not-modified')).headers.get('etag')).toBe('"x"')
    })

    it('a body a middleware writes after the handler returned a Response replaces it', async () => {
      let body: ReturnType<typeof trackedBody> | undefined
      const late: Middleware = async (ctx, next) => {
        await next()
        ctx.res.body(png())
      }

      @Controller('/')
      class Ctrl {
        @Get('/file')
        handler(_ctx: RequestContext) {
          body = trackedBody('handler')
          return new Response(body.stream, { headers: { 'Content-Type': 'text/plain' } })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M).use(late)
      const res = await request(app, 'GET', '/file')
      expect(res.headers.get('content-type')).toBe('image/png')
      expect(await res.text()).toBe('binary')
      expect(body?.cancelled()).toBe(true)
    })

    it('redirect() after body() is the whole response, with no body', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(ctx: RequestContext) {
          ctx.res.header('Content-Length', String(bytes.length)).body(png()).redirect('/next')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/')
      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toBe('/next')
      expect(res.headers.get('content-type')).toBeNull()
      expect(res.headers.get('content-length')).toBeNull()
      expect(await res.text()).toBe('')
    })

    it('an error thrown after body() is the JSON error, without the headers of the body', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/bytes')
        bytes(ctx: RequestContext) {
          ctx.res
            .header('X-Trace', '1')
            .header('Content-Type', 'application/octet-stream')
            .header('Content-Length', String(bytes.length))
            .body(bytes)
          throw new BadRequestException('no')
        }

        @Get('/blob')
        blob(ctx: RequestContext) {
          ctx.res.header('X-Trace', '1').header('Content-Length', String(bytes.length)).body(png())
          throw new BadRequestException('no')
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      for (const path of ['/bytes', '/blob']) {
        const res = await request(app, 'GET', path)
        expect(res.status).toBe(400)
        expect(res.headers.get('content-type')).toBe('application/json')
        expect(res.headers.get('content-length')).toBeNull()
        expect(res.headers.get('x-trace')).toBe('1')
        expect(await res.json()).toEqual({ statusCode: 400, error: 'Bad Request', message: 'no' })
      }
    })
  })

  describe('rawQuery', () => {
    it('should expose rawQuery with duplicate params', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/filter')
        handler(ctx: RequestContext) {
          return {
            single: ctx.query.tag,
            all: ctx.rawQuery.getAll('tag'),
          }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/filter?tag=a&tag=b&tag=c')
      const json = await res.json()
      expect(json.single).toBe('c')
      expect(json.all).toEqual(['a', 'b', 'c'])
    })
  })

  describe('class-based guards', () => {
    it('should resolve guard from container and call canActivate', async () => {
      class AllowGuard implements CanActivate {
        canActivate(_ctx: RequestContext) {
          return true
        }
      }

      @Controller('/')
      @UseGuard(AllowGuard)
      class Ctrl {
        @Get('/ok')
        handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl], providers: [AllowGuard] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/ok')
      expect(res.status).toBe(200)
    })

    it('should return 403 when guard returns false', async () => {
      class DenyGuard implements CanActivate {
        canActivate(_ctx: RequestContext) {
          return false
        }
      }

      @Controller('/')
      @UseGuard(DenyGuard)
      class Ctrl {
        @Get('/denied')
        handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/denied')
      expect(res.status).toBe(403)
    })

    it('should propagate exception thrown by guard', async () => {
      class AuthGuard implements CanActivate {
        canActivate(_ctx: RequestContext): boolean {
          throw new UnauthorizedException('No token')
        }
      }

      @Controller('/')
      @UseGuard(AuthGuard)
      class Ctrl {
        @Get('/secret')
        handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/secret')
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ message: 'No token' })
    })

    it('should support guard with DI dependencies', async () => {
      @Injectable()
      class TokenService {
        verify(token: string) {
          return token === 'valid' ? { id: 1, name: 'Alice' } : null
        }
      }

      @Injectable()
      class JwtGuard implements CanActivate {
        private tokenService = inject(TokenService)

        canActivate(ctx: RequestContext) {
          const header = ctx.req.headers.get('authorization')
          if (!header?.startsWith('Bearer ')) throw new UnauthorizedException()
          const user = this.tokenService.verify(header.slice(7))
          if (!user) throw new UnauthorizedException()
          ;(ctx as any).user = user
          return true
        }
      }

      @Controller('/')
      @UseGuard(JwtGuard)
      class Ctrl {
        @Get('/me')
        handler(ctx: RequestContext) {
          return (ctx as any).user
        }
      }

      @Module({ controllers: [Ctrl], providers: [TokenService, JwtGuard] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      const ok = await request(app, 'GET', '/me', { headers: { Authorization: 'Bearer valid' } })
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ id: 1, name: 'Alice' })

      const fail = await request(app, 'GET', '/me', { headers: { Authorization: 'Bearer bad' } })
      expect(fail.status).toBe(401)
    })

    it('should support method-level guards', async () => {
      class AdminGuard implements CanActivate {
        canActivate(ctx: RequestContext) {
          return ctx.req.headers.get('x-role') === 'admin'
        }
      }

      @Controller('/')
      class Ctrl {
        @Get('/public')
        pub(_ctx: RequestContext) {
          return { public: true }
        }

        @Get('/admin')
        @UseGuard(AdminGuard)
        admin(_ctx: RequestContext) {
          return { admin: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      const pub = await request(app, 'GET', '/public')
      expect(pub.status).toBe(200)

      const denied = await request(app, 'GET', '/admin')
      expect(denied.status).toBe(403)

      const allowed = await request(app, 'GET', '/admin', { headers: { 'x-role': 'admin' } })
      expect(allowed.status).toBe(200)
    })

    it('should support parameterized guard via wrapper function', async () => {
      function Roles(...roles: string[]) {
        class RolesGuard implements CanActivate {
          canActivate(ctx: RequestContext) {
            return roles.includes(ctx.req.headers.get('x-role') ?? '')
          }
        }

        return RolesGuard
      }

      @Controller('/')
      class Ctrl {
        @Get('/editor')
        @UseGuard(Roles('editor', 'admin'))
        handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      const denied = await request(app, 'GET', '/editor', { headers: { 'x-role': 'viewer' } })
      expect(denied.status).toBe(403)

      const allowed = await request(app, 'GET', '/editor', { headers: { 'x-role': 'editor' } })
      expect(allowed.status).toBe(200)
    })

    it('@SkipGuard(Guard) should skip only that guard', async () => {
      class GuardA implements CanActivate {
        canActivate() {
          return false // always deny
        }
      }
      class GuardB implements CanActivate {
        canActivate() {
          return true
        }
      }

      @Controller('/')
      @UseGuard(GuardA, GuardB)
      class Ctrl {
        @Get('/skipped')
        @SkipGuard(GuardA)
        skipped() {
          return { ok: true }
        }

        @Get('/both')
        both() {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      // GuardA skipped, GuardB passes → 200
      const skipped = await request(app, 'GET', '/skipped')
      expect(skipped.status).toBe(200)

      // Both guards active, GuardA denies → 403
      const both = await request(app, 'GET', '/both')
      expect(both.status).toBe(403)
    })

    it('@SkipGuard(factory) should match via GUARD_FACTORY', async () => {
      function createGuard(shouldDeny: boolean) {
        class DynGuard implements CanActivate {
          canActivate() {
            return !shouldDeny
          }
        }
        ;(DynGuard as any)[GUARD_FACTORY] = createGuard
        return DynGuard
      }

      @Controller('/')
      @UseGuard(createGuard(true))
      class Ctrl {
        @Get('/skipped')
        @SkipGuard(createGuard)
        skipped() {
          return { ok: true }
        }

        @Get('/guarded')
        guarded() {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      // Factory guard skipped → 200
      const skipped = await request(app, 'GET', '/skipped')
      expect(skipped.status).toBe(200)

      // Factory guard active, denies → 403
      const guarded = await request(app, 'GET', '/guarded')
      expect(guarded.status).toBe(403)
    })

    it('never builds a class guard that @SkipGuard removes from every route', async () => {
      let built = 0
      class Skipped implements CanActivate {
        constructor() {
          built++
        }
        canActivate() {
          return false
        }
      }

      @Controller('/')
      @UseGuard(Skipped)
      @SkipGuard(Skipped)
      class Ctrl {
        @Get('/a')
        a() {
          return { ok: true }
        }

        @Get('/b')
        @SkipGuard(Skipped)
        b() {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      expect((await request(app, 'GET', '/a')).status).toBe(200)
      expect((await request(app, 'GET', '/b')).status).toBe(200)
      expect(built).toBe(0)
      expect(() => app.get(Skipped)).toThrow('No provider found for token: Skipped')
    })

    it('builds and checks a class guard once for all the routes of a controller', async () => {
      let built = 0
      let calls = 0
      class Counted implements CanActivate {
        constructor() {
          built++
        }
        canActivate() {
          calls++
          return true
        }
      }

      @Controller('/items')
      @UseGuard(Counted)
      class Ctrl {
        @Get()
        list() {
          return []
        }

        @Get(':id')
        one() {
          return {}
        }

        @Post()
        create() {
          return {}
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const checks: unknown[] = []
      const original = Container.prototype.checkGuard
      Container.prototype.checkGuard = function (this: Container, guard, ...rest) {
        checks.push(guard)
        return original.call(this, guard, ...rest)
      }
      try {
        const app = new Miia({ logger: false }).register(M)
        await app.init()
        expect(built).toBe(1)
        expect(checks.filter((guard) => guard === Counted)).toHaveLength(1)

        expect((await request(app, 'GET', '/items')).status).toBe(200)
        expect((await request(app, 'GET', '/items/1')).status).toBe(200)
        expect((await request(app, 'POST', '/items')).status).toBe(200)
        expect(calls).toBe(3)
      } finally {
        Container.prototype.checkGuard = original
      }
    })
  })

  describe('duplicate providers', () => {
    it('should throw on duplicate class provider', () => {
      @Injectable()
      class SharedService {}

      @Module({ providers: [SharedService] })
      class ModuleA {}

      @Module({ providers: [SharedService] })
      class ModuleB {}

      const app = new Miia({ logger: false }).register(ModuleA, ModuleB)
      expect(() => app.get(SharedService)).toThrow(
        '[Miia] SharedService is provided by both ModuleA and ModuleB - ' +
          "keep it in one module, add it to that module's exports, and import that module in the other",
      )
    })
  })

  describe('route body schema', () => {
    it('should auto-parse and validate JSON body', async () => {
      const schema: ZodLike = {
        safeParse(data: unknown) {
          const d = data as any
          if (d && typeof d.name === 'string') {
            return { success: true as const, data: d }
          }
          return { success: false as const, error: { issues: [{ message: 'name required' }] } }
        },
      }

      @Controller('/')
      class Ctrl {
        @Post('/echo', { body: schema })
        async echo(ctx: RequestContext) {
          return { received: await ctx.json() }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)

      // Valid body
      const res = await request(app, 'POST', '/echo', { body: { name: 'test' } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ received: { name: 'test' } })

      // Invalid body
      const res2 = await request(app, 'POST', '/echo', { body: { bad: true } })
      expect(res2.status).toBe(422)
    })

    it('should expose validated data through ctx.json() after the schema runs', async () => {
      const schema: ZodLike = {
        safeParse(data: unknown) {
          const d = data as any
          if (d && typeof d.value === 'number') {
            return { success: true as const, data: { value: d.value * 2, transformed: true } }
          }
          return { success: false as const, error: { issues: [] } }
        },
      }

      @Controller('/')
      class Ctrl {
        @Post('/transform', { body: schema })
        async handler(ctx: RequestContext) {
          return await ctx.json()
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'POST', '/transform', { body: { value: 21 } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ value: 42, transformed: true })
    })
  })

  describe('ctx body helpers', () => {
    it('ctx.json() returns parsed body without a validator', async () => {
      @Controller('/')
      class Ctrl {
        @Post('/raw')
        async handler(ctx: RequestContext) {
          const data = await ctx.json<{ hello: string }>()
          return { echoed: data.hello }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'POST', '/raw', { body: { hello: 'world' } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ echoed: 'world' })
    })

    it('ctx.json() caches: second call returns the same object (identity)', async () => {
      let firstRef: unknown = null
      let secondRef: unknown = null

      @Controller('/')
      class Ctrl {
        @Post('/cache')
        async handler(ctx: RequestContext) {
          firstRef = await ctx.json()
          secondRef = await ctx.json()
          return { identity: firstRef === secondRef }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'POST', '/cache', { body: { a: 1 } })
      expect(await res.json()).toEqual({ identity: true })
    })

    it('ctx.json() is shared between middleware and the route body schema (no double parse)', async () => {
      let middlewareBody: unknown = null
      let handlerBody: unknown = null

      const schema: ZodLike = {
        safeParse(data: unknown) {
          return { success: true as const, data }
        },
      }

      const readBodyMw: Middleware = async (ctx, next) => {
        middlewareBody = await ctx.json()
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Post('/shared', { body: schema })
        async handler(ctx: RequestContext) {
          handlerBody = await ctx.json()
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).use(readBodyMw).register(M)
      const res = await request(app, 'POST', '/shared', { body: { shared: true } })
      expect(res.status).toBe(200)
      // middleware saw the raw body; handler saw validated (here identical) data
      expect(middlewareBody).toEqual({ shared: true })
      expect(handlerBody).toEqual({ shared: true })
    })

    it('ctx._setBody() overrides cached body', async () => {
      const overrideMw: Middleware = async (ctx, next) => {
        await ctx.json() // prime cache with raw body
        ctx._setBody({ overridden: true })
        await next()
      }

      @Controller('/')
      class Ctrl {
        @Post('/override')
        async handler(ctx: RequestContext) {
          return await ctx.json()
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).use(overrideMw).register(M)
      const res = await request(app, 'POST', '/override', { body: { raw: 1 } })
      expect(await res.json()).toEqual({ overridden: true })
    })

    it('ctx.text() returns the raw request body as text', async () => {
      @Controller('/')
      class Ctrl {
        @Post('/echo-text')
        async handler(ctx: RequestContext) {
          return { text: await ctx.text() }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const req = new Request('http://localhost/echo-text', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'hello plain text',
      })
      const res = await app.fetch(req)
      expect(await res.json()).toEqual({ text: 'hello plain text' })
    })

    it('ctx.json() caches rejection for malformed JSON', async () => {
      let firstError: unknown = null
      let secondError: unknown = null

      @Controller('/')
      class Ctrl {
        @Post('/bad')
        async handler(ctx: RequestContext) {
          try {
            await ctx.json()
          } catch (e) {
            firstError = e
          }
          try {
            await ctx.json()
          } catch (e) {
            secondError = e
          }
          return { same: firstError === secondError, badRequest: firstError instanceof BadRequestException }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const req = new Request('http://localhost/bad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ not json',
      })
      const res = await app.fetch(req)
      expect(await res.json()).toEqual({ same: true, badRequest: true })
    })

    it('ctx.json() on GET without a body resolves to undefined', async () => {
      let body: unknown = null

      @Controller('/')
      class Ctrl {
        @Get('/no-body')
        async handler(ctx: RequestContext) {
          body = await ctx.json()
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'GET', '/no-body')
      expect(res.status).toBe(200)
      expect(body).toBeUndefined()
    })

    it('ctx.json() answers 400 on malformed JSON on a route without a schema', async () => {
      @Controller('/')
      class Ctrl {
        @Post('/parse')
        async handler(ctx: RequestContext) {
          return await ctx.json()
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await app.fetch(
        new Request('http://localhost/parse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"a":',
        }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).message).toBe('Malformed JSON body')
    })

    it('ctx.json() resolves to undefined on an empty body', async () => {
      let body: unknown = null

      @Controller('/')
      class Ctrl {
        @Post('/empty')
        async handler(ctx: RequestContext) {
          body = await ctx.json()
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await app.fetch(
        new Request('http://localhost/empty', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '',
        }),
      )
      expect(res.status).toBe(200)
      expect(body).toBeUndefined()
    })

    it('ctx.json() and ctx.text() can be combined in either order', async () => {
      @Controller('/')
      class Ctrl {
        @Post('/json-then-text')
        async jsonFirst(ctx: RequestContext) {
          const json = await ctx.json()
          return { json, text: await ctx.text() }
        }

        @Post('/text-then-json')
        async textFirst(ctx: RequestContext) {
          const text = await ctx.text()
          return { json: await ctx.json(), text }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const raw = '{"a":1}'
      for (const path of ['/json-then-text', '/text-then-json']) {
        const res = await app.fetch(
          new Request(`http://localhost${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: raw,
          }),
        )
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ json: { a: 1 }, text: raw })
      }
    })
  })

  describe('listen()', () => {
    it('should call adapter with { port, hostname, fetch }', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/') handler(_ctx: RequestContext) {
          return { ok: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      let receivedInfo: any = null

      await app.listen(4000, (info) => {
        receivedInfo = info
      })

      expect(receivedInfo).not.toBeNull()
      expect(receivedInfo.port).toBe(4000)
      expect(receivedInfo.hostname).toBe('0.0.0.0')
      expect(typeof receivedInfo.fetch).toBe('function')

      await app.destroy()
    })

    it('should pass custom hostname to adapter', async () => {
      const app = new Miia({ logger: false })
      let receivedHostname = ''

      await app.listen(4001, 'localhost', (info) => {
        receivedHostname = info.hostname
      })

      expect(receivedHostname).toBe('localhost')
      await app.destroy()
    })

    it('should call close on destroy when adapter returns ServerHandle', async () => {
      const app = new Miia({ logger: false })
      let closed = false

      await app.listen(4002, () => ({
        close() {
          closed = true
        },
      }))

      expect(closed).toBe(false)
      await app.destroy()
      expect(closed).toBe(true)
    })

    it('should throw when no runtime and no adapter', async () => {
      // Skip in Bun/Deno - they have built-in servers, so listen() succeeds
      if ('Bun' in globalThis || 'Deno' in globalThis) return

      const app = new Miia({ logger: false })

      await expect(app.listen(4003)).rejects.toThrow('No runtime detected')
    })

    describe('the Response class an adapter sets', () => {
      // What an adapter hands core: Response.prototype in the chain, its instances told apart
      class AdapterResponse extends Response {}
      class OtherResponse extends Response {}

      const passThrough: Middleware = (_ctx, next) => next()
      let own: Response | undefined

      @Controller('/')
      class Ctrl {
        @Get('/json')
        json(_ctx: RequestContext) {
          return { ok: true }
        }

        @Get('/text')
        text(ctx: RequestContext) {
          ctx.res.text('hi')
        }

        @Get('/own')
        ownResponse(_ctx: RequestContext) {
          own = new Response('own', { status: 201 })
          return own
        }

        @Get('/built')
        built(ctx: RequestContext) {
          return ctx.res.status(201).text('built').build()
        }

        @Get('/boom')
        boom(_ctx: RequestContext) {
          throw new Error('boom')
        }

        @Get('/boom-headers')
        boomWithHeaders(ctx: RequestContext) {
          ctx.res.header('X-Trace', '1')
          throw new Error('boom')
        }

        @Get('/empty')
        @Status(204)
        empty(_ctx: RequestContext) {
          return { dropped: true }
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const newApp = () => new Miia({ logger: false, shutdownHooks: false }).register(M)

      /** listen() through an adapter that sets `responseClass`, or leaves the callback alone; resolves to its fetch. */
      async function listenWith(app: Miia, responseClass?: ResponseClass): Promise<ListenInfo['fetch']> {
        let fetch: ListenInfo['fetch'] = () => {
          throw new Error('the adapter was not called')
        }
        await app.listen(4010, (info) => {
          if (responseClass !== undefined) info.setResponseClass?.(responseClass)
          fetch = info.fetch
        })
        return fetch
      }

      async function send(fetch: ListenInfo['fetch'], method: string, path: string): Promise<Response> {
        return fetch(new Request(`http://localhost${path}`, { method }))
      }

      const isPlatform = (res: Response) => Object.getPrototypeOf(res) === Response.prototype

      it('builds every response of its own with the class from setResponseClass', async () => {
        const cases: [method: string, path: string, status: number][] = [
          ['GET', '/json', 200], // inline JSON
          ['GET', '/text', 200], // a body on ctx.res
          ['GET', '/missing', 404],
          ['HEAD', '/missing', 404],
          ['GET', '/boom', 500], // an error, ctx.res without headers
          ['GET', '/boom-headers', 500], // and with them
          ['HEAD', '/json', 200], // HEAD from ctx.res
          ['HEAD', '/own', 201], // HEAD of a returned Response
          ['GET', '/empty', 204],
        ]
        // Without global middleware a 404 is answered in dispatch, with it by the error handler
        for (const app of [newApp(), newApp().use(passThrough)]) {
          const fetch = await listenWith(app, AdapterResponse)
          for (const [method, path, status] of cases) {
            const res = await send(fetch, method, path)
            expect({ method, path, status: res.status, adapter: res instanceof AdapterResponse }).toEqual({
              method,
              path,
              status,
              adapter: true,
            })
          }
          await app.destroy()
        }
      })

      it('ctx.res.build() builds with that class', async () => {
        const app = newApp()
        const fetch = await listenWith(app, AdapterResponse)
        const res = await send(fetch, 'GET', '/built')
        expect(res).toBeInstanceOf(AdapterResponse)
        expect(res.status).toBe(201)
        expect(await res.text()).toBe('built')
        await app.destroy()
      })

      it('app.fetch of the same app keeps the platform Response', async () => {
        const app = newApp()
        await listenWith(app, AdapterResponse)
        for (const path of ['/json', '/text', '/built', '/missing', '/boom']) {
          const res = await app.fetch(new Request(`http://localhost${path}`))
          expect({ path, platform: isPlatform(res) }).toEqual({ path, platform: true })
        }
        await app.destroy()
      })

      it('a Response the handler builds goes out as it is', async () => {
        const app = newApp()
        const fetch = await listenWith(app, AdapterResponse)
        const res = await send(fetch, 'GET', '/own')
        expect(res).toBe(own!)
        expect(isPlatform(res)).toBe(true)
        expect(await res.text()).toBe('own')
        await app.destroy()
      })

      it('an adapter that does not call setResponseClass gets the platform Response', async () => {
        const app = newApp()
        const fetch = await listenWith(app)
        for (const [method, path] of [
          ['GET', '/json'],
          ['GET', '/text'],
          ['GET', '/built'],
          ['GET', '/missing'],
          ['GET', '/boom'],
          ['HEAD', '/json'],
          ['GET', '/empty'],
        ] as const) {
          const res = await send(fetch, method, path)
          expect({ method, path, platform: isPlatform(res) }).toEqual({ method, path, platform: true })
        }
        await app.destroy()
      })

      it('listen -> destroy -> listen: each listen() builds with the class its own adapter set', async () => {
        const app = newApp()
        const first = await listenWith(app, AdapterResponse)
        expect(await send(first, 'GET', '/json')).toBeInstanceOf(AdapterResponse)
        await app.destroy()

        const second = await listenWith(app, OtherResponse)
        expect(await send(second, 'GET', '/json')).toBeInstanceOf(OtherResponse)
        await app.destroy()

        // Nothing is left over from the listen() before
        const third = await listenWith(app)
        expect(isPlatform(await send(third, 'GET', '/json'))).toBe(true)
        await app.destroy()
      })

      it('two apps in one process build with the classes of their own adapters', async () => {
        const one = newApp()
        const two = newApp()
        const fetchOne = await listenWith(one, AdapterResponse)
        const fetchTwo = await listenWith(two, OtherResponse)
        const [a, b] = await Promise.all([send(fetchOne, 'GET', '/json'), send(fetchTwo, 'GET', '/missing')])
        expect(a).toBeInstanceOf(AdapterResponse)
        expect(a).not.toBeInstanceOf(OtherResponse)
        expect(b).toBeInstanceOf(OtherResponse)
        expect(b).not.toBeInstanceOf(AdapterResponse)
        await one.destroy()
        await two.destroy()
      })
    })
  })

  // A lazy body, as an adapter's LightResponse has, is built on its first read and can throw there
  describe('a returned Response whose body throws on read', () => {
    const lazyBody = (init?: ResponseInit): Response =>
      Object.defineProperty(new Response('x', init), 'body', {
        get() {
          throw new TypeError('refused init')
        },
      })

    it('HEAD gets the status and headers of the returned Response, without a body', async () => {
      @Controller('/')
      class Ctrl {
        @Get('/')
        handler(_ctx: RequestContext) {
          return lazyBody({ status: 201, headers: { 'X-Kept': 'yes' } })
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      const res = await request(app, 'HEAD', '/')
      expect(res.status).toBe(201)
      expect(res.headers.get('x-kept')).toBe('yes')
      expect(await res.text()).toBe('')
    })

    it('a middleware that throws after next() gets the 500, and the request scope is closed', async () => {
      let destroyed = 0
      const late: Middleware = async (_ctx, next) => {
        await next()
        throw new Error('late')
      }

      @Injectable({ scope: 'request' })
      class Tracked {
        onDestroy() {
          destroyed++
        }
      }

      @Controller('/')
      class Ctrl {
        @Get('/route')
        @Use(late)
        route(ctx: RequestContext) {
          ctx.resolve(Tracked)
          return lazyBody()
        }

        @Get('/global')
        viaGlobal(ctx: RequestContext) {
          ctx.resolve(Tracked)
          return lazyBody()
        }
      }

      @Module({ controllers: [Ctrl], providers: [Tracked] })
      class M {}

      // The rejection handler of a route pipeline, and the catch of the global one
      const routeApp = new Miia({ logger: false }).register(M)
      const globalApp = new Miia({ logger: false }).register(M).use(late)
      for (const [app, path] of [
        [routeApp, '/route'],
        [globalApp, '/global'],
      ] as const) {
        const res = await request(app, 'GET', path)
        expect({ path, status: res.status }).toEqual({ path, status: 500 })
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(destroyed).toBe(2)
    })

    it('a body written after the handler returned replaces it', async () => {
      const replace: Middleware = async (ctx, next) => {
        await next()
        ctx.res.json({ replaced: true })
      }

      @Controller('/')
      class Ctrl {
        @Get('/route')
        @Use(replace)
        route(_ctx: RequestContext) {
          return lazyBody()
        }

        @Get('/global')
        viaGlobal(_ctx: RequestContext) {
          return lazyBody()
        }
      }

      @Module({ controllers: [Ctrl] })
      class M {}

      for (const [app, path] of [
        [new Miia({ logger: false }).register(M), '/route'],
        [new Miia({ logger: false }).register(M).use(replace), '/global'],
      ] as const) {
        const res = await request(app, 'GET', path)
        expect({ path, status: res.status, body: await res.json() }).toEqual({
          path,
          status: 200,
          body: { replaced: true },
        })
      }
    })

    // respond() throws at the end of the request scope, as in the test of a cancelled body above
    it('respond() throwing: the sync and the async catch of dispatch answer 500', async () => {
      @Injectable({ scope: 'request' })
      class Fragile {
        get onDestroy(): never {
          throw new Error('no hook')
        }
      }

      @Controller('/')
      class Ctrl {
        @Get('/sync')
        sync(ctx: RequestContext) {
          ctx.resolve(Fragile)
          return lazyBody()
        }

        @Get('/async')
        async later(ctx: RequestContext) {
          await null
          return this.sync(ctx)
        }
      }

      @Module({ controllers: [Ctrl], providers: [Fragile] })
      class M {}

      const app = new Miia({ logger: false }).register(M)
      for (const path of ['/sync', '/async']) {
        const res = await request(app, 'GET', path)
        expect({ path, status: res.status }).toEqual({ path, status: 500 })
      }
    })
  })

  describe('shutdown hooks', () => {
    const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
    type SignalName = (typeof SIGNALS)[number]
    type ListenerFn = (signal: SignalName) => void

    let exitCode: number | null = null
    let exitCalled = false
    const origExit = process.exit
    let listenerSnapshot: Record<SignalName, ListenerFn[]> | null = null

    const flush = async () => {
      // Allow async signal handler (with multiple awaits in destroy()) to settle.
      // Polling rather than a single setImmediate because the handler awaits
      // closeServer + container.destroyAll, which need a few microtasks each.
      const timeout = Date.now() + 1000
      while (!exitCalled && Date.now() < timeout) {
        await new Promise((r) => setImmediate(r))
      }
    }

    const noopAdapter = (info: ListenInfo) => {
      void info
      return { close() {} }
    }

    beforeEach(() => {
      exitCode = null
      exitCalled = false
      // No throw - handler is `void handler(signal)` from process.once, so a
      // throw would surface as an unhandled rejection in the test runner.
      // Recording a no-op exit lets the handler complete naturally.
      process.exit = (code?: number) => {
        exitCalled = true
        exitCode = code ?? 0
        return undefined as never
      }
      listenerSnapshot = {
        SIGTERM: [...(process.listeners('SIGTERM') as ListenerFn[])],
        SIGINT: [...(process.listeners('SIGINT') as ListenerFn[])],
        SIGHUP: [...(process.listeners('SIGHUP') as ListenerFn[])],
      }
    })

    afterEach(() => {
      process.exit = origExit
      // Remove only listeners added during this test - preserves Bun test
      // runner internal SIGINT for test isolation.
      if (listenerSnapshot) {
        const emitter: NodeJS.EventEmitter = process
        for (const sig of SIGNALS) {
          const before = new Set(listenerSnapshot[sig])
          for (const l of process.listeners(sig) as ListenerFn[]) {
            if (!before.has(l)) {
              emitter.off(sig, l)
            }
          }
        }
        listenerSnapshot = null
      }
    })

    it('registers SIGTERM/SIGINT/SIGHUP handlers when shutdownHooks default to true', async () => {
      const app = new Miia({ logger: false })
      const before = {
        SIGTERM: process.listeners('SIGTERM').length,
        SIGINT: process.listeners('SIGINT').length,
        SIGHUP: process.listeners('SIGHUP').length,
      }
      await app.listen(5000, noopAdapter)

      expect(process.listeners('SIGTERM').length).toBe(before.SIGTERM + 1)
      expect(process.listeners('SIGINT').length).toBe(before.SIGINT + 1)
      // SIGHUP is filtered on Windows; handle either case.
      const expectedSighup = process.platform === 'win32' ? before.SIGHUP : before.SIGHUP + 1
      expect(process.listeners('SIGHUP').length).toBe(expectedSighup)

      await app.destroy()
    })

    it('does not register signal handlers when shutdownHooks: false', async () => {
      const app = new Miia({ logger: false, shutdownHooks: false })
      const before = {
        SIGTERM: process.listeners('SIGTERM').length,
        SIGINT: process.listeners('SIGINT').length,
        SIGHUP: process.listeners('SIGHUP').length,
      }
      await app.listen(5001, noopAdapter)

      expect(process.listeners('SIGTERM').length).toBe(before.SIGTERM)
      expect(process.listeners('SIGINT').length).toBe(before.SIGINT)
      expect(process.listeners('SIGHUP').length).toBe(before.SIGHUP)

      await app.destroy()
    })

    it('registers only specified signals when shutdownHooks: ["SIGTERM"]', async () => {
      const app = new Miia({ logger: false, shutdownHooks: ['SIGTERM'] })
      const before = {
        SIGTERM: process.listeners('SIGTERM').length,
        SIGINT: process.listeners('SIGINT').length,
        SIGHUP: process.listeners('SIGHUP').length,
      }
      await app.listen(5002, noopAdapter)

      expect(process.listeners('SIGTERM').length).toBe(before.SIGTERM + 1)
      expect(process.listeners('SIGINT').length).toBe(before.SIGINT)
      expect(process.listeners('SIGHUP').length).toBe(before.SIGHUP)

      await app.destroy()
    })

    it('idempotent: calling listen twice does not double-register handlers', async () => {
      const app = new Miia({ logger: false })
      const initial = process.listeners('SIGTERM').length

      await app.listen(5003, noopAdapter)
      const afterFirst = process.listeners('SIGTERM').length
      expect(afterFirst).toBe(initial + 1)

      await app.listen(5004, noopAdapter)
      const afterSecond = process.listeners('SIGTERM').length
      expect(afterSecond).toBe(afterFirst)

      await app.destroy()
    })

    it('shutdown handler calls destroy() on signal and exits with code 0', async () => {
      let closed = false
      const app = new Miia({ logger: false })
      await app.listen(5005, () => ({
        close() {
          closed = true
        },
      }))

      process.emit('SIGTERM')
      await flush()

      expect(closed).toBe(true)
      expect(exitCalled).toBe(true)
      expect(exitCode).toBe(0)
    })

    it('shutdown handler exits with code 1 if destroy throws', async () => {
      const app = new Miia({ logger: false })
      await app.listen(5006, () => ({
        close() {
          throw new Error('close exploded')
        },
      }))

      process.emit('SIGTERM')
      await flush()

      expect(exitCalled).toBe(true)
      expect(exitCode).toBe(1)
    })

    it('concurrent signals: only the first triggers shutdown', async () => {
      // Skip on Windows - SIGHUP is filtered there, second signal would have no handler.
      if (process.platform === 'win32') return

      let closeCount = 0
      const app = new Miia({ logger: false })
      await app.listen(5007, () => ({
        async close() {
          closeCount++
          // Slow close so the second emit happens while first is still running.
          await new Promise((r) => setTimeout(r, 30))
        },
      }))

      process.emit('SIGTERM')
      // SIGHUP rather than SIGINT to avoid Bun test runner SIGINT handler interaction.
      process.emit('SIGHUP')
      await flush()
      // Give the slow close time to complete.
      await new Promise((r) => setTimeout(r, 60))

      expect(closeCount).toBe(1)
      expect(exitCalled).toBe(true)
      expect(exitCode).toBe(0)
    })

    it('destroy() unregisters signal handlers', async () => {
      const app = new Miia({ logger: false })
      const before = {
        SIGTERM: process.listeners('SIGTERM').length,
        SIGINT: process.listeners('SIGINT').length,
        SIGHUP: process.listeners('SIGHUP').length,
      }
      await app.listen(5008, noopAdapter)

      expect(process.listeners('SIGTERM').length).toBeGreaterThan(before.SIGTERM)
      expect(process.listeners('SIGINT').length).toBeGreaterThan(before.SIGINT)

      await app.destroy()

      expect(process.listeners('SIGTERM').length).toBe(before.SIGTERM)
      expect(process.listeners('SIGINT').length).toBe(before.SIGINT)
      expect(process.listeners('SIGHUP').length).toBe(before.SIGHUP)
    })

    it('listen → destroy → listen re-registers handlers', async () => {
      const app = new Miia({ logger: false })
      const initial = process.listeners('SIGTERM').length

      await app.listen(5009, noopAdapter)
      expect(process.listeners('SIGTERM').length).toBe(initial + 1)

      await app.destroy()
      expect(process.listeners('SIGTERM').length).toBe(initial)

      await app.listen(5010, noopAdapter)
      expect(process.listeners('SIGTERM').length).toBe(initial + 1)

      await app.destroy()
      expect(process.listeners('SIGTERM').length).toBe(initial)
    })
  })
})

describe('app.provide()', () => {
  it('keeps the scope a class declares with @Injectable', async () => {
    @Injectable({ scope: 'transient' })
    class Stamp {}
    @Injectable()
    class Single {}

    const app = new Miia({ logger: false }).provide(Stamp, Single)
    await app.init()
    expect(app.get(Stamp)).not.toBe(app.get(Stamp))
    expect(app.get(Single)).toBe(app.get(Single))
  })
})

// respond() runs it on a returned Response on Deno only
describe('assertWritableHeaders', () => {
  it('throws for a value with a control character other than tab', () => {
    const headers = new Headers({ 'X-Ok': 'fine', 'X-File': 'a\x01b' })
    expect(() => assertWritableHeaders(headers)).toThrow(TypeError)
  })

  it('passes clean headers', () => {
    const headers = new Headers({ 'X-Name': 'a\tb café', 'Content-Type': 'application/json' })
    expect(() => assertWritableHeaders(headers)).not.toThrow()
  })
})
