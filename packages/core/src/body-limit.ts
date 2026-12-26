import { PayloadTooLargeException } from './exceptions.js'

/** Default framework body limit: 1 MiB. */
export const DEFAULT_BODY_LIMIT = 1_048_576

/**
 * An oversized body as an adapter or the runtime reports it. Contract with @miiajs/node-server and
 * @miiajs/uws-server: their body streams error with an Error named 'PayloadTooLargeError' (they do not
 * depend on core, so they cannot throw PayloadTooLargeException itself); Bun rejects with a plain Error.
 * `ctx.text()` / `ctx.json()` turn it into a PayloadTooLargeException; a body read from `ctx.req` rejects with it.
 */
export function isBodyLimitError(error: unknown): error is Error {
  return error instanceof Error && (error.name === 'PayloadTooLargeError' || isBunBodyLimitError(error))
}

/**
 * Bun rejects a body over `maxRequestBodySize` with a plain Error; this is the only way to recognise it. Core's own
 * listen() sets no such cap, an adapter over Bun.serve may.
 */
export function isBunBodyLimitError(error: unknown): error is Error {
  return error instanceof Error && error.message === 'Request body exceeded maxRequestBodySize'
}

/**
 * TransformStream that counts bytes and errors with PayloadTooLargeException
 * once `limit` is exceeded. Throwing inside transform() errors both sides:
 * the readable rejects the consumer (req.json()/req.text()/formData()), the
 * writable cancels the source stream.
 */
export function countingLimitStream(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > limit) throw new PayloadTooLargeException(`Request body exceeded ${limit} byte limit`)
      controller.enqueue(chunk)
    },
  })
}

const requestBodyUsed = Object.getOwnPropertyDescriptor(globalThis.Request?.prototype ?? {}, 'bodyUsed')?.get

/**
 * Whether `req` is the runtime's own Request with a body still there to count: not read, not locked. The getter of
 * `Request.prototype` is the brand check - an adapter's request proxy or a plain object throws there, even one with
 * `Request.prototype` in its chain, and `new Request()` could not take it.
 * @internal
 */
export function hasUncountedBody(req: Request): boolean {
  try {
    if (requestBodyUsed === undefined ? !(req instanceof Request) || req.bodyUsed : requestBodyUsed.call(req)) {
      return false
    }
  } catch {
    return false
  }
  const body = req.body
  return body !== null && !body.locked
}

/**
 * The body of `req`, erroring past `slot.limit` bytes. The limit is read on every chunk, so one lowered while the body
 * arrives counts what came before.
 *
 * The original is locked by the first read, not before (an eager `pipeThrough()` would lock it here): Deno neither
 * drains nor closes the connection of a locked body nobody reads, so a client that sends everything before it reads
 * the answer hangs, and a request handed to `app.fetch` stays usable for its owner when no handler read it.
 */
function countedBody(req: Request, slot: { limit: number }): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let total = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= req.body!.getReader()
        const { done, value } = await reader.read()
        if (!done) total += value.byteLength
        // At the end too: the limit may have been lowered after the last chunk was counted
        if (total > slot.limit) {
          const error = new PayloadTooLargeException(`Request body exceeded ${slot.limit} byte limit`)
          controller.error(error)
          reader.cancel(error).catch(() => {})
          return
        }
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel(reason) {
        return (reader ?? req.body!).cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}

/**
 * `req` with its body counted against `limit`, and a `_bodyLimit` accessor that moves it. The body stays with the
 * original until the copy is read; from then on the original reads `bodyUsed === true`.
 * @internal
 */
export function limitedRequest(req: Request, limit: number): Request {
  const slot = { limit }
  const limited = new Request(req, {
    body: countedBody(req, slot),
    // `duplex` is required for stream bodies but missing from RequestInit
    // typings under types: [node, bun, deno] - hence the cast.
    duplex: 'half',
  } as RequestInit)
  Object.defineProperty(limited, '_bodyLimit', {
    get: () => slot.limit,
    set: (value: number) => {
      slot.limit = value
    },
  })
  return limited
}
