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

/**
 * What described the bytes of a body that a later `json()` / `text()` / `html()` replaces: their length, coding,
 * range, validators and digests.
 * @internal
 */
export const STALE_BODY_HEADERS = [
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'content-range',
  'etag',
  'last-modified',
  'content-md5',
  'content-digest',
  'repr-digest',
  'digest',
] as const

/**
 * What described the handler's answer, dropped when an error replaces it after the handler returned.
 * @internal
 */
export const ERROR_BODY_HEADERS = [...STALE_BODY_HEADERS, 'content-type', 'content-disposition'] as const

/**
 * What can only describe a body the route never sent, dropped when it threw: an error, or a middleware's answer to it.
 * A 416's Content-Range and a 412's validators describe the resource, so they stay.
 * @internal
 */
export const THROWN_BODY_HEADERS = [
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'content-disposition',
  'content-md5',
  'content-digest',
  'repr-digest',
  'digest',
] as const

/**
 * 204, 205 and 304: a response with one of these statuses has no body.
 * @internal
 */
export function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304
}

/**
 * Who may store an answer, and for how long: the route's permissive values do not pass to an answer that replaces
 * the route's.
 * @internal
 */
export const CACHE_POLICY_HEADERS: readonly string[] = [
  'cache-control',
  'cdn-cache-control',
  'cloudflare-cdn-cache-control',
  'vercel-cdn-cache-control',
  'netlify-cdn-cache-control',
  'surrogate-control',
  'expires',
]

// A bare no-store, no-cache or private: a field-qualified one restricts only the fields it names (RFC 9111)
const BARE_DENY = /(?:^|,)\s*(?:no-store|no-cache|private)\s*(?:,|$)/i
// A zero freshness lifetime, restrictive only when no lifetime in the same value lets a cache keep or serve it
const ZERO_LIFETIME = /(?:^|,)\s*(?:max-age|s-maxage)\s*=\s*0+\s*(?:,|$)/i
const POSITIVE_LIFETIME =
  /(?:^|,)\s*(?:max-age|s-maxage|stale-while-revalidate|stale-if-error)\s*=\s*0*[1-9]\d*\s*(?:,|$)/i
const QUOTED = /"(?:[^"\\]|\\.)*"/g

/** Kept on a replaced answer: one of those outside a quoted string, or an Expires that is no future date. */
function isRestrictive(name: string, value: string): boolean {
  if (name === 'expires') return !(Date.parse(value) > Date.now())
  const unquoted = value.includes('"') ? value.replace(QUOTED, '""') : value
  return BARE_DENY.test(unquoted) || (ZERO_LIFETIME.test(unquoted) && !POSITIVE_LIFETIME.test(unquoted))
}

export class ResponseBuilder {
  private _status = 200
  private _headers: Headers | null = null
  private _body: BodyInit | null = null
  /** A redirect is an answer without a body: a returned value does not become one. */
  private _redirected = false
  /** @internal */
  _modified = false
  /**
   * 0 until the handler returns, 1 once it has, 2 once a body or a redirect is written after that - which then
   * replaces a Response the handler returned.
   * @internal
   */
  _phase: 0 | 1 | 2 = 0
  /**
   * Set by core: 0 before the route (its middleware, guards, schemas and handler), 1 while it runs, 2 once it settled
   * with a result, 3 once it threw.
   * @internal
   */
  _route: 0 | 1 | 2 | 3 = 0
  /**
   * Per CACHE_POLICY_HEADERS, the value before the route first wrote it: null for none, undefined when it did not.
   * @internal
   */
  _policyBefore: (string | null | undefined)[] | null = null
  /** CACHE_POLICY_HEADERS written again after the route settled, one bit each. @internal */
  _policyLate = 0
  /**
   * The Content-Type before the route first wrote it: null for none, undefined when it did not, or once nothing is to
   * be put back.
   * @internal
   */
  _typeBefore: string | null | undefined = undefined
  /** A Content-Type written after the route threw. @internal */
  _typeLate = false
  /** A status changed, or a redirect written, after the handler returned. @internal */
  _lateStatus = false
  /** @internal */
  _responseClass: ResponseClass

