/**
 * @miiajs/node-server - a node:http server for a fetch handler (`app.listen(port, serve)`).
 *
 * - Lazy Request proxy: a plain object with getters over IncomingMessage. Headers, signal and the real Request
 *   (a streamed body, `blob()`, `formData()`, `clone()`) are built on first access.
 * - A body with Content-Length <= `bufferThreshold` is read into one `Uint8Array` and decoded straight into
 *   `text()`, `json()`, `arrayBuffer()` and `bytes()`, with no real Request; a larger or chunked one is streamed.
 * - LightResponse: the adapter's Response class. `serve()` hands it to core through `setResponseClass` once it
 *   listens, and it is exported. A string, null or Uint8Array body stays a `[status, body, headers]` tuple written
 *   with `writeHead()` + `end()`, with no Promise when the handler returns synchronously. A Response the app builds
 *   itself goes out through the uncached path. `app.listen(port, serve)` is the only way core gets the class.
 * - A declared Content-Length over `maxBodySize` gets a 413 before the handler runs, unless the handler limits bodies
 *   itself (`fetchBodyLimit`), as core does: its 413 has the headers of the global middleware. A body left unread is
 *   drained once the response is done, so the connection is kept.
 *
 * The `_bodyLimit` slot: a request whose body declares no valid Content-Length, or one over `maxBodySize`, carries the
 * cap its stream is held to, `maxBodySize` or null for none. After routing @miiajs/core narrows it to the matched
 * route's limit (`Math.min`), or lifts it to Infinity for a route without one, and the stream reads it on every chunk,
 * so bytes that came before the narrowing count. Past it the stream errors with an Error named 'PayloadTooLargeError'
 * (this package does not depend on core), which core answers with a 413.
 */

import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { finished } from 'node:stream'

// ─── Symbols ─────────────────────────────────────────────────

/** Marker for LightResponse cached tuple: [status, body, headers] */
const CACHE = Symbol('responseCache')

const textDecoder = new TextDecoder()
const EMPTY_U8 = new Uint8Array(0)
const DEFAULT_BUFFER_THRESHOLD = 102_400 // 100KB
const DEFAULT_MAX_BODY_SIZE = 1_048_576 // 1MB

// ─── Lightweight Headers Proxy ───────────────────────────────
//
// Linear scan over headerPairs instead of new Headers().
// Keys are lowercased once during pair construction.

const headersProto: Record<string | symbol, any> = {
  get(name: string): string | null {
    const lower = name.toLowerCase()
    const pairs = this._pairs
    let result: string | null = null
    for (let i = 0; i < pairs.length; i++) {
      if (pairs[i][0] === lower) {
        result = result === null ? pairs[i][1] : result + ', ' + pairs[i][1]
      }
    }
    return result
  },
  has(name: string): boolean {
    return this.get(name) !== null
  },
  forEach(callback: (value: string, key: string, parent: any) => void): void {
    for (const [k, v] of this._pairs) callback(v, k, this)
  },
  entries(): IterableIterator<[string, string]> {
    return this._pairs[Symbol.iterator]()
  },
  keys(): IterableIterator<string> {
    return this._pairs.map((p: [string, string]) => p[0])[Symbol.iterator]()
  },
  values(): IterableIterator<string> {
    return this._pairs.map((p: [string, string]) => p[1])[Symbol.iterator]()
  },
  [Symbol.iterator]() {
    return this.entries()
  },
  getSetCookie(): string[] {
    return this._pairs.filter((p: [string, string]) => p[0] === 'set-cookie').map((p: [string, string]) => p[1])
  },
}

function createHeadersProxy(pairs: [string, string][]): Headers {
  const proxy = Object.create(headersProto)
  proxy._pairs = pairs
  return proxy as any
}

// ─── Lightweight Request Proxy ───────────────────────────────
//
// Object.create(requestProto) is ~100x cheaper than new Request().
// Properties accessed on the hot path (url, method) are simple reads.
// Everything else is lazy - created only when accessed.

/** What Node's own Request rejects a second body consumer with. */
function bodyUsedError(): TypeError {
  return new TypeError('Body is unusable: Body has already been read')
}

