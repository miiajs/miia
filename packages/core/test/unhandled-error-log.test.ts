import { describe, expect, it } from 'bun:test'
import type { Middleware, MiiaOptions } from '../src/index.js'
import { Miia } from '../src/index.js'
import { errorTrace } from '../src/logger.js'

interface Logged {
  message: string
  trace?: string
  context?: string
  error?: unknown
}

function appLogging(options: MiiaOptions = {}): { app: Miia; logged: Logged[] } {
  const logged: Logged[] = []
  const logger = {
    log() {},
    warn() {},
    error(message: string, trace?: string, context?: string, error?: unknown) {
      logged.push({ message, trace, context, error })
    },
  }
  return { app: new Miia({ logger, shutdownHooks: false, ...options }), logged }
}

const passThrough: Middleware = (_ctx, next) => next()

function fail(): never {
  throw new Error('boom')
}

describe('the message of an unhandled error', () => {
  async function messageOf(
    path: string,
    { method = 'GET', use = [], ...options }: MiiaOptions & { method?: string; use?: Middleware[] } = {},
  ): Promise<string> {
    const { app, logged } = appLogging(options)
    app
      .use(...use)
      .addRoute('GET', '/', fail)
      .addRoute('GET', '/users/:id', fail)
      .addRoute('POST', '/users', async () => fail())
      .addRoute('GET', '/files/*', fail)
    const res = await app.fetch(new Request(`http://localhost${path}`, { method }))
    expect(res.status).toBe(500)
    expect(logged).toHaveLength(1)
    expect(logged[0].context).toBe('RequestHandler')
    expect(JSON.stringify([logged[0].message, logged[0].trace])).not.toContain('s3cret')
    return logged[0].message
  }

  for (const [name, use] of [
    ['no middleware', []],
    ['global middleware', [passThrough]],
  ] as const) {
    it(`names the method and the pattern of the route, never the path or the query - ${name}`, async () => {
      const options = { use: [...use] }
      expect(await messageOf('/users/s3cret?token=s3cret', options)).toBe('Unhandled error in GET /users/:id')
      expect(await messageOf('/files/a/s3cret.txt', options)).toBe('Unhandled error in GET /files/*')
      expect(await messageOf('/?token=s3cret', options)).toBe('Unhandled error in GET /')
      expect(await messageOf('/users/', { ...options, method: 'POST' })).toBe('Unhandled error in POST /users')
    })
  }

  it('has the global prefix', async () => {
    const options = { globalPrefix: '/api' }
    expect(await messageOf('/api/users/s3cret', options)).toBe('Unhandled error in GET /api/users/:id')
  })

  it('names the GET route that answers a HEAD', async () => {
    expect(await messageOf('/users/s3cret', { method: 'HEAD' })).toBe('Unhandled error in HEAD /users/:id')
  })

  it('says so when no route matches: a global middleware threw', async () => {
    const use = [fail]
    expect(await messageOf('/reset/s3cret?token=s3cret', { use })).toBe('Unhandled error in GET (no route)')
    expect(await messageOf('/users/s3cret', { use })).toBe('Unhandled error in GET /users/:id')
  })
})

describe('what the logger gets with an unhandled error', () => {
  async function logOf(thrown: unknown): Promise<Logged> {
    const { app, logged } = appLogging()
    app.addRoute('GET', '/', () => {
      throw thrown
    })
    expect((await app.fetch(new Request('http://localhost/'))).status).toBe(500)
    expect(logged).toHaveLength(1)
    return logged[0]
  }

  it('the stack with its causes, and the thrown value itself', async () => {
    const error = new Error('Failed query', { cause: Object.assign(new Error('duplicate key'), { code: '23505' }) })
    const logged = await logOf(error)
    expect(logged.trace).toStartWith('Error: Failed query\n')
    expect(logged.trace).toContain('\n[cause]: (23505) Error: duplicate key\n')
    expect(logged.error).toBe(error)
  })

  it('a value with no string form still ends in the 500', async () => {
    const thrown = Object.create(null)
    const logged = await logOf(thrown)
    expect(logged.trace).toBe('(an error that cannot be printed)')
    expect(logged.error).toBe(thrown)
  })

  it('an error whose getters throw still ends in the 500', async () => {
    const thrown = Object.defineProperty(new Error('boom'), 'cause', { get: fail })
    const logged = await logOf(thrown)
    expect(logged.trace).toBe(thrown.stack)
    expect(logged.error).toBe(thrown)
  })
})