  constructor(responseClass: ResponseClass = Response) {
    this._responseClass = responseClass
  }

  private ensureHeaders(): Headers {
    return (this._headers ??= new Headers())
  }

  private dropStaleHeaders(always = false): void {
    const headers = this._headers
    if (headers === null || (!always && isNullBodyStatus(this._status))) return
    for (const name of STALE_BODY_HEADERS) headers.delete(name)
  }

  // A late body() or stream() over the old body: its length no longer holds, the rest may still describe it
  private dropFraming(): void {
    const headers = this._headers
    if (headers === null) return
    headers.delete('content-length')
    headers.delete('transfer-encoding')
  }

  // After the route threw: what described the body it never sent
  private dropThrown(): void {
    const headers = this._headers
    if (headers === null) return
    for (const name of THROWN_BODY_HEADERS) headers.delete(name)
  }

  private trackPolicy(name: string): void {
    const length = name.length
    if (length === 12) {
      if (name === 'Content-Type' || name === 'content-type' || name.toLowerCase() === 'content-type') this.noteType()
      return
    }
    if (length !== 7 && length !== 13 && length !== 17 && length !== 24 && length !== 25 && length !== 28) return
    const index = CACHE_POLICY_HEADERS.indexOf(name.toLowerCase())
    if (index === -1) return
    if (this._route === 1) {
      const before = (this._policyBefore ??= [
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ])
      if (before[index] === undefined) before[index] = this._headers?.get(name) ?? null
    } else if (this._policyBefore?.[index] !== undefined) {
      // One the route never wrote needs nothing
      this._policyLate |= 1 << index
    }
  }

  private noteType(): void {
    if (this._route === 1) {
      if (this._typeBefore === undefined) this._typeBefore = this._headers?.get('content-type') ?? null
    } else if (this._route === 3) this._typeLate = true
  }

  // A body() or stream() answer to a route that threw: the type the route set described the body it never sent, the
  // one from before the route comes back; one written after the throw stays. Runs once.
  private restoreType(): void {
    const before = this._typeBefore
    if (before !== undefined && !this._typeLate) {
      if (before === null) this._headers?.delete('content-type')
      else this.ensureHeaders().set('Content-Type', before)
    }
    this._typeBefore = undefined
  }

  /**
   * For an answer in place of the route's: a permissive cache-policy value the route wrote goes, and the one before
   * the route comes back only when it is restrictive, so the answer is never more cacheable than the route said; a
   * restrictive value and one written again after the route settled stay. Runs once.
   * @internal
   */
  _restorePolicy(): void {
    const before = this._policyBefore
    const headers = this._headers
    if (before === null || headers === null) return
    for (let i = 0; i < before.length; i++) {
      const value = before[i]
      if (value === undefined || (this._policyLate & (1 << i)) !== 0) continue
      const name = CACHE_POLICY_HEADERS[i]!
      const current = headers.get(name)
      if (current !== null && isRestrictive(name, current)) continue
      if (value !== null && isRestrictive(name, value)) headers.set(name, value)
      else headers.delete(name)
    }
    this._policyBefore = null
  }

  status(code: number): this {
    this._modified = true
    // The handler's own status set again is no status of the middleware's
    if (this._phase !== 0 && code !== this._status) this._lateStatus = true
    this._status = code
    return this
  }

  header(name: string, value: string): this {
    const text = headerValue(name, value)
    this._modified = true
    if (this._route !== 0) this.trackPolicy(name)
    this.ensureHeaders().set(name, text)
    return this
  }