const requestProto: Record<string | symbol, any> = {
  get method() {
    return this._incoming.method || 'GET'
  },
  get url() {
    if (!this._url) {
      const host = this._incoming.headers.host ?? `${this._hostname}:${this._port}`
      this._url = `http://${host}${this._pathname}${this._search ? '?' + this._search : ''}`
    }
    return this._url
  },
  _getPairs() {
    if (!this._headerPairs) {
      const pairs: [string, string][] = []
      const raw = this._incoming.rawHeaders
      for (let i = 0; i < raw.length; i += 2) {
        if (raw[i].charCodeAt(0) !== 58) pairs.push([raw[i].toLowerCase(), raw[i + 1]]) // skip :pseudo-headers
      }
      this._headerPairs = pairs
    }
    return this._headerPairs
  },
  get headers() {
    return (this._headers ??= createHeadersProxy(this._getPairs()))
  },
  get signal() {
    if (!this._abortController) {
      this._abortController = new AbortController()
      this._ensureCloseListener?.() // register close listener to abort on disconnect
    }
    return this._abortController.signal
  },

  /** Lazy connection info - read by @miiajs/core's resolveConn. */
  get _conn() {
    if (!this._connCache) {
      const s = this._incoming.socket
      this._connCache = s ? { remoteAddress: s.remoteAddress, remotePort: s.remotePort, family: s.remoteFamily } : {}
    }
    return this._connCache
  },

  /** Create real PlatformRequest - only for rare operations (blob, formData, clone) */
  _getReal(): Request {
    if (!this._real) {
      const method = this._incoming.method || 'GET'
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const init: RequestInit = { method, headers: this._getPairs() }
      if (hasBody) {
        if (this._bodyPromise) {
          const buf = this._bodyBuffer
          if (buf && buf.byteLength > 0) {
            init.body = buf // Uint8Array is a valid BodyInit
          } else if (!buf) {
            const p = this._bodyPromise
            init.body = new ReadableStream({
              async start(c) {
                try {
                  const b = await p
                  if (b.byteLength > 0) c.enqueue(b)
                  c.close()
                } catch (e) {
                  c.error(e)
                }
              },
            }) as any
            ;(init as any).duplex = 'half'
          }
        } else {
          // Stream path - the request as a web stream, capped at the `_bodyLimit`
          // slot, read on every chunk, when no valid length is declared (chunked
          // bodies) or one over the cap. Single injection point: every consumer
          // (json/text/arrayBuffer/blob/formData/body/clone) goes through here.
          let stream = incomingBody(this._incoming) as any
          const cl = +(this._incoming.headers['content-length'] ?? -1)
          if (!(cl >= 0) || this._bodyLimit !== null) stream = limitStream(stream, () => this._bodyLimit)
          init.body = stream
          ;(init as any).duplex = 'half'
        }
      }
      if (this._abortController) {
        init.signal = this._abortController.signal
      }
      this._real = new PlatformRequest(this.url, init)
    }
    return this._real
  },

  // ── Buffer helper: resolve body promise, cache result ──

  async _getBuffer(): Promise<Uint8Array> {
    if (this._bodyBuffer !== null) return this._bodyBuffer
    if (!this._bodyPromise) return EMPTY_U8
    this._bodyBuffer = await this._bodyPromise
    return this._bodyBuffer
  },

  /** Buffer path: one consumer gets the body, as with a real Request - false once a consumer or `body` took it. */
  _claimBody(): boolean {
    const stream = this._bodyStream
    if (this._bodyUsed || stream?.locked) return false
    this._bodyUsed = true
    stream?.getReader() // a stream handed out before stays locked, as on a real Request
    return true
  },

  // ── Body consumers: buffer fast path, stream fallback ──

  async json() {
    if (this._bodyPromise) {
      if (!this._claimBody()) throw bodyUsedError()
      const buf = await this._getBuffer()
      return JSON.parse(textDecoder.decode(buf))
    }
    return this._getReal().json()
  },
  async text() {
    if (this._bodyPromise) {
      if (!this._claimBody()) throw bodyUsedError()
      const buf = await this._getBuffer()
      return textDecoder.decode(buf)
    }
    return this._getReal().text()
  },
  async arrayBuffer() {
    if (this._bodyPromise) {
      if (!this._claimBody()) throw bodyUsedError()
      const buf = await this._getBuffer()
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    }
    return this._getReal().arrayBuffer()
  },
  async bytes() {
    if (this._bodyPromise) {
      if (!this._claimBody()) throw bodyUsedError()
      const buf = await this._getBuffer()
      return buf.slice()
    }
    return this._getReal().bytes()
  },

  get body() {
    // Buffer path - lazy stream from buffer (cached), read on demand so reading it is what uses the body
    if (this._bodyPromise) {
      if (!this._bodyStream) {
        const self = this
        this._bodyStream = new ReadableStream(
          {
            async pull(controller) {
              self._bodyUsed = true
              try {
                const buf = await self._getBuffer()
                if (buf.byteLength > 0) controller.enqueue(buf)
                controller.close()
              } catch (e) {
                controller.error(e)
              }
            },
          },
          { highWaterMark: 0 },
        )
        // Taken by a consumer already: locked, like a real Request's body
        if (this._bodyUsed) this._bodyStream.getReader()
      }
      return this._bodyStream
    }
    // Stream path - fallback to _getReal().body (incomingBody)
    const method = this._incoming.method || 'GET'
    if (method === 'GET' || method === 'HEAD') return null
    return this._getReal().body
  },
  get bodyUsed() {
    return this._bodyUsed || (this._real?.bodyUsed ?? false)
  },

  // Rare path - delegate to real Request
  blob() {
    if (this._bodyPromise && !this._claimBody()) return Promise.reject(bodyUsedError())
    return this._getReal().blob()
  },
  formData() {
    if (this._bodyPromise && !this._claimBody()) return Promise.reject(bodyUsedError())
    return this._getReal().formData() // needs Content-Type boundary parsing
  },
  clone() {
    return this._getReal().clone()
  },

  // ── Static properties (spec-compliant defaults) ────────────

  get cache() {
    return 'default' as const
  },
  get credentials() {
    return 'same-origin' as const
  },
  get destination() {
    return '' as const
  },
  get integrity() {
    return ''
  },
  get keepalive() {
    return false
  },
  get mode() {
    return 'cors' as const
  },
  get redirect() {
    return 'follow' as const
  },
  get referrer() {
    return ''
  },
  get referrerPolicy() {
    return '' as const
  },
}

