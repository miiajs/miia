import { extname, posix } from 'node:path'
import { BadRequestException, NotFoundException } from '@miiajs/core'
import type { RequestContext, ResponseBuilder } from '@miiajs/core'
import { StaticCache } from './cache.js'
import type { Lookup, StaticEntry } from './cache.js'
import { generateETag, matchETag } from './etag.js'
import { getMimeType as defaultGetMimeType, withCharset } from './mime-types.js'
import { parseRange } from './range.js'
import type { ServeStaticOptions } from './serve-static.js'
import { isGone } from './source.js'
import type { SourceBody, SourceStat, StaticSource } from './source.js'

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

function setValidators(entry: StaticEntry, size: number, mtimeMs: number): void {
  entry.size = size
  entry.mtimeMs = mtimeMs
  entry.etag = generateETag(entry)
  entry.lastModified = new Date(mtimeMs).toUTCString()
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
    getMimeType = defaultGetMimeType,
    etag: etagEnabled = true,
    dotfiles = false,
    fallback = false,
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

  function buildEntry(key: string, redirect: boolean, stat: SourceStat): StaticEntry {
    const entry: StaticEntry = {
      key,
      redirect,
      target: stat.abs,
      // A custom getMimeType() can throw: here, before anything is written to ctx.res
      contentType: redirect ? '' : withCharset(getMimeType(stat.abs)),
      size: 0,
      mtimeMs: 0,
      etag: '',
      lastModified: '',
      bytes: null,
      resolvedAt: now(),
    }
    setValidators(entry, stat.size, stat.mtimeMs)
    return entry
  }

  async function lookup(key: string): Promise<StaticEntry | null> {
    const trailingSlash = key.endsWith('/')
    const path = trailingSlash ? key.slice(0, -1) : key
    if (!trailingSlash) {
      const found = await source.resolve(path)
      if (found === null) return null
      if (found.isFile) return buildEntry(key, false, found)
      if (!index || !found.isDirectory) return null
    } else if (!index) {
      return null
    }
    // A directory with an index file: served with the trailing slash, redirected to it without
    const page = await source.resolve(posix.join(path, index))
    return page?.isFile ? buildEntry(key, !trailingSlash, page) : null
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

  async function find(key: string): Promise<StaticEntry | null> {
    if (cache === null) return lookup(key)
    const entry = cache.get(key)
    if (entry !== undefined) {
      const stat = await source.check(entry.target)
      if (stat !== null) {
        if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) {
          setValidators(entry, stat.size, stat.mtimeMs)
          cache.dropBytes(entry)
        }
        if (now() - entry.resolvedAt >= ttl) reResolve(cache, entry)
        return entry
      }
      cache.delete(entry)
    }
    return miss(cache, key)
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

  // maxAge replaces a Cache-Control that middleware set, the defaults do not; the fallback page never takes maxAge
  function fileCacheControl(res: ResponseBuilder, isFallback: boolean): void {
    if (isFallback) defaultCacheControl(res, 'no-cache')
    else if (maxAge > 0) res.header('Cache-Control', `public, max-age=${maxAge}`)
    else defaultCacheControl(res, 'max-age=0')
  }

  // Every branch sets the status: one set before the handler (`@Status`, a middleware) must not stay on the file.
  // false: the file is gone, and nothing of it is on ctx.res.
  async function sendFile(ctx: RequestContext, entry: StaticEntry, isFallback: boolean): Promise<boolean> {
    const { size, mtimeMs, etag, lastModified, contentType, bytes } = entry
    const req = ctx.req

    // `etag: false` turns conditional GET off: no validators go out, none are honoured
    const ifNoneMatch = etagEnabled ? req.headers.get('if-none-match') : null
    const ifModifiedSince = etagEnabled ? req.headers.get('if-modified-since') : null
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
      fileCacheControl(ctx.res, isFallback)
      return true
    }

    // The fallback page always goes out whole
    const requestRange = req.headers.get('range')
    let rangeHeader = isFallback ? null : requestRange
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
        if (bytes !== null) {
          body = range ? bytes.subarray(range.start, range.end + 1) : bytes
        } else if (
          range === null &&
          cache !== null &&
          size <= memoryFileSize &&
          cache.get(entry.key) === entry &&
          cache.canKeep(size)
        ) {
          body = await readToMemory(cache, entry, size, mtimeMs)
        } else {
          // A Range the answer does not honour must not reach Bun's server with a file body
          body = await source.body(entry.target, size, range, range !== null || requestRange === null)
        }
        if (body === null) {
          cache?.delete(entry)
          return false
        }
        if (body instanceof Uint8Array) length = body.byteLength
      }
    }

    // Written once the body is in hand
    const res = ctx.res
    res.header('Content-Type', contentType)
    if (!isFallback) res.header('Accept-Ranges', 'bytes')
    if (etagEnabled) res.header('ETag', etag).header('Last-Modified', lastModified)

    if (range === 'unsatisfiable') {
      res.status(416).header('Content-Range', `bytes */${size}`)
      defaultCacheControl(res, 'max-age=0')
      return true
    }

    fileCacheControl(res, isFallback)
    if (range) res.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
    res.status(range ? 206 : 200).header('Content-Length', String(length))

    if (body instanceof ReadableStream) res.stream(body)
    else if (body !== null) res.body(body)
    return true
  }

  return async (ctx: RequestContext): Promise<void> => {
    const decoded = decodePath(ctx.params['*'] ?? '')
    const url = parseUrl(ctx.req.url)
    // The router strips a trailing slash from the wildcard, an encoded one (`%2F`) stays in it
    const trailingSlash = url.pathname.endsWith('/') || decoded.endsWith('/')
    let path = normalizePath(decoded)
    if (path === '..' || path.startsWith('../')) throw notFoundError(ctx)
    const key = trailingSlash ? `${path}/` : path

    if (path === '.') {
      if (!index) {
        throw notFoundError(ctx)
      }

      if (!trailingSlash) {
        slashRedirect(ctx, url)
        return
      }

      path = index
    }

    // Dotfile guard - hard 404, no SPA fallback (so a request to /.git/HEAD
    // can't slip through to index.html when fallback is configured).
    if (!dotfiles && containsDotSegment(path)) {
      throw notFoundError(ctx)
    }

    const entry = await find(key)
    if (entry !== null) {
      if (entry.redirect) {
        slashRedirect(ctx, url)
        return
      }
      if (await sendFile(ctx, entry, false)) return
    }

    if (fallbackKey !== null && shouldFallback(ctx.req.method, ctx.req.headers.get('accept'), path)) {
      const page = await find(fallbackKey)
      if (page !== null && !page.redirect && (await sendFile(ctx, page, true))) return
    }

    throw notFoundError(ctx)
  }
}
