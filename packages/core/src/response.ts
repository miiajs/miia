import type { CookieOptions } from './cookies.js'
import { serializeCookie } from './cookies.js'
import type { ResponseClass } from './types.js'

// What Headers lets through and node:http and Deno refuse to write: C0 controls but tab, and DEL
const UNWRITABLE = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/

/** @internal */
export function headerValue(name: string, value: string): string {
  const text = typeof value === 'string' ? value : String(value)
  if (UNWRITABLE.test(text)) throw new TypeError(`Invalid character in the value of header "${name}"`)
  return text
}

/**
 * `JSON.stringify()` that throws, as `Response.json()` does, for a value it would turn into `undefined`.
 * @internal
 */
export function jsonText(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError('Value is not JSON serializable')
  return text
}

/**
 * A body that is not sent: a stream is cancelled, so its producer stops.
 * @internal
 */
export function cancelBody(body: unknown): void {
  if (body instanceof ReadableStream) body.cancel().catch(() => {})
}

/**
 * Dropped with the body they describe: stale values would mis-describe what goes out instead and cause clients to
 * mis-parse or hang.
 * @internal
 */
export const BODY_HEADERS_TO_STRIP = [
  'content-type',
  'content-length',
  'content-encoding',
  'transfer-encoding',
] as const

export class ResponseBuilder {
  private _status = 200
  private _headers: Headers | null = null
  private _body: BodyInit | null = null
  /** @internal */
  _modified = false
  /**
   * 0 until the handler returns, 1 once it has, 2 once a body or a redirect is written after that - which then
   * replaces a Response the handler returned.
   * @internal
   */
  _phase: 0 | 1 | 2 = 0
  /** @internal */
  _responseClass: ResponseClass

  constructor(responseClass: ResponseClass = Response) {
    this._responseClass = responseClass
  }

  private ensureHeaders(): Headers {
    return (this._headers ??= new Headers())
  }

  status(code: number): this {
    this._modified = true
    this._status = code
    return this
  }

  header(name: string, value: string): this {
    const text = headerValue(name, value)
    this._modified = true
    this.ensureHeaders().set(name, text)
    return this
  }

  // json(), text() and html() cancel a stream they replace; a value that does not serialize leaves it as the body
  json(data: unknown): this {
    const body = jsonText(data)
    this._modified = true
    if (this._phase === 1) this._phase = 2
    this.ensureHeaders().set('Content-Type', 'application/json')
    if (this._body !== null) cancelBody(this._body)
    this._body = body
    return this
  }

  /**
   * `json()` for a value serialized already: the same body, Content-Type and cancel of a replaced stream, the phase
   * left as it is.
   * @internal
   */
  _jsonText(text: string): this {
    this._modified = true
    this.ensureHeaders().set('Content-Type', 'application/json')
    if (this._body !== null) cancelBody(this._body)
    this._body = text
    return this
  }

  text(data: string): this {
    this._modified = true
    if (this._phase === 1) this._phase = 2
    this.ensureHeaders().set('Content-Type', 'text/plain; charset=utf-8')
    if (this._body !== null) cancelBody(this._body)
    this._body = data
    return this
  }

  html(data: string): this {
    this._modified = true
    if (this._phase === 1) this._phase = 2
    this.ensureHeaders().set('Content-Type', 'text/html; charset=utf-8')
    if (this._body !== null) cancelBody(this._body)
    this._body = data
    return this
  }

  /**
   * Append a `Set-Cookie` header. Uses `append` (not `set`) so multiple cookies
   * accumulate, and marks the response modified so the fast path does not drop
   * headers. Defaults `path` to `'/'`. `options.maxAge` is in **seconds**.
   */
  cookie(name: string, value: string, options?: CookieOptions): this {
    const cookie = headerValue('Set-Cookie', serializeCookie(name, value, { path: '/', ...options }))
    this._modified = true
    this.ensureHeaders().append('Set-Cookie', cookie)
    return this
  }

  /** Expire a cookie by setting an epoch `Expires` and `Max-Age=0`. Defaults `path` to `'/'`. */
  deleteCookie(name: string, options?: { path?: string; domain?: string }): this {
    return this.cookie(name, '', { ...options, path: options?.path ?? '/', expires: new Date(0), maxAge: 0 })
  }

  // The whole response: a body set before is dropped, a stream cancelled
  redirect(url: string, status = 302): this {
    const location = headerValue('Location', url)
    this._modified = true
    if (this._phase === 1) this._phase = 2
    this._status = status
    const headers = this.ensureHeaders()
    if (this._body !== null) {
      cancelBody(this._body)
      this._body = null
      for (const name of BODY_HEADERS_TO_STRIP) headers.delete(name)
    }
    headers.set('Location', location)
    return this
  }

  // Not cancelled here: the new stream may read the one it replaces
  stream(readable: ReadableStream): this {
    this._modified = true
    if (this._phase === 1) this._phase = 2
    this._body = readable
    return this
  }

  /**
   * A binary body as it is. A Blob's type becomes the Content-Type unless one is set. A stream it replaces is
   * cancelled.
   */
  body(data: Uint8Array<ArrayBuffer> | Blob): this {
    if (data instanceof Blob && data.type !== '' && !this._headers?.has('content-type')) {
      this.ensureHeaders().set('Content-Type', headerValue('Content-Type', data.type))
    }
    this._modified = true
    if (this._phase === 1) this._phase = 2
    if (this._body !== null) cancelBody(this._body)
    this._body = data
    return this
  }

  build(): Response {
    return new this._responseClass(this._body, {
      status: this._status,
      headers: this._headers ?? undefined,
    })
  }

  getStatus(): number {
    return this._status
  }

  /** A header set so far, or null. Reads only: creates no Headers and does not mark the response. */
  getHeader(name: string): string | null {
    return this._headers?.get(name) ?? null
  }
}

/**
 * The headers set so far, without creating them or marking the response - `_headers` is private to ResponseBuilder.
 * @internal
 */
export function headersOf(res: ResponseBuilder): Headers | null {
  return (res as unknown as { _headers: Headers | null })._headers
}