describe('errorTrace()', () => {
  /** `text` as the stack, so the whole trace can be compared. */
  function error(text: string, fields: Record<string, unknown> = {}): Error {
    return Object.assign(new Error(text), { stack: text }, fields)
  }

  function chain(length: number): Error {
    let last: Error | undefined
    for (let i = length; i > 0; i--) last = error(`e${i}`, last === undefined ? {} : { cause: last })
    return last!
  }

  it('is the stack alone without a cause and a code', () => {
    expect(errorTrace(error('top'))).toBe('top')
    const real = new Error('real')
    expect(errorTrace(real)).toBe(real.stack!)
  })

  it('is the value as a string when it is not an Error', () => {
    expect(errorTrace('text')).toBe('text')
    expect(errorTrace(undefined)).toBe('undefined')
    expect(errorTrace({ code: 1 })).toBe('[object Object]')
  })

  it('falls back to the name and message when there is no stack', () => {
    expect(errorTrace(Object.assign(new TypeError('no stack'), { stack: undefined }))).toBe('TypeError: no stack')
  })

  it('puts the code in front of each error that has one', () => {
    const cause = error('cause', { code: 'ECONNREFUSED', cause: error('root', { code: 11000 }) })
    expect(errorTrace(error('top', { cause }))).toBe('top\n[cause]: (ECONNREFUSED) cause\n[cause]: (11000) root')
    expect(errorTrace(error('top', { code: 'ERR_TOP' }))).toBe('(ERR_TOP) top')
  })

  it('prints no code that is not one word or a number', () => {
    for (const code of ['two\nlines', 'two words', '', {}, null, true]) {
      expect(errorTrace(error('top', { code }))).toBe('top')
    }
  })

  it('prints no other field of an error', () => {
    const cause = error('duplicate key', { detail: 'Key (email)=(a@b.c) already exists.' })
    expect(errorTrace(error('top', { cause }))).toBe('top\n[cause]: duplicate key')
  })

  it('prints a cause that is not an Error, and stops there', () => {
    expect(errorTrace(error('top', { cause: 'timeout' }))).toBe('top\n[cause]: timeout')
    expect(errorTrace(error('top', { cause: null }))).toBe('top\n[cause]: null')
  })

  it('stops after five causes', () => {
    expect(errorTrace(chain(8))).toBe('e1\n[cause]: e2\n[cause]: e3\n[cause]: e4\n[cause]: e5\n[cause]: e6')
  })

  it('ends at a cycle', () => {
    const self = error('self')
    self.cause = self
    expect(errorTrace(self)).toBe('self')

    const first = error('first')
    first.cause = error('second', { cause: first })
    expect(errorTrace(first)).toBe('first\n[cause]: second')
  })

  it('never throws: what was read before a getter that throws stays', () => {
    const throwing = (text: string, field: string) => Object.defineProperty(error(text), field, { get: fail })
    expect(errorTrace(throwing('top', 'code'))).toBe('(an error that cannot be printed)')
    expect(errorTrace(throwing('top', 'stack'))).toBe('(an error that cannot be printed)')
    expect(errorTrace(throwing('top', 'cause'))).toBe('top')
    expect(errorTrace(error('top', { cause: throwing('cause', 'code') }))).toBe('top')
    expect(errorTrace(error('top', { cause: throwing('cause', 'cause') }))).toBe('top\n[cause]: cause')
    expect(errorTrace(error('top', { cause: Object.create(null) }))).toBe('top')
    expect(errorTrace(Object.create(null))).toBe('(an error that cannot be printed)')
  })
})