function createRequestProxy(
  incoming: IncomingMessage,
  hostname: string,
  port: number,
  pathname: string,
  search: string,
): Request {
  const proxy = Object.create(requestProto)
  proxy._incoming = incoming
  proxy._hostname = hostname
  proxy._port = port
  proxy._pathname = pathname
  proxy._search = search
  proxy._url = null
  proxy._headerPairs = null
  proxy._headers = null
  proxy._real = null
  proxy._abortController = null
  proxy._ensureCloseListener = null
  proxy._bodyPromise = null
  proxy._bodyBuffer = null
  proxy._bodyStream = null
  proxy._bodyUsed = false
  proxy._bodyReject = null
  proxy._bodyLimit = null
  proxy._connCache = null
  return proxy as any
}

// ─── Cached Response (LightResponse) ─────────────────────────
//
// The adapter's Response class, handed to core by `setResponseClass` and exported.
// For string/null/Uint8Array bodies, stores [status, body, headers] in CACHE
// symbol - no PlatformResponse created. Adapter reads CACHE directly for
// writeHead + end.

const PlatformRequest = globalThis.Request
const PlatformResponse = globalThis.Response

/** The status a real Response takes: 200 to 599, a fraction cut off. */
function responseStatus(init: ResponseInit | undefined): number {
  if (init?.status === undefined) return 200
  const status = Math.trunc(+init.status)
  if (!(status >= 200 && status <= 599)) {
    throw new RangeError(`The status provided (${init.status}) is outside the range [200, 599].`)
  }
  return status
}

/** Whether `init.headers` is kept as it is: a Headers, or a plain object such as core's frozen inits. */
function isKeptHeaders(headers: HeadersInit): boolean {
  if (headers instanceof Headers) return true
  const proto = Object.getPrototypeOf(headers)
  return proto === Object.prototype || proto === null
}

class LightResponse {
  #body: BodyInit | null
  #init: ResponseInit | undefined
  #real?: Response;

  [CACHE]?: [number, string | Uint8Array | null, HeadersInit | undefined]

  declare static redirect: typeof Response.redirect
  declare static error: typeof Response.error

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    const status = responseStatus(init)
    if (body != null && (status === 204 || status === 205 || status === 304)) {
      throw new TypeError('Response with null body status cannot have body')
    }
    // Checked here, as a real Response checks them; an iterator is spent once read, so #init takes the result too
    const headers = init?.headers
    if (headers != null && !isKeptHeaders(headers)) init = { ...init, headers: new Headers(headers) }
    this.#body = body ?? null
    this.#init = init
    const cached = this.#body
    if (cached === null || typeof cached === 'string' || cached instanceof Uint8Array) {
      this[CACHE] = [status, cached, init?.headers]
    }
  }

  /** Create real PlatformResponse - only for streaming/advanced operations */
  #getReal(): Response {
    return (this.#real ??= new PlatformResponse(this.#body, this.#init))
  }

  get status(): number {
    return this[CACHE]?.[0] ?? this.#getReal().status
  }
  get statusText(): string {
    return this.#init?.statusText ?? ''
  }
  get ok(): boolean {
    return this.status >= 200 && this.status < 300
  }
  get headers(): Response['headers'] {
    if (this[CACHE]) {
      const h = this[CACHE]![2]
      if (!(h instanceof Headers)) {
        this[CACHE]![2] = new Headers(h ?? {})
      }
      return this[CACHE]![2] as Headers
    }
    return this.#getReal().headers
  }
  get body(): Response['body'] {
    return this.#body === null ? null : this.#getReal().body
  }
  get bodyUsed(): boolean {
    return this.#real?.bodyUsed ?? false
  }
  get type(): Response['type'] {
    return 'default'
  }
  get url(): string {
    return ''
  }
  get redirected(): boolean {
    return false
  }

  static json(data: unknown, init?: ResponseInit | number): LightResponse {
    const options = typeof init === 'number' ? { status: init } : init
    const body = JSON.stringify(data)
    if (body === undefined) throw new TypeError('Value is not JSON serializable')
    const headers = options?.headers ? new Headers(options.headers) : new Headers()
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    return new LightResponse(body, { ...options, headers })
  }

  // Every other member of the platform's Response is a delegate to the real one, on the runtime that has it. The
  // names come from the whole chain up to Object.prototype, the first one wins: a foreign light Response global when
  // this module loads (@hono/node-server's) may lack some of them on its own prototype. Wrappers, not the platform's
  // functions: those check that `this` is a real Response.
  static {
    const seen = new Set<string>()
    for (
      let proto: object | null = PlatformResponse.prototype;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (seen.has(key) || Object.hasOwn(this.prototype, key)) continue
        seen.add(key)
        const descriptor = Object.getOwnPropertyDescriptor(proto, key)!
        Object.defineProperty(
          this.prototype,
          key,
          descriptor.get
            ? {
                get(this: LightResponse) {
                  return (this.#getReal() as any)[key]
                },
                configurable: true,
                enumerable: descriptor.enumerable,
              }
            : {
                value(this: LightResponse, ...args: unknown[]) {
                  return (this.#getReal() as any)[key](...args)
                },
                configurable: true,
                writable: true,
                enumerable: descriptor.enumerable,
              },
        )
      }
    }
  }
}

