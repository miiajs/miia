import type { Miia, RequestContext } from '@miiajs/core'
import { createFsSource } from './fs-source.js'
import { containsDotSegment, createHandler } from './handler.js'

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

export function createStaticHandler(
  root: string,
  options: ServeStaticOptions = {},
): (ctx: RequestContext) => Promise<void> {
  const { fallback = false, dotfiles = false } = options
  if (fallback !== false && !dotfiles && containsDotSegment(fallback)) {
    throw new Error(`[serve-static] fallback '${fallback}' contains a dotfile segment but dotfiles are disabled`)
  }
  checkCacheOptions(options.cache)

  return createHandler(createFsSource(root), options)
}

export function serveStatic(app: Miia, prefix: string, root: string, options?: ServeStaticMountOptions): void {
  app.addRoute('GET', `${prefix}/*`, createStaticHandler(root, options), {
    skipGlobalPrefix: options?.skipGlobalPrefix,
  })
}
