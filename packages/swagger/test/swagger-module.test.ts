import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { CanActivate, RequestContext } from '@miiajs/core'
import { Controller, Get, Module, Post, Status } from '@miiajs/core'
import { TestApp } from '@miiajs/testing'
import { ApiOperation, ApiTag, SwaggerModule, SwaggerService } from '../src/index.js'
import { swaggerUiDistPath } from '../src/swagger.service.js'

const CreateUserSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
})

@ApiTag('Users')
@Controller('/users')
class UserController {
  @Get('/')
  @ApiOperation({ summary: 'List users' })
  list(_ctx: RequestContext) {
    return []
  }

  @Post('/', { body: CreateUserSchema })
  @Status(201)
  @ApiOperation({ summary: 'Create user' })
  create(_ctx: RequestContext) {
    return { id: '1' }
  }

  @Get('/:id')
  findOne(_ctx: RequestContext) {
    return { id: '1' }
  }
}

@Module({
  imports: [SwaggerModule.configure({ title: 'Test API', version: '1.0.0' })],
  controllers: [UserController],
})
class AppModule {}

describe('SwaggerModule', () => {
  it('exports SwaggerService and leaves global unset by default', () => {
    const configured = SwaggerModule.configure({ title: 'Test API', version: '1.0.0' })
    expect(configured.exports).toEqual([SwaggerService])
    expect(configured.global).toBeUndefined()
    expect(SwaggerModule.configure({ title: 'Test API', version: '1.0.0' }, { global: true }).global).toBe(true)
  })

  it('serves the OpenAPI spec at /docs/json', async () => {
    const app = await TestApp.create(AppModule).compile()

    const res = await app.request('GET', '/docs/json')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')

    const spec = await res.json()
    expect(spec.openapi).toBe('3.1.0')
    expect(spec.info.title).toBe('Test API')
    expect(spec.paths['/users']).toBeDefined()
    expect(spec.paths['/users'].get.summary).toBe('List users')
    expect(spec.paths['/users'].post.requestBody).toBeDefined()
    expect(spec.paths['/users/{id}']).toBeDefined()

    await app.close()
  })

  it('serves Swagger UI assets at /docs', async () => {
    const app = await TestApp.create(AppModule).compile()

    const res = await app.request('GET', '/docs/')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')

    const html = await res.text()
    expect(html).toContain('swagger-ui')

    const initRes = await app.request('GET', '/docs/swagger-initializer.js')
    expect(initRes.status).toBe(200)
    expect(initRes.headers.get('content-type')).toBe('application/javascript')
    const initJs = await initRes.text()
    expect(initJs).toContain('/docs/json')

    await app.close()
  })

  it('keeps the headers a global middleware sets on its own endpoints', async () => {
    const app = await TestApp.create(AppModule)
      .use(async (ctx, next) => {
        ctx.res.header('X-Request-Id', 'r1')
        await next()
      })
      .compile()

    const specRes = await app.request('GET', '/docs/json')
    expect(specRes.status).toBe(200)
    expect(specRes.headers.get('x-request-id')).toBe('r1')
    expect(specRes.headers.get('content-type')).toBe('application/json')
    expect((await specRes.json()).info.title).toBe('Test API')

    const initRes = await app.request('GET', '/docs/swagger-initializer.js')
    expect(initRes.headers.get('x-request-id')).toBe('r1')
    expect(initRes.headers.get('content-type')).toBe('application/javascript')

    await app.close()
  })

  it('honors custom path and uiPath options', async () => {
    @Module({
      imports: [
        SwaggerModule.configure({
          title: 'Test',
          version: '1.0.0',
          path: '/api-spec',
          uiPath: '/api-docs',
        }),
      ],
      controllers: [UserController],
    })
    class CustomPathsModule {}

    const app = await TestApp.create(CustomPathsModule).compile()

    const specRes = await app.request('GET', '/api-spec')
    expect(specRes.status).toBe(200)

    const uiRes = await app.request('GET', '/api-docs/')
    expect(uiRes.status).toBe(200)

    const initRes = await app.request('GET', '/api-docs/swagger-initializer.js')
    const initJs = await initRes.text()
    expect(initJs).toContain('/api-spec')

    await app.close()
  })

  it('does not serve UI when ui: false', async () => {
    @Module({
      imports: [SwaggerModule.configure({ title: 'Test', version: '1.0.0', ui: false })],
      controllers: [UserController],
    })
    class NoUiModule {}

    const app = await TestApp.create(NoUiModule).compile()

    const specRes = await app.request('GET', '/docs/json')
    expect(specRes.status).toBe(200)

    const uiRes = await app.request('GET', '/docs')
    expect(uiRes.status).toBe(404)

    await app.close()
  })

  it('swagger routes receive global middleware but skip global guards', async () => {
    const mwCalls: string[] = []
    let guardCalls = 0

    class BlockingGuard implements CanActivate {
      canActivate(_ctx: RequestContext): boolean {
        guardCalls++
        return false
      }
    }

    const app = await TestApp.create(AppModule)
      .use(async (_ctx, next) => {
        mwCalls.push('global-mw')
        await next()
      })
      .useGuard(BlockingGuard)
      .compile()

    // Swagger spec endpoint: global middleware runs (observability), guard does NOT (UI stays reachable)
    const specRes = await app.request('GET', '/docs/json')
    expect(specRes.status).toBe(200)
    expect(mwCalls).toEqual(['global-mw'])
    expect(guardCalls).toBe(0)

    // Regular route: both middleware and guard run
    const usersRes = await app.request('GET', '/users')
    expect(usersRes.status).toBe(403)
    expect(mwCalls).toEqual(['global-mw', 'global-mw'])
    expect(guardCalls).toBe(1)

    await app.close()
  })

  it('keeps its own endpoints and the spec paths outside the app-level global prefix', async () => {
    const app = await TestApp.create(AppModule).setGlobalPrefix('/api').compile()

    const specRes = await app.request('GET', '/docs/json')
    expect(specRes.status).toBe(200)

    const uiRes = await app.request('GET', '/docs/')
    expect(uiRes.status).toBe(200)

    // Body check, not just status: without skipGlobalPrefix this path falls through
    // to the `${uiPath}/*` wildcard, which still answers 200 with swagger-ui-dist's
    // stock initializer pointed at petstore.swagger.io.
    const initRes = await app.request('GET', '/docs/swagger-initializer.js')
    expect(initRes.status).toBe(200)
    const initJs = await initRes.text()
    expect(initJs).toContain('/docs/json')

    const spec = await specRes.json()
    expect(spec.paths['/users']).toBeDefined()
    expect(spec.paths['/api/users']).toBeUndefined()

    // The spec stays clean, but the route itself lives under the prefix
    const usersRes = await app.request('GET', '/api/users')
    expect(usersRes.status).toBe(200)

    await app.close()
  })

  it('generates spec paths with the module-level prefix applied to controllers', async () => {
    @Module({ prefix: '/api/v1', controllers: [UserController] })
    class ApiModule {}

    @Module({
      imports: [ApiModule, SwaggerModule.configure({ title: 'Prefixed', version: '1.0.0' })],
    })
    class PrefixedApp {}

    const app = await TestApp.create(PrefixedApp).compile()

    const res = await app.request('GET', '/docs/json')
    expect(res.status).toBe(200)

    const spec = await res.json()
    expect(spec.paths['/api/v1/users']).toBeDefined()
    expect(spec.paths['/api/v1/users/{id}']).toBeDefined()
    // Unprefixed path must NOT be present - this is the regression guard
    expect(spec.paths['/users']).toBeUndefined()

    await app.close()
  })
})