interface LightResponse extends Response {}

// Prototype chain: instanceof PlatformResponse checks pass for LightResponse, and its statics redirect() and error()
// are the platform's
Object.setPrototypeOf(LightResponse, PlatformResponse)
Object.setPrototypeOf(LightResponse.prototype, PlatformResponse.prototype)

export { LightResponse }

// ─── Response Writer ─────────────────────────────────────────

/** A declared Content-Length taken as one: digits only, as uws-server takes it. */
const DECLARED_LENGTH = /^\d{1,15}$/

/**
 * Convert Headers to plain object, preserving duplicate keys (e.g. Set-Cookie) as arrays. Transfer-Encoding is left out:
 * the adapter frames the body itself.
 */
function headersToObject(headers: Headers): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  headers.forEach((value, key) => {
    if (key === 'transfer-encoding') return
    const existing = result[key]
    if (existing === undefined) {
      result[key] = value
    } else if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      result[key] = [existing, value]
    }
  })
  return result
}

/**
 * Fast path: write cached response directly (writeHead + end). Fallback: streaming.
 *
 * The body goes out under its own length whatever the headers declare. Transfer-Encoding is skipped while the headers
 * are copied, not removed after: `removeHeader('transfer-encoding')` leaves a response without a Content-Length no
 * framing at all, so node:http closes the connection after it.
 */
function sendResponse(nodeRes: ServerResponse, response: any): void | Promise<void> {
  const cached = response[CACHE]
  if (cached) {
    if (nodeRes.closed || nodeRes.writableEnded) return
    const [status, body, headers] = cached
    let declared: string | undefined
    if (headers instanceof Headers || !headers) {
      // Fast path: Headers Web API normalizes keys to lowercase, so
      // single hash lookup is correct - case-ambiguity impossible.
      const headerObj: OutgoingHttpHeaders = headers ? headersToObject(headers) : {}
      declared = headerObj['content-length'] as string | undefined
      const length = cachedLength(nodeRes, status, body, declared)
      // Under the declared name, so it stays one length line
      if (length !== undefined) headerObj[declared === undefined ? 'Content-Length' : 'content-length'] = length
      else if (declared !== undefined) delete headerObj['content-length']
      nodeRes.writeHead(status, headerObj)
    } else {
      // Plain object: case-sensitive in JS, so the two framing names are
      // matched in any case and the rest goes through Node's setHeader,
      // which is case-insensitive.
      for (const k in headers) {
        if (k.length === 14 && k.toLowerCase() === 'content-length') {
          declared = declared === undefined ? headers[k] : `${declared}, ${headers[k]}`
        } else if (k.length !== 17 || k.toLowerCase() !== 'transfer-encoding') nodeRes.setHeader(k, headers[k])
      }
      const length = cachedLength(nodeRes, status, body, declared)
      if (length !== undefined) nodeRes.setHeader('Content-Length', length)
      nodeRes.writeHead(status)
    }
    nodeRes.end(body)
    return
  }
  return sendFullResponse(nodeRes, response)
}

/**
 * The Content-Length of a cached response: the body's own - 0 for a null body that declared one, none on a 204. A
 * declared one goes out only where no body does - a HEAD answer, a 304 - and only a valid one; `undefined` leaves the
 * framing of an empty body to node:http.
 */
