import { extname, posix } from 'node:path'
import { BadRequestException, NotFoundException } from '@miiajs/core'
import type { RequestContext, ResponseBuilder } from '@miiajs/core'
import { StaticCache } from './cache.js'
import type { Lookup, StaticEntry, Variant } from './cache.js'
import { generateETag, matchETag } from './etag.js'
import { getMimeType as defaultGetMimeType, withCharset } from './mime-types.js'
import { parseRange } from './range.js'
import type { ServeStaticOptions } from './serve-static.js'
import { isGone } from './source.js'
import type { SourceBody, SourceStat, StaticSource } from './source.js'

/** What a response is: a file found for the URL, the SPA fallback page or the 404 page. */
type Kind = 'file' | 'fallback' | 'notFound'

/** Precompressed variants in the server's order of preference. */
const CODINGS = [
  { encoding: 'br', suffix: '.br', bit: 1 },
  { encoding: 'zstd', suffix: '.zst', bit: 2 },
  { encoding: 'gzip', suffix: '.gz', bit: 4 },
] as const

const ALL_CODINGS = 7

/** The codings a request accepts and the variant it takes, checked in the same round of stats as its entry. */
interface Negotiation {
  readonly accepts: number
  variant: Variant | null
}

function segmentsOf(path: string): string[] {
  return path.split(/[/\\]/).filter((seg) => seg.length > 0)
}

/** A segment that starts with `.`, except `.well-known` as the first one (RFC 8615). */
export function containsDotSegment(path: string): boolean {
  return segmentsOf(path).some((seg, i) => seg.startsWith('.') && (i > 0 || seg !== '.well-known'))
}

/** The wildcard arrives percent-encoded, file names on disk are not. Checks below run on the decoded path. */
function decodePath(raw: string): string {
  if (!raw.includes('%')) return raw
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw new BadRequestException('Malformed URI')
  }
  if (decoded.includes('\0')) throw new BadRequestException('Malformed URI')
  return decoded
}

