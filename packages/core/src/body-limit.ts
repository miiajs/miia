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

/** Bun rejects an oversized body with a plain Error; this is the only way to recognise it. */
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
  return countingStream({ limit })
}

/** countingLimitStream with a limit read from `slot` on every chunk, so it can be lowered while the body is read. */
function countingStream(slot: { limit: number }): TransformStream<Uint8Array, Uint8Array> {
  let total = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > slot.limit) throw new PayloadTooLargeException(`Request body exceeded ${slot.limit} byte limit`)
      controller.enqueue(chunk)
    },
  })
}

/**
 * Re-wraps a Request whose body has no Content-Length (chunked) so its body
 * stream errors past `ceiling` bytes. The returned Request has a `_bodyLimit`
 * slot that lowers the limit, which core narrows to the matched route's own.
 * CL-framed requests are returned as-is: the runtime enforces Content-Length
 * framing and the per-route check rejects oversized declared lengths. So is a
 * request whose body is already read or locked. Used by Miia.listen()'s Deno
 * branch, where the runtime has no native body size limit.
 */
export function applyBodyCeiling(req: Request, ceiling: number): Request {
  // Content-Length first: on Deno `req.body` makes a stream, which a CL-framed body read with `json()` never needs
  if (req.headers.has('content-length') || req.body === null) return req
  // A locked body that nobody read is not `bodyUsed` on Node and Deno, and pipeThrough() would throw on it
  if (req.bodyUsed || req.body.locked) return req
  return limitedRequest(req, ceiling)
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
 * `req` with its body counted against `limit`, and a `_bodyLimit` accessor that lowers it. The original's body is
 * taken: it reads `bodyUsed === true` once the copy is read.
 * @internal
 */
export function limitedRequest(req: Request, limit: number): Request {
  const slot = { limit }
  const limited = new Request(req, {
    body: req.body!.pipeThrough(countingStream(slot)),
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
