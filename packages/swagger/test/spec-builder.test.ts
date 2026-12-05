import { describe, expect, it } from 'bun:test'
import { z } from 'zod'
import type { BodyReader, CanActivate, RequestContext } from '@miiajs/core'
import {
  BODY_READERS,
  Controller,
  createMethodDecorator,
  Delete,
  Get,
  GUARD_FACTORY,
  GUARD_RESPONSES,
  Post,
  setInMapMeta,
  SkipGuard,
  Status,
  UseGuard,
} from '@miiajs/core'
import {
  ApiBody,
  ApiExclude,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiSecurity,
  ApiTag,
  SpecBuilder,
} from '../src/index.js'

const CreateUserSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(6),
})

const SearchSchema = z.object({
  q: z.string().describe('Search query'),
  limit: z.number().int().optional(),
})

class MockGuard implements CanActivate {
  canActivate() {
    return true
  }
}

class AuthLikeGuard implements CanActivate {
  canActivate() {
    return true
  }
}
;(AuthLikeGuard as any)[GUARD_RESPONSES] = [401]

class RolesLikeGuard implements CanActivate {
  canActivate() {
    return true
  }
}
;(RolesLikeGuard as any)[GUARD_RESPONSES] = [{ status: 403, description: 'Role mismatch' }]

class GlobalLikeGuard implements CanActivate {
  canActivate() {
    return true
  }
}
;(GlobalLikeGuard as any)[GUARD_RESPONSES] = [429]

class RateLimitLikeFactory {}
class ScopedRateLimitLikeGuard implements CanActivate {
  canActivate() {
    return true
  }
}
;(ScopedRateLimitLikeGuard as any)[GUARD_FACTORY] = RateLimitLikeFactory
;(ScopedRateLimitLikeGuard as any)[GUARD_RESPONSES] = [429]

const MultipartLike = createMethodDecorator((_target, context) => {
  setInMapMeta<BodyReader>(context.metadata!, BODY_READERS, String(context.name), {
    contentType: 'multipart/form-data',
    read: async () => null,
    commit() {},
  })
})

const FileUploadJsonSchema = {
  type: 'object',
  properties: { file: { type: 'string', format: 'binary' } },
  required: ['file'],
}

