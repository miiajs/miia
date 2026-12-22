import { describe, expect, it } from 'bun:test'
import type { LoggerService, Middleware, RequestContext, ZodLike, ZodLikeIssue } from '../src/index.js'
import { Controller, cors, Get, HttpException, Miia, Module, UnprocessableException } from '../src/index.js'

// The details of an HttpException go into its JSON body: JSON carries no bigint, and a cycle or a toJSON() that throws
// does not serialize at all. The error response still goes out, with the app's headers, its status and its message.

/** A schema whose issue carries a bigint, as zod's `z.coerce.bigint().max(100n)` does. */
const bigQuery: ZodLike = {
  safeParse: () => ({
    success: false as const,
    error: { issues: [{ path: ['n'], message: 'Too big', code: 'too_big', maximum: 100n } as ZodLikeIssue] },
  }),
}

class ThrowingJson extends HttpException {
  constructor() {
    super(409, 'Conflict on purpose')
  }
  override toJSON(): Record<string, unknown> {
    throw new Error('toJSON failed')
  }
}

class EmptyJson extends HttpException {
  constructor() {
    super(418, 'Nothing to say')
  }
  override toJSON(): Record<string, unknown> {
    return undefined as never
  }
}

function cyclic(): Record<string, unknown> {
  const details: Record<string, unknown> = { a: 1 }
  details.self = details
  return details
}

const thrown: Record<string, () => unknown> = {
  bigint: () => new UnprocessableException('Has a bigint', { n: 1n }),
  cycle: () => new UnprocessableException('Has a cycle', cyclic()),
  throwing: () => new ThrowingJson(),
  empty: () => new EmptyJson(),
}

@Controller('/')
class ErrorsController {
  @Get(':kind')
  fail(ctx: RequestContext) {
    throw thrown[ctx.params.kind as string]!()
  }

  @Get('q/big', { query: bigQuery })
  query() {
    return { reached: true }
  }
}

@Module({ controllers: [ErrorsController] })
class AppModule {}

interface Answer {
  status: number
  type: string | null
  origin: string | null
  body: string
  warns: string[]
}

/** An app with or without a global middleware (CORS), and what it answered to one request. */
async function send(path: string, global: boolean, method = 'GET', extra?: Middleware): Promise<Answer> {
  const warns: string[] = []
  const logger: LoggerService = {
    log() {},
    error() {},
    warn(message) {
      warns.push(message)
    },
  }
  const app = new Miia({ logger, shutdownHooks: false }).register(AppModule)
  if (global) app.use(cors())
  if (extra) app.use(extra)
  try {
    const res = await app.fetch(
      new Request(`http://localhost${path}`, { method, headers: { Origin: 'http://a.test' } }),
    )
    return {
      status: res.status,
      type: res.headers.get('content-type'),
      origin: res.headers.get('access-control-allow-origin'),
      body: await res.text(),
      warns,
    }
  } finally {
    await app.destroy()
  }
}

for (const global of [false, true]) {
  describe(`error details that do not serialize as they are, ${global ? 'under a global middleware' : 'with no global middleware'}`, () => {
    const origin = global ? '*' : null

    it('a bigint goes out as a string, with the rest of the error, and nothing is logged', async () => {
      const answer = await send('/bigint', global)
      expect(answer.status).toBe(422)
      expect(answer.type).toBe('application/json')
      expect(answer.origin).toBe(origin)
      expect(JSON.parse(answer.body)).toEqual({
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: 'Has a bigint',
        details: { n: '1' },
      })
      expect(answer.warns).toEqual([])
    })

    it('a cycle: the error goes out without its details, and a warning is logged', async () => {
      const answer = await send('/cycle', global)
      expect(answer.status).toBe(422)
      expect(answer.type).toBe('application/json')
      expect(answer.origin).toBe(origin)
      expect(JSON.parse(answer.body)).toEqual({
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: 'Has a cycle',
      })
      expect(answer.warns).toHaveLength(1)
      expect(answer.warns[0]).toContain('The 422 error response did not serialize, sent without its details')
    })

    it('a toJSON() that throws: its status and message go out, and a warning is logged', async () => {
      const answer = await send('/throwing', global)
      expect(answer.status).toBe(409)
      expect(answer.type).toBe('application/json')
      expect(answer.origin).toBe(origin)
      expect(JSON.parse(answer.body)).toEqual({ statusCode: 409, error: 'Conflict', message: 'Conflict on purpose' })
      expect(answer.warns).toHaveLength(1)
      expect(answer.warns[0]).toContain('toJSON failed')
    })

    it('a toJSON() that gives nothing: its status and message go out, not an empty body', async () => {
      const answer = await send('/empty', global)
      expect(answer.status).toBe(418)
      expect(answer.type).toBe('application/json')
      expect(JSON.parse(answer.body)).toEqual({ statusCode: 418, error: 'Error', message: 'Nothing to say' })
      expect(answer.warns).toHaveLength(1)
    })

    it('a query schema whose issue holds a bigint: 422 with the issue, the bigint as a string', async () => {
      const answer = await send('/q/big', global)
      expect(answer.status).toBe(422)
      expect(answer.origin).toBe(origin)
      expect(JSON.parse(answer.body)).toEqual({
        statusCode: 422,
        error: 'Unprocessable Entity',
        message: 'Query validation failed',
        details: [{ path: ['n'], message: 'Too big', code: 'too_big', maximum: '100' }],
      })
      expect(answer.warns).toEqual([])
    })

    it('HEAD: the status, no body, nothing logged', async () => {
      const answer = await send('/cycle', global, 'HEAD')
      expect(answer.status).toBe(422)
      expect(answer.body).toBe('')
      expect(answer.warns).toEqual([])
    })
  })
}

describe('a middleware that catches the error', () => {
  it('gets the exception itself, its details untouched', async () => {
    const seen: unknown[] = []
    const answer = await send('/bigint', false, 'GET', async (_ctx, next) => {
      try {
        await next()
      } catch (error) {
        seen.push(error)
        throw error
      }
    })
    expect(answer.status).toBe(422)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeInstanceOf(UnprocessableException)
    expect((seen[0] as UnprocessableException).details).toEqual({ n: 1n })
  })
})