function cachedLength(
  nodeRes: ServerResponse,
  status: number,
  body: string | Uint8Array | null,
  declared: string | undefined,
): number | string | undefined {
  if (declared !== undefined) {
    if (status === 304 || nodeRes.req.method === 'HEAD') {
      if (DECLARED_LENGTH.test(declared)) return declared
    } else if (body === null) {
      return status === 204 || status < 200 ? undefined : 0
    }
  }
  return body === null ? undefined : typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength
}

/** A throw while the response is written must not escape: on the async path nothing would catch it. */
function safeSend(nodeRes: ServerResponse, response: any, logger: LoggerLike): void {
  try {
    const pending = sendResponse(nodeRes, response)
    if (pending) pending.catch((error) => sendError(nodeRes, error, logger, true))
  } catch (error) {
    sendError(nodeRes, error, logger, true)
  }
}

/** Runs `watcher` when the connection closes; the returned function takes it off. */
function onSocketClose(socket: Socket, watcher: () => void): () => void {
  socket.once('close', watcher)
  return () => socket.off('close', watcher)
}

/**
 * Streaming fallback: read body via ReadableStream reader loop, at the pace the client takes it. A body that does not go
 * out whole - the client gone, a write that throws - has its source cancelled, so a producer (SSE) stops. A HEAD
 * response gets its head only: node:http drops every write to it, so the body is cancelled unread.
 *
 * A declared Content-Length is held by `strictContentLength`: node:http throws from the `write()` that runs past it or
 * the `end()` short of it, and the caller closes the connection.
 */
async function sendFullResponse(nodeRes: ServerResponse, response: Response): Promise<void> {
  const body = response.body
  // The connection, not the response: one queued behind another on it (pipelining) gets neither 'close' nor 'drain'
  // when the client goes
  const socket = nodeRes.req.socket
  if (nodeRes.closed || nodeRes.writableEnded || socket.destroyed) {
    body?.cancel().catch(() => {})
    return
  }

  try {
    const headers: OutgoingHttpHeaders = headersToObject(response.headers)
    const declared = headers['content-length'] as string | undefined
    if (declared !== undefined) {
      if (body !== null || response.status === 304 || nodeRes.req.method === 'HEAD') {
        if (!DECLARED_LENGTH.test(declared)) {
          delete headers['content-length']
        } else if (body !== null && nodeRes.req.method !== 'HEAD') {
          nodeRes.strictContentLength = true
          // As a number: Node before 22.15 compares a string with the bytes written, and no length matches
          headers['content-length'] = +declared
        }
      } else if (response.status === 204 || response.status < 200) {
        delete headers['content-length']
      } else {
        // A null body's own length, as the cached path writes it
        headers['content-length'] = '0'
      }
    }
    nodeRes.writeHead(response.status, headers)
  } catch (error) {
    body?.cancel().catch(() => {})
    throw error
  }

  if (!body) {
    nodeRes.end()
    return
  }

  if (nodeRes.req.method === 'HEAD') {
    body.cancel().catch(() => {})
    nodeRes.end()
    return
  }

  const reader = body.getReader()
  let gone = false
  let wake: (() => void) | null = null
  const unwatch = onSocketClose(socket, () => {
    gone = true
    reader.cancel().catch(() => {})
    wake?.()
  })
  let complete = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      // Our own cancel resolves the pending read with done: a client gone is not a body complete
      if (done) {
        complete = !gone
        break
      }
      if (gone || nodeRes.destroyed || nodeRes.writableEnded) break
      if (!nodeRes.write(value)) {
        const drained = Promise.withResolvers<void>()
        wake = drained.resolve
        nodeRes.once('drain', drained.resolve)
        await drained.promise
        nodeRes.off('drain', drained.resolve)
        wake = null
      }
    }
  } finally {
    unwatch()
    if (!complete) reader.cancel().catch(() => {})
    reader.releaseLock()
    // Not ended: a body cut off by its source or its client must not look complete
    if (complete && !nodeRes.writableEnded) nodeRes.end()
  }
}

