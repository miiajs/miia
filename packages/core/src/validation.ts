import { HttpException, UnprocessableException } from './exceptions.js'
import { routeThrew } from './response.js'
import type { BodyReader, Middleware, RequestContext, RouteOptions } from './types.js'

/** The reader a body schema uses when no package registered one for the handler. */
export const jsonBodyReader: BodyReader = {
  contentType: 'application/json',
  // Malformed JSON is already a 400 HttpException and passes through, as does an
  // oversized body, which ctx.text() turns into a 413 PayloadTooLargeException.
  // Only an unexpected read failure becomes null (-> 422).
  read: (ctx) =>
    ctx.json().catch((e: unknown) => {
      if (e instanceof HttpException) throw e
      return null
    }),
  commit: (ctx, data) => ctx._setBody(data),
}

/**
 * undefined when the route declares no schema, so it keeps its middleware-free fast path. A failure of its own marks the
 * route as thrown, one that comes back from next() is not its.
 */
export function createValidationMiddleware(schemas: RouteOptions, reader: BodyReader): Middleware | undefined {
  const { params, query, body } = schemas
  if (!params && !query && !body) return undefined

  const checkUrl = (ctx: RequestContext): void => {
    if (params) {
      const result = params.safeParse(ctx.params)
      if (!result.success) throw new UnprocessableException('Params validation failed', result.error.issues)
      ctx.params = result.data
    }
    if (query) {
      const result = query.safeParse(ctx.query)
      if (!result.success) throw new UnprocessableException('Query validation failed', result.error.issues)
      ctx.query = result.data
    }
  }

  if (!body) {
    return (ctx, next) => {
      try {
        checkUrl(ctx)
      } catch (error) {
        routeThrew(ctx.res)
        throw error
      }
      return next()
    }
  }

  return async (ctx, next) => {
    try {
      checkUrl(ctx)
      const result = body.safeParse(await reader.read(ctx))
      if (!result.success) throw new UnprocessableException('Body validation failed', result.error.issues)
      reader.commit(ctx, result.data)
    } catch (error) {
      routeThrew(ctx.res)
      throw error
    }
    await next()
  }
}