  // json(), text() and html() cancel a stream they replace; a value that does not serialize leaves it as the body.
  // After the handler returned they also drop STALE_BODY_HEADERS, unless the status has no body, and after the route
  // threw THROWN_BODY_HEADERS (as body(), stream() and redirect() do): set those after them.
  json(data: unknown): this {
    const body = jsonText(data)
    this._modified = true
    if (this._route === 3) this.dropThrown()
    if (this._phase !== 0) this.dropStaleHeaders()
    if (this._phase === 1) this._phase = 2
    if (this._route !== 0) this.noteType()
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
    if (this._route === 3) this.dropThrown()
    if (this._phase !== 0) this.dropStaleHeaders()
    if (this._phase === 1) this._phase = 2
    if (this._route !== 0) this.noteType()
    this.ensureHeaders().set('Content-Type', 'text/plain; charset=utf-8')
    if (this._body !== null) cancelBody(this._body)
    this._body = data
    return this
  }

  html(data: string): this {
    this._modified = true
    if (this._route === 3) this.dropThrown()
    if (this._phase !== 0) this.dropStaleHeaders()
    if (this._phase === 1) this._phase = 2
    if (this._route !== 0) this.noteType()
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

  // The whole response: a body set before is dropped, a stream cancelled; after the handler returned, with every header
  // of the answer it replaces, since a redirect has no body
  redirect(url: string, status = 302): this {
    const location = headerValue('Location', url)
    this._modified = true
    if (this._route === 3) this.dropThrown()
    if (this._phase !== 0) {
      this._lateStatus = true
      this.dropStaleHeaders(true)
      this._headers?.delete('content-type')
    }
    if (this._phase === 1) this._phase = 2
    this._status = status
    this._redirected = true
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
    if (this._route === 3) {
      this.dropThrown()
      this.restoreType()
    }
    if (this._phase !== 0) this.dropFraming()
    if (this._phase === 1) this._phase = 2
    this._body = readable
    return this
  }

  /**
   * A binary body as it is. A Blob's type becomes the Content-Type unless one is set. A stream it replaces is
   * cancelled. After the handler returned, a Content-Length or Transfer-Encoding set before it goes.
   */
  body(data: Uint8Array<ArrayBuffer> | Blob): this {
    const type = data instanceof Blob && data.type !== '' ? headerValue('Content-Type', data.type) : null
    this._modified = true
    if (this._route === 3) {
      this.dropThrown()
      this.restoreType()
    }
    if (this._phase !== 0) this.dropFraming()
    if (this._phase === 1) this._phase = 2
    if (type !== null && !this._headers?.has('content-type')) {
      if (this._route !== 0) this.noteType()
      this.ensureHeaders().set('Content-Type', type)
    }
    if (this._body !== null) cancelBody(this._body)
    this._body = data
    return this
  }

  /**
   * The response as it stands: a header, cookie or status written to this builder afterwards does not reach it, as
   * with the platform `Response`, which copies the headers itself. An adapter's class gets a copy.
   */
  build(): Response {
    const headers = this._headers
    return new this._responseClass(this._body, {
      status: this._status,
      headers: headers === null ? undefined : this._responseClass === Response ? headers : new Headers(headers),
    })
  }

  /** `build()` without the copy, for core's `respond()`. @internal */
  _build(): Response {
    return new this._responseClass(this._body, {
      status: this._status,
      headers: this._headers ?? undefined,
    })
  }

  /**
   * The headers become a copy of themselves, so a write from here on does not reach a response built from them; the
   * values read stay the same.
   * @internal
   */
  _detachHeaders(): void {
    if (this._headers !== null) this._headers = new Headers(this._headers)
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
 * A guard or a schema of the route failed: marked as a failing handler is, so a route middleware that answers the error
 * is treated as a global one would be.
 * @internal
 */
export function routeThrew(res: ResponseBuilder): void {
  if (res._route === 1) res._route = 3
}

/**
 * The headers set so far, without creating them or marking the response - `_headers` is private to ResponseBuilder.
 * @internal
 */
export function headersOf(res: ResponseBuilder): Headers | null {
  return (res as unknown as { _headers: Headers | null })._headers
}
