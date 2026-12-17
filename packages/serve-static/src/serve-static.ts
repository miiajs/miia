import { createReadStream, realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { BadRequestException, NotFoundException } from '@miiajs/core'
import type { Miia, RequestContext, ResponseBuilder } from '@miiajs/core'
import { generateETag, matchETag } from './etag.js'
import { getMimeType as defaultGetMimeType, withCharset } from './mime-types.js'
import { parseRange } from './range.js'

export interface ServeStaticOptions {
  /** Index file for directory requests (default: 'index.html') */
  index?: string | false
  /** Cache-Control max-age in seconds (default: 0) */
  maxAge?: number
  /** Custom MIME type resolver. Falls back to built-in map when omitted */
  getMimeType?: (path: string) => string
  /** Send ETag and Last-Modified, honor If-None-Match / If-Modified-Since (default: true) */
  etag?: boolean
  /** Allow serving files whose URL has a segment starting with `.` (default: false) */
  dotfiles?: boolean
  /** Path inside `root` to serve when the requested file is missing and the request looks like a SPA navigation (default: false) */
  fallback?: string | false
}

export interface ServeStaticMountOptions extends ServeStaticOptions {
  /** Keep the mount at `prefix` when the app runs under a `globalPrefix` (default: false) */
  skipGlobalPrefix?: boolean
}

function segmentsOf(path: string): string[] {
  return path.split(/[/\\]/).filter((seg) => seg.length > 0)
}

/** A segment that starts with `.`, except `.well-known` as the first one (RFC 8615). */
function containsDotSegment(path: string): boolean {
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
function notFound(ctx: RequestContext): NotFoundException {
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

export function createStaticHandler(
  root: string,
  options: ServeStaticOptions = {},
): (ctx: RequestContext) => Promise<void> {
  const {
    index = 'index.html',
    maxAge = 0,
    getMimeType = defaultGetMimeType,
    etag: etagEnabled = true,
    dotfiles = false,
    fallback = false,
  } = options

  // realpathSync resolves any symlinks in the root path itself - common in
  // Docker/atomic deploy setups (e.g. /app/current → /app/releases/xxx).
  // Must be sync so createStaticHandler stays sync; cost is one syscall at startup.
  const resolvedRoot = realpathSync(resolve(root))

  if (fallback !== false && !dotfiles && containsDotSegment(fallback)) {
    throw new Error(`[serve-static] fallback '${fallback}' contains a dotfile segment but dotfiles are disabled`)
  }

  async function resolvePath(relativePath: string): Promise<{ realPath: string; stats: Stats } | null> {
    const filePath = normalize(join(resolvedRoot, relativePath))

    // Lexical traversal protection - the separator keeps out a sibling that merely starts with the root's name
    if (filePath !== resolvedRoot && !filePath.startsWith(resolvedRoot + sep)) return null

    // Resolve symlinks inside root and re-check prefix - prevents symlink escape
    // where a file inside root links to something outside.
    const realPath = await realpath(filePath).catch(() => null)
    if (!realPath || (realPath !== resolvedRoot && !realPath.startsWith(resolvedRoot + sep))) {
      return null
    }

    let stats: Stats
    try {
      stats = await stat(realPath)
    } catch {
      return null
    }

    return { realPath, stats }
  }

  async function resolveFile(relativePath: string): Promise<{ realPath: string; stats: Stats } | null> {
    const resolved = await resolvePath(relativePath)
    return resolved?.stats.isFile() ? resolved : null
  }

  // maxAge replaces a Cache-Control that middleware set, the defaults do not; the fallback page never takes maxAge
  function fileCacheControl(res: ResponseBuilder, isFallback: boolean): void {
    if (isFallback) defaultCacheControl(res, 'no-cache')
    else if (maxAge > 0) res.header('Cache-Control', `public, max-age=${maxAge}`)
    else defaultCacheControl(res, 'max-age=0')
  }

  // Every branch sets the status: one set before the handler (`@Status`, a middleware) must not stay on the file
  function sendFile(
    ctx: RequestContext,
    { realPath, stats }: { realPath: string; stats: Stats },
    isFallback: boolean,
  ): void {
    const res = ctx.res

    const etag = generateETag(stats)
    const lastModified = new Date(stats.mtimeMs).toUTCString()
    const lastModifiedSec = Math.floor(stats.mtimeMs / 1000)

    // `etag: false` turns conditional GET off: no validators go out, none are honoured
    const ifNoneMatch = etagEnabled ? ctx.req.headers.get('if-none-match') : null
    const ifModifiedSince = etagEnabled ? ctx.req.headers.get('if-modified-since') : null
    let notModified = false
    if (ifNoneMatch) {
      if (matchETag(ifNoneMatch, etag)) notModified = true
    } else if (ifModifiedSince) {
      const since = Date.parse(ifModifiedSince)
      if (!Number.isNaN(since) && lastModifiedSec <= Math.floor(since / 1000)) {
        notModified = true
      }
    }

    if (notModified) {
      res.status(304).header('ETag', etag).header('Last-Modified', lastModified)
      fileCacheControl(res, isFallback)
      return
    }

    // The fallback page always goes out whole
    let rangeHeader = isFallback ? null : ctx.req.headers.get('range')
    const ifRange = ctx.req.headers.get('if-range')
    if (rangeHeader && ifRange) {
      const looksLikeETag = ifRange.startsWith('"') || ifRange.startsWith('W/')
      const matches = looksLikeETag ? ifRange.trim() === etag : ifRange.trim() === lastModified
      if (!matches) rangeHeader = null
    }

    const range = parseRange(rangeHeader, stats.size)

    // A custom getMimeType() can throw, and the error response keeps the headers already on ctx.res
    const contentType = withCharset(getMimeType(realPath))
    res.header('Content-Type', contentType)
    if (!isFallback) res.header('Accept-Ranges', 'bytes')
    if (etagEnabled) res.header('ETag', etag).header('Last-Modified', lastModified)

    if (range === 'unsatisfiable') {
      res.status(416).header('Content-Range', `bytes */${stats.size}`)
      defaultCacheControl(res, 'max-age=0')
      return
    }

    fileCacheControl(res, isFallback)

    let status = 200
    let start = 0
    let end = stats.size === 0 ? 0 : stats.size - 1
    if (range) {
      status = 206
      start = range.start
      end = range.end
      res.header('Content-Range', `bytes ${start}-${end}/${stats.size}`)
    }

    const length = stats.size === 0 ? 0 : end - start + 1
    res.status(status).header('Content-Length', String(length))

    // Nothing to read: the file is opened only for a body that goes out
    if (ctx.req.method === 'HEAD' || stats.size === 0) return

    const streamOpts = range ? { start, end } : undefined
    res.stream(Readable.toWeb(createReadStream(realPath, streamOpts)) as unknown as ReadableStream)
  }

  return async (ctx: RequestContext): Promise<void> => {
    let relativePath = decodePath(ctx.params['*'] ?? '')
    const mountRoot = relativePath === ''
    const url = parseUrl(ctx.req.url)
    // The router strips a trailing slash from the wildcard, an encoded one (`%2F`) stays in it
    const trailingSlash = url.pathname.endsWith('/') || relativePath.endsWith('/')

    if (mountRoot) {
      if (!index) {
        throw notFound(ctx)
      }

      if (!trailingSlash) {
        slashRedirect(ctx, url)
        return
      }

      relativePath = index
    }

    // Dotfile guard - hard 404, no SPA fallback (so a request to /.git/HEAD
    // can't slip through to index.html when fallback is configured).
    if (!dotfiles && containsDotSegment(relativePath)) {
      throw notFound(ctx)
    }

    const resolved = await resolvePath(relativePath)
    // A file URL with a trailing slash is no match
    if (resolved?.stats.isFile() && (mountRoot || !trailingSlash)) {
      sendFile(ctx, resolved, false)
      return
    }

    // A subdirectory with an index file: the same trailing-slash redirect as the mount root
    if (index && resolved?.stats.isDirectory()) {
      const indexFile = await resolveFile(`${relativePath}/${index}`)
      if (indexFile) {
        if (trailingSlash) sendFile(ctx, indexFile, false)
        else slashRedirect(ctx, url)
        return
      }
    }

    if (fallback !== false && shouldFallback(ctx.req.method, ctx.req.headers.get('accept'), relativePath)) {
      const page = await resolveFile(fallback)
      if (page !== null) {
        sendFile(ctx, page, true)
        return
      }
    }

    throw notFound(ctx)
  }
}

export function serveStatic(app: Miia, prefix: string, root: string, options?: ServeStaticMountOptions): void {
  app.addRoute('GET', `${prefix}/*`, createStaticHandler(root, options), {
    skipGlobalPrefix: options?.skipGlobalPrefix,
  })
}
