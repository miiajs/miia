import type { Stats } from 'node:fs'

// Weak ETag (W/"size-mtime"). RFC 9110 §13.1.5 lets only a strong validator
// match If-Range; the weak one is accepted there on purpose, as Express and
// Fastify do.
export function generateETag(stat: Stats): string {
  const size = stat.size.toString(16)
  const mtime = Math.floor(stat.mtimeMs).toString(16)
  return `W/"${size}-${mtime}"`
}

export function matchETag(ifNoneMatch: string, etag: string): boolean {
  if (ifNoneMatch.trim() === '*') return true
  return ifNoneMatch.split(',').some((tag) => tag.trim() === etag)
}
