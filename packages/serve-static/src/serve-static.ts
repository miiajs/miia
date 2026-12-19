import type { Miia, RequestContext } from '@miiajs/core'
import { createFsSource } from './fs-source.js'
import { containsDotSegment, createHandler } from './handler.js'

export interface ServeStaticOptions {
  /** Index file for directory requests (default: 'index.html') */
  index?: string | false
  /** Cache-Control max-age in seconds (default: 0) */
  maxAge?: number
  /** `immutable` when maxAge > 0 (default: false) */
  immutable?: boolean
  /** Cache-Control of a file, wins over maxAge / immutable; null - no header. Called when the entry is built, with the relative posix path of the file served (`_nuxt/app.js`) */
  cacheControl?: (path: string) => string | null
  /** Custom MIME type resolver. Falls back to built-in map when omitted */
  getMimeType?: (path: string) => string
  /** Send ETag and Last-Modified, honor If-None-Match / If-Modified-Since (default: true) */
  etag?: boolean
  /** Allow serving files whose URL has a segment starting with `.` (default: false) */
  dotfiles?: boolean
  /** Path inside `root` to serve when the requested file is missing and the request looks like a SPA navigation (default: false) */
  fallback?: string | false
  /** A file in `root` sent with status 404 when nothing is found; checked for dotfiles at startup, like fallback (default: false) */
  notFound?: string | false
  /** For a path with no extension and no trailing slash: ['html'] or ['.html'] serves /about from about.html */
  extensions?: string[]
  /** A directory without the trailing slash -> 301 (default: true); false - its index at once */
  redirect?: boolean
  /** A ready .br / .zst / .gz next to the file, when the client accepts it (default: false) */
  precompressed?: boolean
  /** Cache of resolved paths and their headers (default: true); false - realpath + stat on every request */
  cache?: boolean | StaticCacheOptions
}

export interface StaticCacheOptions {
  /** Milliseconds between background re-resolves of a path (default: 10000); Infinity - never */
  ttl?: number
  /** How many paths to keep, oldest out first (default: 10000) */
  maxEntries?: number
  /** Keep the bytes of files up to this size in memory (default: 0 - off) */
  memoryFileSize?: number
  /** Total bytes kept in memory (default: 32 MiB) */
  memoryBudget?: number
}

export interface ServeStaticMountOptions extends ServeStaticOptions {
  /** Keep the mount at `prefix` when the app runs under a `globalPrefix` (default: false) */
  skipGlobalPrefix?: boolean
}

function checkCacheOptions(cache: unknown): void {
  if (cache === undefined || typeof cache === 'boolean') return
  if (typeof cache !== 'object' || cache === null) {
    throw new TypeError('[serve-static] cache must be a boolean or an object')
  }
  const { ttl, maxEntries, memoryFileSize, memoryBudget } = cache as StaticCacheOptions
  if (ttl !== undefined && !(typeof ttl === 'number' && ttl > 0)) {
    throw new TypeError(
      `[serve-static] cache.ttl must be a number above 0 or Infinity, got ${String(ttl)}; use cache: false to turn the cache off`,
    )
  }
  if (maxEntries !== undefined && !(Number.isInteger(maxEntries) && maxEntries > 0)) {
    throw new TypeError(`[serve-static] cache.maxEntries must be a positive integer, got ${String(maxEntries)}`)
  }
  for (const [name, value] of [
    ['memoryFileSize', memoryFileSize],
    ['memoryBudget', memoryBudget],
  ] as const) {
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) {
      throw new TypeError(`[serve-static] cache.${name} must be a finite number of 0 or more, got ${String(value)}`)
    }
  }
}

function checkPage(name: 'fallback' | 'notFound', page: string | false, dotfiles: boolean): void {
  if (page !== false && !dotfiles && containsDotSegment(page)) {
    throw new Error(`[serve-static] ${name} '${page}' contains a dotfile segment but dotfiles are disabled`)
  }
}

function checkExtensions(extensions: unknown): void {
  if (extensions === undefined) return
  if (!Array.isArray(extensions)) {
    throw new TypeError('[serve-static] extensions must be an array of strings')
  }
  for (const ext of extensions) {
    const name = typeof ext === 'string' && ext.startsWith('.') ? ext.slice(1) : ext
    if (typeof name !== 'string' || name === '' || /[./\\]/.test(name)) {
      throw new TypeError(`[serve-static] extensions: '${String(ext)}' is not an extension such as 'html' or '.html'`)
    }
  }
}

export function createStaticHandler(
  root: string,
  options: ServeStaticOptions = {},
): (ctx: RequestContext) => Promise<void> {
  const { fallback = false, notFound = false, dotfiles = false } = options
  checkPage('fallback', fallback, dotfiles)
  checkPage('notFound', notFound, dotfiles)
  checkExtensions(options.extensions)
  if (options.cacheControl !== undefined && typeof options.cacheControl !== 'function') {
    throw new TypeError('[serve-static] cacheControl must be a function')
  }
  checkCacheOptions(options.cache)

  return createHandler(createFsSource(root), options)
}

export function serveStatic(app: Miia, prefix: string, root: string, options?: ServeStaticMountOptions): void {
  app.addRoute('GET', `${prefix}/*`, createStaticHandler(root, options), {
    skipGlobalPrefix: options?.skipGlobalPrefix,
  })
}