describe('SpecBuilder', () => {
  it('should generate basic spec from controller', () => {
    @Controller('/users')
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}

      @Get('/:id')
      findOne(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], {
      title: 'Test API',
      version: '1.0.0',
    })

    expect(spec.openapi).toBe('3.1.0')
    expect(spec.info.title).toBe('Test API')
    expect(spec.paths['/users']).toBeDefined()
    expect(spec.paths['/users']).toHaveProperty('get')
    expect(spec.paths['/users/{id}']).toBeDefined()
    expect(spec.paths['/users/{id}']).toHaveProperty('get')
  })

  it('should auto-detect path params', () => {
    @Controller('/users')
    class UserController {
      @Get('/:id')
      findOne(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const params = spec.paths['/users/{id}'].get.parameters
    expect(params).toEqual([{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }])
  })

  it('should use @ApiTag for tags', () => {
    @ApiTag('Users', 'Admin')
    @Controller('/users')
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].get.tags).toEqual(['Users', 'Admin'])
    expect(spec.tags).toContainEqual({ name: 'Users' })
    expect(spec.tags).toContainEqual({ name: 'Admin' })
  })

  it('should fallback tag to controller name', () => {
    @Controller('/items')
    class ItemController {
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: ItemController, prefix: 'items' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/items'].get.tags).toEqual(['Item'])
  })

  it('should include @ApiOperation metadata', () => {
    @Controller('/users')
    class UserController {
      @ApiOperation({ summary: 'Get all users', description: 'Returns a list' })
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].get.summary).toBe('Get all users')
    expect(spec.paths['/users'].get.description).toBe('Returns a list')
  })

  it('should auto-extract body schema from the route body schema', () => {
    @Controller('/users')
    class UserController {
      @Post('/', { body: CreateUserSchema })
      @Status(201)
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const op = spec.paths['/users'].post
    expect(op.requestBody).toBeDefined()
    expect(op.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1 },
        email: { type: 'string', format: 'email' },
        password: { type: 'string', minLength: 6 },
      },
      required: ['name', 'email', 'password'],
    })
  })

  it('documents a subclass with the routes and schemas of its overrides', () => {
    const RenameSchema = z.object({ name: z.string() })

    @Controller('/base')
    class BaseController {
      @Post('/', { body: CreateUserSchema })
      create(_ctx: RequestContext) {}

      @Get('/:id', { query: SearchSchema })
      findOne(_ctx: RequestContext) {}
    }

    @Controller('/users')
    class UserController extends BaseController {
      @Post('/', { body: RenameSchema })
      override create(_ctx: RequestContext) {}

      @Get('/by-email/:email')
      override findOne(_ctx: RequestContext) {}
    }

    const info = { title: 'Test', version: '1.0.0' }
    const spec = new SpecBuilder().build([{ controller: UserController, prefix: 'users' }], info)

    expect(Object.keys(spec.paths).sort()).toEqual(['/users', '/users/by-email/{email}'])
    const body = spec.paths['/users'].post.requestBody.content['application/json'].schema
    expect(Object.keys(body.properties)).toEqual(['name'])
    const findOne = spec.paths['/users/by-email/{email}'].get
    expect(findOne.parameters).toEqual([{ name: 'email', in: 'path', required: true, schema: { type: 'string' } }])
    expect(findOne.responses['422']).toBeUndefined()

    const base = new SpecBuilder().build([{ controller: BaseController, prefix: 'base' }], info)
    expect(Object.keys(base.paths).sort()).toEqual(['/base', '/base/{id}'])
    const baseBody = base.paths['/base'].post.requestBody.content['application/json'].schema
    expect(Object.keys(baseBody.properties)).toEqual(['name', 'email', 'password'])
    expect(base.paths['/base/{id}'].get.parameters.map((p: { name: string }) => p.name)).toEqual(['id', 'q', 'limit'])
    expect(base.paths['/base/{id}'].get.responses['422']).toBeDefined()
  })

  it('should support multipart/form-data via @ApiBody options', () => {
    @Controller('/users')
    class UserController {
      @Post('/:id/avatar')
      @ApiBody(
        {
          type: 'object',
          properties: { file: { type: 'string', format: 'binary' } },
          required: ['file'],
        },
        { contentType: 'multipart/form-data' },
      )
      upload(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const op = spec.paths['/users/{id}/avatar'].post
    expect(op.requestBody).toBeDefined()
    expect(op.requestBody.required).toBe(true)
    expect(op.requestBody.content['multipart/form-data']).toBeDefined()
    expect(op.requestBody.content['multipart/form-data'].schema).toEqual({
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    })
    expect(op.requestBody.content['application/json']).toBeUndefined()
  })

  it('should respect required:false and description in @ApiBody options', () => {
    @Controller('/users')
    class UserController {
      @Post('/')
      @ApiBody(CreateUserSchema, { required: false, description: 'Optional payload' })
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const op = spec.paths['/users'].post
    expect(op.requestBody.required).toBe(false)
    expect(op.requestBody.description).toBe('Optional payload')
    expect(op.requestBody.content['application/json']).toBeDefined()
  })

  it('should use custom status from @Status', () => {
    @Controller('/users')
    class UserController {
      @Post('/', { body: CreateUserSchema })
      @Status(201)
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].post.responses['201']).toBeDefined()
    expect(spec.paths['/users'].post.responses['201'].description).toBe('Created')
  })

  it('should document 200 for a POST without @Status', () => {
    @Controller('/users')
    class UserController {
      @Post('/')
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const responses = spec.paths['/users'].post.responses
    expect(responses['200'].description).toBe('OK')
    expect(responses['201']).toBeUndefined()
  })

  it('should auto-add 422 when validation is present', () => {
    @Controller('/users')
    class UserController {
      @Post('/', { body: CreateUserSchema })
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].post.responses['422']).toEqual({ description: 'Unprocessable Entity' })
  })

  it('should document the route body schema as application/json', () => {
    @Controller('/users')
    class UserController {
      @Post('/', { body: CreateUserSchema })
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const requestBody = spec.paths['/users'].post.requestBody
    expect(requestBody.required).toBe(true)
    expect(Object.keys(requestBody.content)).toEqual(['application/json'])
    expect(requestBody.content['application/json'].schema.required).toEqual(['name', 'email', 'password'])
  })

  it('should take the content type from the body reader registered for the route', () => {
    @Controller('/uploads')
    class UploadController {
      @Post('/', { body: z.object({ title: z.string() }) })
      @MultipartLike()
      upload(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UploadController, prefix: 'uploads' }], {
      title: 'Test',
      version: '1.0.0',
    })

    const requestBody = spec.paths['/uploads'].post.requestBody
    expect(Object.keys(requestBody.content)).toEqual(['multipart/form-data'])
    expect(requestBody.content['multipart/form-data'].schema).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    })
  })

  it('should let @ApiBody override the route body schema and content type in either decorator order', () => {
    @Controller('/uploads')
    class UploadController {
      @ApiBody(FileUploadJsonSchema, { contentType: 'multipart/form-data' })
      @Post('/above', { body: CreateUserSchema })
      above(_ctx: RequestContext) {}

      @Post('/below', { body: CreateUserSchema })
      @ApiBody(FileUploadJsonSchema, { contentType: 'multipart/form-data' })
      below(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UploadController, prefix: 'uploads' }], {
      title: 'Test',
      version: '1.0.0',
    })

    const above = spec.paths['/uploads/above'].post
    const below = spec.paths['/uploads/below'].post
    expect(above.requestBody).toEqual({
      required: true,
      content: { 'multipart/form-data': { schema: FileUploadJsonSchema } },
    })
    expect(below.requestBody).toEqual(above.requestBody)
    expect(below.responses).toEqual(above.responses)
  })

  it('should add 422 for each schema the route validates against', () => {
    @Controller('/items')
    class ItemController {
      @Post('/', { body: CreateUserSchema })
      create(_ctx: RequestContext) {}

      @Get('/', { query: SearchSchema })
      search(_ctx: RequestContext) {}

      @Delete('/:id', { params: z.object({ id: z.string().uuid() }) })
      remove(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: ItemController, prefix: 'items' }], { title: 'Test', version: '1.0.0' })

    const unprocessable = { description: 'Unprocessable Entity' }
    expect(spec.paths['/items'].post.responses['422']).toEqual(unprocessable)
    expect(spec.paths['/items'].get.responses['422']).toEqual(unprocessable)
    expect(spec.paths['/items/{id}'].delete.responses['422']).toEqual(unprocessable)
  })

  it('should not add 422 for @ApiBody alone, since it does not validate', () => {
    @Controller('/auth')
    class AuthController {
      @Post('/login')
      @ApiBody(CreateUserSchema)
      login(_ctx: RequestContext) {}

      @Post('/register', { body: CreateUserSchema })
      @ApiBody(CreateUserSchema, { description: 'New account' })
      register(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: AuthController, prefix: 'auth' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/auth/login'].post.requestBody).toBeDefined()
    expect(spec.paths['/auth/login'].post.responses['422']).toBeUndefined()
    expect(spec.paths['/auth/register'].post.responses['422']).toEqual({ description: 'Unprocessable Entity' })
  })

  it('should keep an explicit @ApiResponse(422) on a route with only @ApiBody', () => {
    @Controller('/auth')
    class AuthController {
      @ApiResponse(422, { description: 'Rejected by the auth provider' })
      @Post('/login')
      @ApiBody(CreateUserSchema)
      login(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: AuthController, prefix: 'auth' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/auth/login'].post.responses['422']).toEqual({ description: 'Rejected by the auth provider' })
  })

  it('should not add responses for a guard that declares none', () => {
    @Controller('/users')
    @UseGuard(MockGuard)
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(Object.keys(spec.paths['/users'].get.responses)).toEqual(['200'])
  })

  it('should add the statuses a guard declares', () => {
    @Controller('/users')
    @UseGuard(AuthLikeGuard)
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}

      @Get('/roles')
      @UseGuard(RolesLikeGuard)
      roles(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].get.responses['401']).toEqual({ description: 'Unauthorized' })
    expect(spec.paths['/users/roles'].get.responses['401']).toEqual({ description: 'Unauthorized' })
    expect(spec.paths['/users/roles'].get.responses['403']).toEqual({ description: 'Role mismatch' })
  })

  it('should add statuses declared by global guards', () => {
    @Controller('/users')
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}

      @Get('/open')
      @SkipGuard(GlobalLikeGuard)
      open(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' }, [
      GlobalLikeGuard,
    ])

    expect(spec.paths['/users'].get.responses['429']).toEqual({ description: 'Too Many Requests' })
    expect(spec.paths['/users/open'].get.responses['429']).toBeUndefined()
  })

  it('should drop statuses of skipped guards, including factory-wrapped ones', () => {
    @Controller('/users')
    @UseGuard(AuthLikeGuard, ScopedRateLimitLikeGuard)
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}

      @Get('/free')
      @SkipGuard(AuthLikeGuard, RateLimitLikeFactory)
      free(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(Object.keys(spec.paths['/users'].get.responses)).toEqual(['200', '401', '429'])
    expect(Object.keys(spec.paths['/users/free'].get.responses)).toEqual(['200'])
  })

  it('should let an explicit @ApiResponse win over a guard status', () => {
    @Controller('/users')
    @UseGuard(AuthLikeGuard)
    class UserController {
      @ApiResponse(401, { description: 'Token expired' })
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].get.responses['401']).toEqual({ description: 'Token expired' })
  })

  it('should skip the default success response when an explicit one is declared', () => {
    @Controller('/users')
    class UserController {
      @ApiResponse(202, { description: 'Accepted for processing' })
      @Post('/')
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(Object.keys(spec.paths['/users'].post.responses)).toEqual(['202'])
  })

  it('should omit content for statuses that carry no body', () => {
    @Controller('/users')
    class UserController {
      @Get('/:id')
      @Status(204)
      remove(_ctx: RequestContext) {}

      @Get('/legacy')
      @Status(302)
      legacy(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users/{id}'].get.responses['204']).toEqual({ description: 'No Content' })
    expect(spec.paths['/users/legacy'].get.responses['302']).toEqual({ description: 'Found' })
  })

  it('should describe a status by the reason phrase core answers with', () => {
    @Controller('/users')
    class UserController {
      @ApiResponse(303)
      @ApiResponse(503)
      @ApiResponse(299)
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })
    const responses = spec.paths['/users'].get.responses

    expect(responses['303'].description).toBe('See Other')
    expect(responses['503'].description).toBe('Service Unavailable')
    expect(responses['299'].description).toBe('Response')
  })

  it('should include explicit @ApiResponse', () => {
    @Controller('/users')
    class UserController {
      @ApiResponse(200, { description: 'Success', schema: z.object({ id: z.string() }) })
      @ApiResponse(404, { description: 'User not found' })
      @Get('/:id')
      findOne(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const responses = spec.paths['/users/{id}'].get.responses
    expect(responses['200'].description).toBe('Success')
    expect(responses['200'].content['application/json'].schema).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    })
    expect(responses['404'].description).toBe('User not found')
  })

  it('should include @ApiSecurity', () => {
    @ApiSecurity('bearer')
    @Controller('/users')
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users'].get.security).toEqual([{ bearer: [] }])
  })

  it('should auto-extract query params from the route query schema', () => {
    @Controller('/search')
    class SearchController {
      @Get('/', { query: SearchSchema })
      search(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: SearchController, prefix: 'search' }], {
      title: 'Test',
      version: '1.0.0',
    })

    const params = spec.paths['/search'].get.parameters
    expect(params).toContainEqual({
      name: 'q',
      in: 'query',
      required: true,
      description: 'Search query',
      schema: { type: 'string', description: 'Search query' },
    })
    expect(params).toContainEqual({
      name: 'limit',
      in: 'query',
      schema: { type: 'integer' },
    })
  })

  it('should exclude class with @ApiExclude', () => {
    @ApiExclude()
    @Controller('/internal')
    class InternalController {
      @Get('/')
      status(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: InternalController, prefix: 'internal' }], {
      title: 'Test',
      version: '1.0.0',
    })

    expect(spec.paths).toEqual({})
  })

  it('should exclude method with @ApiExclude', () => {
    @Controller('/users')
    class UserController {
      @Get('/')
      list(_ctx: RequestContext) {}

      @ApiExclude()
      @Get('/debug')
      debug(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/users']).toBeDefined()
    expect(spec.paths['/users/debug']).toBeUndefined()
  })

  it('should explicit @ApiParam override auto-inferred', () => {
    @Controller('/users')
    class UserController {
      @ApiParam('id', { description: 'User UUID', schema: { type: 'string', format: 'uuid' } })
      @Get('/:id')
      findOne(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: UserController, prefix: 'users' }], { title: 'Test', version: '1.0.0' })

    const params = spec.paths['/users/{id}'].get.parameters
    expect(params).toHaveLength(1)
    expect(params[0]).toEqual({
      name: 'id',
      in: 'path',
      required: true,
      description: 'User UUID',
      schema: { type: 'string', format: 'uuid' },
    })
  })

  it('should include securitySchemes and servers from options', () => {
    @Controller('/')
    class TestCtrl {
      @Get('/')
      index(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: TestCtrl, prefix: '' }], {
      title: 'Test',
      version: '1.0.0',
      servers: [{ url: 'https://api.example.com', description: 'Production' }],
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
    })

    expect(spec.servers).toEqual([{ url: 'https://api.example.com', description: 'Production' }])
    expect(spec.components.securitySchemes.bearer).toEqual({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' })
  })

  it('should lift $defs into components and reuse them across routes', () => {
    const Inner = z.object({ v: z.string() }).meta({ id: 'Inner' })

    @Controller('/things')
    class ThingController {
      @Post('/', { body: z.object({ inner: Inner }) })
      create(_ctx: RequestContext) {}

      @ApiResponse(200, { schema: z.object({ inner: Inner }) })
      @Get('/:id')
      findOne(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: ThingController, prefix: 'things' }], { title: 'Test', version: '1.0.0' })

    expect(Object.keys(spec.components.schemas)).toEqual(['Inner'])
    expect(spec.components.schemas.Inner).toEqual({
      type: 'object',
      properties: { v: { type: 'string' } },
      required: ['v'],
    })
    expect(spec.paths['/things'].post.requestBody.content['application/json'].schema.properties.inner).toEqual({
      $ref: '#/components/schemas/Inner',
    })
    expect(spec.paths['/things/{id}'].get.responses['200'].content['application/json'].schema.properties.inner).toEqual(
      {
        $ref: '#/components/schemas/Inner',
      },
    )
  })

  it('should register a recursive body as a component', () => {
    const Node: any = z.object({
      name: z.string(),
      get children() {
        return z.array(Node)
      },
    })

    @Controller('/trees')
    class TreeController {
      @Post('/', { body: Node })
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: TreeController, prefix: 'trees' }], { title: 'Test', version: '1.0.0' })

    const ref = '#/components/schemas/TreeController_create_Body'
    expect(spec.paths['/trees'].post.requestBody.content['application/json'].schema).toEqual({ $ref: ref })
    expect(spec.components.schemas.TreeController_create_Body.properties.children.items).toEqual({ $ref: ref })
  })

  it('should keep query params visible for a recursive schema', () => {
    const Node: any = z.object({
      name: z.string(),
      get children() {
        return z.array(Node)
      },
    })

    @Controller('/trees')
    class TreeController {
      @Get('/', { query: Node })
      search(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: TreeController, prefix: 'trees' }], { title: 'Test', version: '1.0.0' })

    expect(spec.paths['/trees'].get.parameters.map((p: any) => p.name)).toEqual(['name', 'children'])
    expect(spec.paths['/trees'].get.parameters[1].schema.items).toEqual({
      $ref: '#/components/schemas/TreeController_search_Query',
    })
  })

  it('should not mutate a raw JSON Schema passed to @ApiBody', () => {
    const raw = { type: 'object', $defs: { Tag: { type: 'string' } }, properties: { tag: { $ref: '#/$defs/Tag' } } }
    const snapshot = JSON.stringify(raw)

    @Controller('/posts')
    class PostController {
      @Post('/')
      @ApiBody(raw)
      create(_ctx: RequestContext) {}
    }

    const builder = new SpecBuilder()
    const spec = builder.build([{ controller: PostController, prefix: 'posts' }], { title: 'Test', version: '1.0.0' })

    expect(JSON.stringify(raw)).toBe(snapshot)
    expect(spec.paths['/posts'].post.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      properties: { tag: { $ref: '#/components/schemas/Tag' } },
    })
    expect(spec.components.schemas.Tag).toEqual({ type: 'string' })
  })
})