function sendError(nodeRes: ServerResponse, error: unknown, logger: LoggerLike, failedWrite = false): void {
  if (nodeRes.closed || nodeRes.destroyed) return
  logger.error('Unhandled error', error instanceof Error ? (error.stack ?? error.message) : String(error), 'NodeServer')
  // A response under way, or one node:http refused to write, cannot be completed
  if (nodeRes.headersSent || failedWrite) {
    // Bun 1.4 ends a response it is told to destroy before its first byte: the client would get an empty 200
    nodeRes.socket?.destroy()
    nodeRes.destroy()
    return
  }
  const body = JSON.stringify({ statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' })
  nodeRes.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  nodeRes.end(body)
}

/**
 * The 413 for a declared Content-Length over the cap, before any of the body is read. It keeps the connection: with
 * `Connection: close` Node destroys the socket once the response is written, and a destroy with the upload still
 * unread resets the connection - a client still uploading can lose the 413 to the reset. The caller drains the body
 * instead (drainIncoming), which leaves the connection reusable, or destroys it at DRAIN_TIMEOUT or MAX_DRAIN_BYTES.
 */
function send413(nodeRes: ServerResponse): void {
  if (nodeRes.headersSent || nodeRes.closed) return
  const body = JSON.stringify({ statusCode: 413, error: 'Payload Too Large', message: 'Payload Too Large' })
  // A kept connection would get it chunked otherwise
  nodeRes.writeHead(413, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  nodeRes.end(body)
}

/** Recognized by @miiajs/core's error handler and mapped to a 413 response. */
function payloadTooLargeError(limit: number): Error {
  const err = new Error(`Request body exceeded ${limit} byte limit`)
  err.name = 'PayloadTooLargeError'
  return err
}

/**
 * Lets drainIncoming take a body over from its stream (incomingBody): the stream's listener comes off, so it no longer
 * pauses the request, and a reader still on it is errored rather than left waiting or handed an early end.
 */
const releaseBody = new WeakMap<IncomingMessage, () => void>()

/** What Readable.toWeb errors its stream with when the request closes before its end, as `incoming.destroy()` does. */
function abortError(cause: Error): Error {
  const err = new Error('The operation was aborted', { cause })
  err.name = 'AbortError'
  ;(err as NodeJS.ErrnoException).code = 'ABORT_ERR'
  return err
}

/**
 * `Readable.toWeb(incoming)`, but for its cancel, which a server cannot use. Node's closes the stream's controller and
 * leaves its `data` listener on, so a chunk already buffered in the request reaches the closed controller on the next
 * tick: an uncaught ERR_INVALID_STATE, which ends the process. It also destroys the request with the socket taken off
 * it. The parser then stops reading, and a response that says keep-alive strands what the client sends next.
 *
 * Here a cancel only stops reading: the response goes out as usual, the request stays paused until then, and
 * drainIncoming takes the rest after it.
 */
function incomingBody(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  if (incoming.destroyed || !incoming.readable) {
    const closed = new ReadableStream<Uint8Array>()
    closed.cancel()
    return closed
  }

  let controller: ReadableStreamDefaultController<Uint8Array>
  const onData = (chunk: Buffer) => {
    controller.enqueue(new Uint8Array(chunk)) // a copy: `chunk` may be a view of Node's pool
    if (controller.desiredSize! <= 0) incoming.pause()
  }

  incoming.pause()
  const stopWatching = finished(incoming, (error) => {
    stopWatching()
    incoming.on('error', () => {}) // the watcher's listener is gone, and a later error must stay quiet
    if (error) controller.error(error.code === 'ERR_STREAM_PREMATURE_CLOSE' ? abortError(error) : error)
    else controller.close()
  })
  incoming.on('data', onData)
  releaseBody.set(incoming, () => {
    stopWatching()
    incoming.off('data', onData)
    controller.error(abortError(new Error('Request body dropped after the response')))
  })

  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c
      },
      pull() {
        incoming.resume()
      },
      cancel() {
        stopWatching()
        incoming.off('data', onData)
        incoming.pause()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: incoming.readableHighWaterMark }),
  )
}

/**
 * Caps a body stream at `limitOf()` bytes, null for no cap - read on every
 * chunk, so a limit lowered while the body arrives counts what came before.
 * On exceed the consumer's side errors (req.text()/json() reject with
 * PayloadTooLargeError) and the source is cancelled, which stops reading the
 * request: the rest of the body is drained after the response, as any body
 * left unread is.
 */