describe('SwaggerModule without swagger-ui-dist', () => {
  const missing = '[Miia] SwaggerModule serves the UI from swagger-ui-dist - install it, or pass ui: false'
  const options = { title: 'Test API', version: '1.0.0' }
  let root: string
  let swagger: typeof import('../src/index.js')

  // The sources in a directory of their own, where only the @miiajs packages can be found
  beforeAll(async () => {
    const packages = join(import.meta.dirname, '../..')
    root = mkdtempSync(join(tmpdir(), 'miia-swagger-'))
    cpSync(join(packages, 'swagger/src'), join(root, 'src'), { recursive: true })
    mkdirSync(join(root, 'node_modules/@miiajs'), { recursive: true })
    for (const name of ['core', 'serve-static']) {
      symlinkSync(join(packages, name), join(root, 'node_modules/@miiajs', name))
    }
    swagger = await import(join(root, 'src/index.ts'))
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('starts and serves the spec with ui: false', async () => {
    @Module({
      imports: [swagger.SwaggerModule.configure({ ...options, ui: false })],
      controllers: [UserController],
    })
    class SpecOnlyModule {}

    const app = await TestApp.create(SpecOnlyModule).compile()

    const specRes = await app.request('GET', '/docs/json')
    expect(specRes.status).toBe(200)
    expect((await specRes.json()).paths['/users']).toBeDefined()
    expect((await app.request('GET', '/docs/')).status).toBe(404)

    await app.close()
  })

  it('fails the start when the UI is on, and says what to do', async () => {
    const error = await TestApp.create(swagger.SwaggerModule.configure(options))
      .compile()
      .catch((e) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe(missing)
    expect(error.cause.message).toContain('swagger-ui-dist')
  })

  it('keeps the error of the resolver as the cause', () => {
    const cause = new Error('not found')
    const fail = () => {
      throw cause
    }

    expect(() => swaggerUiDistPath(fail)).toThrow(expect.objectContaining({ message: missing, cause }))
  })
})