/** The cache key without its trailing slash: `//a`, `a` and `a/../a` are `a`, the mount root is `.`. */
function normalizePath(path: string): string {
  const normalized = posix.normalize(path.replace(/^\/+/, ''))
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

/**
 * Bun hands a request with an invalid Host over with a relative url, and node-server keeps a Host that makes no URL:
 * those are read as a path on localhost.
 */
function parseUrl(raw: string): URL {
  const url = URL.parse(raw)
  if (url !== null) return url
  const pathStart = raw.charCodeAt(0) === 47 ? 0 : raw.indexOf('/', raw.indexOf('//') + 2)
  return new URL(`http://localhost${pathStart === -1 ? '/' : raw.substring(pathStart)}`)
}

/** Worded like the router's own 404: method and path, never the client's Host. */
function notFoundError(ctx: RequestContext): NotFoundException {
  return new NotFoundException(`Cannot ${ctx.req.method} ${parseUrl(ctx.req.url).pathname}`)
}

/** A default goes out only when no middleware set a Cache-Control, an empty one included. */
function defaultCacheControl(res: ResponseBuilder, value: string): void {
  if (res.getHeader('cache-control') === null) res.header('Cache-Control', value)
}

/** Redirect to trailing slash so relative paths in HTML resolve correctly. */
function slashRedirect(ctx: RequestContext, url: URL): void {
  // A path-only Location, with one leading slash: `//x/` would name another host
  ctx.res.redirect(`/${url.pathname.replace(/^\/+/, '')}/${url.search}`, 301)
  defaultCacheControl(ctx.res, 'max-age=0')
}

function shouldFallback(method: string, accept: string | null, relativePath: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  const acceptValue = accept ?? '*/*'
  if (!acceptValue.includes('text/html') && !acceptValue.includes('*/*')) return false
  // Read by machines: an HTML page with 200 would mislead them
  if (segmentsOf(relativePath)[0] === '.well-known') return false
  const segments = relativePath.split('/')
  const last = segments[segments.length - 1] ?? ''
  const ext = extname(last).toLowerCase()
  return ext === '' || ext === '.html' || ext === '.htm'
}

function setValidators(file: StaticEntry | Variant, size: number, mtimeMs: number, encoding?: string): void {
  file.size = size
  file.mtimeMs = mtimeMs
  file.etag = generateETag(file, encoding)
  file.lastModified = new Date(mtimeMs).toUTCString()
}

/** The q of an Accept-Encoding item: 1 without one, 0 for one that is not a number. */
function qualityOf(params: string): number {
  for (const param of params.split(';')) {
    const eq = param.indexOf('=')
    if (eq !== -1 && param.slice(0, eq).trim().toLowerCase() === 'q') {
      const q = Number(param.slice(eq + 1).trim())
      return Number.isNaN(q) ? 0 : q
    }
  }
  return 1
}

/** The bits of the CODINGS that Accept-Encoding allows: q above 0, listed or through `*` (RFC 9110 §12.5.3). */
function acceptedCodings(header: string | null): number {
  if (header === null) return 0
  let listed = 0
  let allowed = 0
  let star = false
  for (const item of header.split(',')) {
    const semi = item.indexOf(';')
    const name = (semi === -1 ? item : item.slice(0, semi)).trim().toLowerCase()
    const q = semi === -1 ? 1 : qualityOf(item.slice(semi + 1))
    if (name === '*') {
      star = q > 0
      continue
    }
    const coding = CODINGS.find((c) => c.encoding === name)
    if (coding === undefined) continue
    listed |= coding.bit
    if (q > 0) allowed |= coding.bit
  }
  return star ? allowed | (ALL_CODINGS & ~listed) : allowed
}

function negotiate(req: Request): Negotiation | null {
  // A range is always cut from the file itself
  if (req.headers.has('range')) return null
  const accepts = acceptedCodings(req.headers.get('accept-encoding'))
  return accepts === 0 ? null : { accepts, variant: null }
}

function pick(variants: readonly Variant[], accepts: number): Variant | null {
  for (const variant of variants) if ((variant.bit & accepts) !== 0) return variant
  return null
}

/** The variant, if this request's stats still allow it: gone, or older than the file - the file itself goes out. */
function checked(variant: Variant, stat: SourceStat | null, fileStat: SourceStat): Variant | null {
  if (stat === null || stat.mtimeMs < fileStat.mtimeMs) return null
  if (stat.size !== variant.size || stat.mtimeMs !== variant.mtimeMs) {
    setValidators(variant, stat.size, stat.mtimeMs, variant.encoding)
  }
  return variant
}

/** Appended to a Vary already on ctx.res, as cors() appends Origin. */
function varyOnAcceptEncoding(res: ResponseBuilder): void {
  const vary = res.getHeader('vary')
  if (!vary) {
    res.header('Vary', 'Accept-Encoding')
    return
  }
  const names = vary.split(',').map((name) => name.trim().toLowerCase())
  if (names.includes('*') || names.includes('accept-encoding')) return
  res.header('Vary', `${vary}, Accept-Encoding`)
}

function track(cache: StaticCache, key: string, lookup: Lookup): void {
  cache.inFlight.set(key, lookup)
  const done = (): void => {
    if (cache.inFlight.get(key) === lookup) cache.inFlight.delete(key)
  }
  lookup.promise.then(done, done)
}

export function createHandler(
  source: StaticSource,
  options: ServeStaticOptions = {},
  now: () => number = () => performance.now(),
): (ctx: RequestContext) => Promise<void> {
  const {
    index = 'index.html',
    maxAge = 0,
    immutable = false,
    cacheControl,
    getMimeType = defaultGetMimeType,
    etag: etagEnabled = true,
    dotfiles = false,
    fallback = false,
    notFound = false,
    extensions = [],
    redirect: redirectDirs = true,
    precompressed = false,
    cache: cacheOption = true,
  } = options

  const cacheOptions = cacheOption === false ? null : cacheOption === true ? {} : cacheOption
  const ttl = cacheOptions?.ttl ?? 10_000
  const memoryFileSize = cacheOptions?.memoryFileSize ?? 0
  const cache =
    cacheOptions === null
      ? null
      : new StaticCache(cacheOptions.maxEntries ?? 10_000, cacheOptions.memoryBudget ?? 32 * 1024 * 1024)
  const fallbackKey = fallback === false ? null : normalizePath(fallback)
  const notFoundKey = notFound === false ? null : normalizePath(notFound)
  const suffixes = extensions.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))
  const maxAgeValue = `public, max-age=${maxAge}${immutable ? ', immutable' : ''}`

  // rel: the path of the file served inside the mount, as it was looked up
  function buildEntry(key: string, redirect: boolean, rel: string, stat: SourceStat): StaticEntry {
    const entry: StaticEntry = {
      key,
      redirect,
      target: stat.abs,
      // A custom getMimeType() or cacheControl() can throw: here, before anything is written to ctx.res
      contentType: redirect ? '' : withCharset(getMimeType(stat.abs)),
      cacheControl: redirect || cacheControl === undefined ? undefined : cacheControl(rel),
      size: 0,
      mtimeMs: 0,
      etag: '',
      lastModified: '',
      bytes: null,
      variants: null,
      resolvedAt: now(),
    }
    setValidators(entry, stat.size, stat.mtimeMs)
    return entry
  }

  async function resolveFile(rel: string): Promise<SourceStat | null> {
    const found = await source.resolve(rel)
    return found?.isFile ? found : null
  }

  async function variantsOf(rel: string): Promise<Variant[] | null> {
    const found = await Promise.all(CODINGS.map((coding) => resolveFile(rel + coding.suffix)))
    let variants: Variant[] | null = null
    for (let i = 0; i < CODINGS.length; i++) {
      const stat = found[i]
      if (stat === null || stat === undefined) continue
      const { encoding, bit } = CODINGS[i]!
      const variant: Variant = { encoding, bit, abs: stat.abs, size: 0, mtimeMs: 0, etag: '', lastModified: '' }
      setValidators(variant, stat.size, stat.mtimeMs, encoding)
      if (variants === null) variants = []
      variants.push(variant)
    }
    return variants
  }

  // Candidates in order: the file; a directory with its index, served with the trailing slash and redirected to it
  // without; with `extensions`, the path with each of them
  async function lookup(key: string): Promise<StaticEntry | null> {
    const trailingSlash = key.endsWith('/')
    const path = trailingSlash ? key.slice(0, -1) : key
    let rel = path
    let file: SourceStat | null = null
    let redirect = false
    if (!trailingSlash) {
      const found = await source.resolve(path)
      if (found?.isFile) {
        file = found
      } else if (found?.isDirectory && index) {
        rel = posix.join(path, index)
        file = await resolveFile(rel)
        redirect = file !== null && redirectDirs
      }
      if (file === null && suffixes.length > 0 && posix.extname(path) === '') {
        for (const suffix of suffixes) {
          rel = path + suffix
          file = await resolveFile(rel)
          if (file !== null) break
        }
      }
    } else if (index) {
      rel = posix.join(path, index)
      file = await resolveFile(rel)
    }
    if (file === null) return null
    const entry = buildEntry(key, redirect, rel, file)
    if (precompressed && !redirect) entry.variants = await variantsOf(rel)
    return entry
  }

  // Misses are not cached; concurrent ones for a key share one lookup, which never joins a background re-resolve
  function miss(cache: StaticCache, key: string): Promise<StaticEntry | null> {
    const current = cache.inFlight.get(key)
    if (current !== undefined && current.from === undefined) return current.promise
    const promise = lookup(key).then((found) => {
      if (found !== null) cache.set(found)
      return found
    })
    track(cache, key, { promise, from: undefined })
    return promise
  }

  function reResolve(cache: StaticCache, entry: StaticEntry): void {
    if (cache.inFlight.has(entry.key)) return
    const promise = lookup(entry.key)
    track(cache, entry.key, { promise, from: entry })
    promise
      .then((found) => {
        // A newer entry, or none, is never overwritten
        if (cache.get(entry.key) !== entry) return
        if (found === null) {
          cache.delete(entry)
        } else if (found.redirect === entry.redirect && found.target === entry.target) {
          entry.contentType = found.contentType
          entry.cacheControl = found.cacheControl
          entry.variants = found.variants
          entry.resolvedAt = found.resolvedAt
        } else {
          cache.set(found)
        }
      })
      .catch(() => {
        // The entry stays, until the next ttl
        entry.resolvedAt = now()
      })
  }

  /** The variant a request takes of an entry a lookup has just found; null - none, or older than the file. */
  function take(entry: StaticEntry | null, negotiation: Negotiation): StaticEntry | null {
    const variant = entry?.variants ? pick(entry.variants, negotiation.accepts) : null
    negotiation.variant = variant !== null && variant.mtimeMs >= entry!.mtimeMs ? variant : null
    return entry
  }

  async function find(key: string, negotiation: Negotiation | null): Promise<StaticEntry | null> {
    if (cache === null) return negotiation === null ? lookup(key) : take(await lookup(key), negotiation)
    const entry = cache.get(key)
    if (entry !== undefined) {
      const variant = negotiation !== null && entry.variants !== null ? pick(entry.variants, negotiation.accepts) : null
      let stat: SourceStat | null
      let variantStat: SourceStat | null = null
      if (variant === null) stat = await source.check(entry.target)
      else [stat, variantStat] = await Promise.all([source.check(entry.target), source.check(variant.abs)])
      if (stat !== null) {
        if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) {
          setValidators(entry, stat.size, stat.mtimeMs)
          cache.dropBytes(entry)
        }
        if (negotiation !== null) negotiation.variant = variant === null ? null : checked(variant, variantStat, stat)
        if (now() - entry.resolvedAt >= ttl) reResolve(cache, entry)
        return entry
      }
      cache.delete(entry)
    }
    return negotiation === null ? miss(cache, key) : take(await miss(cache, key), negotiation)
  }

  /** Reads the whole file and keeps it in memory when it still matches the entry. */
  async function readToMemory(
    cache: StaticCache,
    entry: StaticEntry,
    size: number,
    mtimeMs: number,
  ): Promise<SourceBody | null> {
    const read = await source.body(entry.target, size, null, false)
    if (read === null) return null
    let bytes: Uint8Array<ArrayBuffer>
    if (read instanceof Uint8Array) {
      bytes = read
    } else {
      try {
        bytes = new Uint8Array(await new Response(read).arrayBuffer())
      } catch (err) {
        if (isGone(err)) return null
        throw err
      }
    }
    if (entry.size === size && entry.mtimeMs === mtimeMs && bytes.byteLength === size) cache.keepBytes(entry, bytes)
    return bytes
  }

  // cacheControl() and maxAge replace a Cache-Control that middleware set, the defaults do not; the fallback page
  // takes neither
  function fileCacheControl(res: ResponseBuilder, entry: StaticEntry, isFallback: boolean): void {
    if (isFallback) defaultCacheControl(res, 'no-cache')
    else if (entry.cacheControl !== undefined) {
      if (entry.cacheControl !== null) res.header('Cache-Control', entry.cacheControl)
    } else if (maxAge > 0) res.header('Cache-Control', maxAgeValue)
    else defaultCacheControl(res, 'max-age=0')
  }

  // Every branch sets the status: one set before the handler (`@Status`, a middleware) must not stay on the file.
  // false: the file is gone, and nothing of it is on ctx.res.
  async function sendFile(
    ctx: RequestContext,
    entry: StaticEntry,
    kind: Kind,
    variant: Variant | null,
  ): Promise<boolean> {
    const { size, mtimeMs, etag, lastModified } = variant ?? entry
    const req = ctx.req
    const page = kind === 'notFound'

    // `etag: false` turns conditional GET off: no validators go out, none are honoured. The 404 page has none
    const ifNoneMatch = etagEnabled && !page ? req.headers.get('if-none-match') : null
    const ifModifiedSince = etagEnabled && !page ? req.headers.get('if-modified-since') : null
    let notModified = false
    if (ifNoneMatch) {
      if (matchETag(ifNoneMatch, etag)) notModified = true
    } else if (ifModifiedSince) {
      const since = Date.parse(ifModifiedSince)
      if (!Number.isNaN(since) && Math.floor(mtimeMs / 1000) <= Math.floor(since / 1000)) {
        notModified = true
      }
    }

    if (notModified) {
      ctx.res.status(304).header('ETag', etag).header('Last-Modified', lastModified)
      if (entry.variants !== null) varyOnAcceptEncoding(ctx.res)
      fileCacheControl(ctx.res, entry, kind === 'fallback')
      return true
    }

    // The fallback and the 404 page always go out whole
    const requestRange = req.headers.get('range')
    let rangeHeader = kind === 'file' ? requestRange : null
    const ifRange = req.headers.get('if-range')
    if (rangeHeader && ifRange) {
      const looksLikeETag = ifRange.startsWith('"') || ifRange.startsWith('W/')
      const matches = looksLikeETag ? ifRange.trim() === etag : ifRange.trim() === lastModified
      if (!matches) rangeHeader = null
    }

    const range = parseRange(rangeHeader, size)

    let body: SourceBody | null = null
    let length = 0
    if (range !== 'unsatisfiable') {
      length = range ? range.end - range.start + 1 : size
      // Nothing to read: the file is opened only for a body that goes out
      if (req.method !== 'HEAD' && length > 0) {
        if (variant !== null) {
          // A request with a Range never takes a variant
          body = await source.body(variant.abs, size, null, true)
          // Gone since its stat: the file itself goes out
          if (body === null) return sendFile(ctx, entry, kind, null)
        } else if (entry.bytes !== null) {
          body = range ? entry.bytes.subarray(range.start, range.end + 1) : entry.bytes
        } else if (
          range === null &&
          cache !== null &&
          size <= memoryFileSize &&
          cache.get(entry.key) === entry &&
          cache.canKeep(size)
        ) {
          body = await readToMemory(cache, entry, size, mtimeMs)
        } else {
          // A Range the answer does not honour must not reach Bun's server with a file body; Bun leaves a 404 whole
          body = await source.body(entry.target, size, range, range !== null || requestRange === null || page)
        }
        if (body === null) {
          cache?.delete(entry)
          return false
        }
        if (body instanceof Uint8Array) length = body.byteLength
      }
    }

    // Written once the body is in hand. A header that throws leaves the body off ctx.res: a stream, which holds the file
    // open, is cancelled here
    const res = ctx.res
    try {
      res.header('Content-Type', entry.contentType)
      if (page) {
        defaultCacheControl(res, 'no-cache')
      } else {
        // A variant is sent whole: a range is cut from the file itself
        if (kind === 'file' && variant === null) res.header('Accept-Ranges', 'bytes')
        if (etagEnabled) res.header('ETag', etag).header('Last-Modified', lastModified)
        if (entry.variants !== null) varyOnAcceptEncoding(res)
        if (variant !== null) res.header('Content-Encoding', variant.encoding)

        if (range === 'unsatisfiable') {
          res.status(416).header('Content-Range', `bytes */${size}`)
          defaultCacheControl(res, 'max-age=0')
          return true
        }

        fileCacheControl(res, entry, kind === 'fallback')
        if (range) res.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
      }
      res.status(range ? 206 : page ? 404 : 200).header('Content-Length', String(length))
    } catch (err) {
      if (body instanceof ReadableStream) body.cancel().catch(() => {})
      throw err
    }

    if (body instanceof ReadableStream) res.stream(body)
    else if (body !== null) res.body(body)
    return true
  }

  /** Every 404 of the handler: the `notFound` page when it is there. */
  async function sendNotFound(ctx: RequestContext): Promise<void> {
    if (notFoundKey !== null) {
      const page = await find(notFoundKey, null)
      if (page !== null && !page.redirect && (await sendFile(ctx, page, 'notFound', null))) return
    }
    throw notFoundError(ctx)
  }

  return async (ctx: RequestContext): Promise<void> => {
    const decoded = decodePath(ctx.params['*'] ?? '')
    const url = parseUrl(ctx.req.url)
    // The router strips a trailing slash from the wildcard, an encoded one (`%2F`) stays in it
    const trailingSlash = url.pathname.endsWith('/') || decoded.endsWith('/')
    let path = normalizePath(decoded)
    if (path === '..' || path.startsWith('../')) return sendNotFound(ctx)
    let key = trailingSlash ? `${path}/` : path

    if (path === '.') {
      if (!index) return sendNotFound(ctx)

      if (!trailingSlash) {
        if (redirectDirs) {
          slashRedirect(ctx, url)
          return
        }
        key = './'
      }

      path = index
    }

    // Dotfile guard - hard 404, no SPA fallback (so a request to /.git/HEAD
    // can't slip through to index.html when fallback is configured).
    if (!dotfiles && containsDotSegment(path)) return sendNotFound(ctx)

    const negotiation = precompressed ? negotiate(ctx.req) : null
    const entry = await find(key, negotiation)
    if (entry !== null) {
      if (entry.redirect) {
        slashRedirect(ctx, url)
        return
      }
      if (await sendFile(ctx, entry, 'file', negotiation?.variant ?? null)) return
    }

    if (fallbackKey !== null && shouldFallback(ctx.req.method, ctx.req.headers.get('accept'), path)) {
      const page = await find(fallbackKey, negotiation)
      if (page !== null && !page.redirect && (await sendFile(ctx, page, 'fallback', negotiation?.variant ?? null))) {
        return
      }
    }

    return sendNotFound(ctx)
  }
}