function limitStream(source: ReadableStream<Uint8Array>, limitOf: () => number | null): ReadableStream<Uint8Array> {
  let total = 0
  const reader = source.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (!done) total += value.byteLength
      // At the end too: the limit may have been lowered after the last chunk was counted
      const limit = limitOf()
      if (limit !== null && total > limit) {
        controller.error(payloadTooLargeError(limit))
        reader.cancel().catch(() => {})
        return
      }
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

// ─── Incoming Drain ──────────────────────────────────────────
//
// Drain unconsumed request body to allow connection reuse (keep-alive), once
// the response is written and nothing else reads the body. Closing the
// connection instead would reset it under a client still uploading, and the
// reset can take the response with it (see send413).
// Timeout prevents hanging on slow/stalled clients. Limit prevents OOM.

const DRAIN_TIMEOUT = 500
const MAX_DRAIN_BYTES = 64 * 1024 * 1024

function drainIncoming(incoming: IncomingMessage): void {
  if (incoming.readableEnded || incoming.destroyed) return
  releaseBody.get(incoming)?.()

  let drained = 0
  const timer = setTimeout(() => {
    cleanup()
    if (!incoming.readableEnded && !incoming.destroyed) {
      incoming.destroy()
    }
  }, DRAIN_TIMEOUT)
  timer.unref?.()

  const cleanup = () => {
    clearTimeout(timer)
    incoming.removeListener('data', onData)
    incoming.removeListener('end', onEnd)
    incoming.removeListener('error', cleanup)
  }
  const onData = (chunk: Buffer) => {
    drained += chunk.length
    if (drained > MAX_DRAIN_BYTES) {
      cleanup()
      incoming.destroy()
    }
  }
  const onEnd = () => {
    cleanup()
    keepAliveAfterDrain(incoming.socket)
  }

  incoming.on('data', onData)
  incoming.on('end', onEnd)
  incoming.on('error', cleanup)
  incoming.resume()
}

/**
 * Node 20 and 22 clear a connection's keep-alive timer on body bytes that come after the response and do not set it
 * again: they put `server.timeout` (`idleTimeout`, 0 for none) back on the socket. So a body drained that late would
 * leave its connection open for that long, or until the client closes it, holding `server.close()`. A timer of the
 * same length (keepAliveTimeout and the second Node adds) takes its place and destroys the connection unless a byte
 * came in since. None is set while Node's own is armed (Node 26 keeps it) or a response is pending (a request right
 * behind the body), nor where `_httpMessage` is not there to tell.
 */
function keepAliveAfterDrain(
  socket: Socket & { server?: { keepAliveTimeout?: number; timeout?: number }; _httpMessage?: unknown },
): void {
  const server = socket.server
  const keepAlive = server?.keepAliveTimeout
  if (!keepAlive || !('_httpMessage' in socket) || socket._httpMessage !== null) return
  if (socket.timeout && socket.timeout !== server.timeout) return
  const read = socket.bytesRead
  setTimeout(() => {
    if (!socket.destroyed && socket.bytesRead === read && socket._httpMessage === null) socket.destroy()
  }, keepAlive + 1000).unref()
}

// ─── Adapter ─────────────────────────────────────────────────

// ─── Public API ──────────────────────────────────────────────

interface LoggerLike {
  error(message: string, trace?: string, context?: string): void
}

export interface ServeOptions {
  fetch: (req: Request) => Response | Promise<Response>
  port?: number
  hostname?: string
  /** Bodies with Content-Length <= threshold are buffered as Promise<Uint8Array> for fast path.
   *  Larger or without Content-Length → a stream of the request. @default 102400 (100KB) */
  bufferThreshold?: number
  /** Max request body size in bytes. A larger declared Content-Length gets an immediate
   *  413 response (handler never runs) unless `fetchBodyLimit` leaves it to the handler;
   *  a body read past the cap errors mid-stream (the body stream rejects with an Error
   *  named 'PayloadTooLargeError', which @miiajs/core maps to a 413). `false` disables
   *  the cap. Miia passes its computed ceiling automatically via `app.listen(port, serve)`.
   *  @default 1048576 (1MB) */
  maxBodySize?: number | false
  /** The limit `fetch` holds a body to by itself, answering a larger declared Content-Length
   *  with its own 413. Such a request then goes to `fetch`, unless `maxBodySize` is lower:
   *  the adapter still answers past that one. Miia passes its ceiling automatically via
   *  `app.listen(port, serve)`. @default false (the adapter answers) */
  fetchBodyLimit?: number | false
  /** How long a connection may stay silent - no byte either way - before it is closed, in
   *  milliseconds, also while the handler works: `http.Server.timeout`. `false` is no limit.
   *  Miia passes `server.idleTimeout` automatically via `app.listen(port, serve)`.
   *  @default false */
  idleTimeout?: number | false
  /** Logger for unhandled handler errors. Defaults to `console`. Miia passes its internal logger automatically when used via `app.listen(port, hostname, serve)`. */
  logger?: LoggerLike
  /** Called once the server listens, with the Response class this adapter sends fastest.
   *  `app.listen(port, serve)` passes it; there is no need to set it by hand. */
  setResponseClass?: (ResponseClass: new (body?: BodyInit | null, init?: ResponseInit) => Response) => void
}

export interface ServerHandle {
  close(): Promise<void>
}

export function serve(options: ServeOptions): Promise<ServerHandle> {
  const {
    fetch: handler,
    port = 3000,
    hostname = '0.0.0.0',
    bufferThreshold = DEFAULT_BUFFER_THRESHOLD,
    maxBodySize = DEFAULT_MAX_BODY_SIZE,
    fetchBodyLimit = false,
    idleTimeout = false,
    logger = console,
    setResponseClass,
  } = options

  return new Promise((resolve, reject) => {
    const httpServer = createServer(
      createListener(handler, port, hostname, bufferThreshold, logger, maxBodySize, fetchBodyLimit),
    )
    // A negative one would throw out of Node's own connection listener
    if (typeof idleTimeout === 'number' && idleTimeout > 0 && Number.isFinite(idleTimeout))
      httpServer.timeout = idleTimeout

    httpServer.once('error', reject)
    httpServer.listen(port, hostname, () => {
      httpServer.off('error', reject)
      setResponseClass?.(LightResponse)
      resolve({
        close(): Promise<void> {
          return new Promise((res, rej) => {
            httpServer.close((err) => (err ? rej(err) : res()))
          })
        },
      })
    })
  })
}

// ─── Listener ────────────────────────────────────────────────
//
// Lazy Request proxy, cached LightResponse, sync fast path.

function createListener(
  handler: (req: Request) => Response | Promise<Response>,
  port: number,
  hostname: string,
  bufferThreshold: number,
  logger: LoggerLike,
  maxBodySize: number | false,
  fetchBodyLimit: number | false,
) {
  // The handler answers a declared length over the cap, unless the cap is below its own limit: it would take the body
  const handsOn = fetchBodyLimit !== false && maxBodySize !== false && maxBodySize >= fetchBodyLimit
  return (nodeReq: IncomingMessage, nodeRes: ServerResponse) => {
    try {
      const rawUrl = nodeReq.url ?? '/'
      const qIdx = rawUrl.indexOf('?')
      const pathname = qIdx === -1 ? rawUrl : rawUrl.substring(0, qIdx)
      const search = qIdx === -1 ? '' : rawUrl.substring(qIdx + 1)
      const req = createRequestProxy(nodeReq, hostname, port, pathname, search) as any
      const method = nodeReq.method || 'GET'
      const hasBody = method !== 'GET' && method !== 'HEAD'

      const clHeader = hasBody ? nodeReq.headers['content-length'] : undefined
      const cl = clHeader != null ? +clHeader : -1
      const overCap = maxBodySize !== false && cl > maxBodySize
      // Over the cap it is streamed whatever its size: the buffer path counts nothing
      const shouldBuffer = hasBody && cl >= 0 && cl <= bufferThreshold && !overCap

      // ── Early 413: declared Content-Length over the cap, handler never runs ──
      if (overCap && !handsOn) {
        send413(nodeRes)
        drainIncoming(nodeReq)
        return
      }

      let closeListenerRegistered = false
      const onClose = () => {
        if (req._abortController && !req._abortController.signal.aborted) {
          req._abortController.abort(nodeReq.errored ?? new Error('Client connection closed'))
        }
        if (req._bodyReject) {
          req._bodyReject(new Error('Client connection closed'))
          req._bodyReject = null
        }
        drainIncoming(nodeReq)
      }
      const ensureCloseListener = () => {
        if (closeListenerRegistered) return
        closeListenerRegistered = true
        nodeRes.on('close', onClose)
      }
      // `signal` read for the first time: the client may be gone already, and 'close' does not come twice
      req._ensureCloseListener = () => {
        ensureCloseListener()
        if ((nodeRes.closed || nodeReq.socket.destroyed) && !nodeRes.writableFinished) onClose()
      }

      if (shouldBuffer) {
        // ── Buffer path: small body with known Content-Length ──
        req._bodyPromise = new Promise<Uint8Array>((resolve, reject) => {
          req._bodyReject = reject
          let single: Buffer | null = null
          let chunks: Buffer[] | null = null
          let totalLen = 0

          nodeReq.on('data', (chunk: Buffer) => {
            totalLen += chunk.length
            if (totalLen > bufferThreshold) {
              reject(new Error(`Body size ${totalLen} exceeded buffer threshold ${bufferThreshold}`))
              return
            }
            if (single === null && chunks === null) {
              single = chunk
            } else {
              if (!chunks) {
                chunks = [single!, chunk]
                single = null
              } else {
                chunks.push(chunk)
              }
            }
          })
          nodeReq.on('end', () => {
            req._bodyReject = null
            if (totalLen === 0) resolve(EMPTY_U8)
            else if (single) resolve(new Uint8Array(single.buffer, single.byteOffset, single.byteLength))
            else {
              const combined = Buffer.concat(chunks!)
              resolve(new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength))
            }
          })
          nodeReq.on('error', (err) => reject(err))
        })
        req._bodyPromise.catch(() => {}) // prevent unhandled rejection if handler never reads body
        ensureCloseListener()
      } else if (hasBody) {
        // ── Stream path: large body, no Content-Length ──
        // The ceiling for a body with no valid length (`!(cl >= 0)`: a malformed one is NaN) or one over it. Core
        // moves the slot to the route's limit, and the stream `_getReal()` builds reads it on every chunk. Keep the
        // write here and the read there: core depends on the slot staying assignable between the two.
        if (maxBodySize !== false && (overCap || !(cl >= 0))) req._bodyLimit = maxBodySize
        ensureCloseListener()
      }

      const result = handler(req)

      if (result instanceof Promise) {
        result.then(
          (res) => safeSend(nodeRes, res, logger),
          (err) => sendError(nodeRes, err, logger),
        )
      } else {
        safeSend(nodeRes, result, logger)
      }
    } catch (error) {
      sendError(nodeRes, error, logger)
    }
  }
}
