// Weak ETag (W/"size-mtime", W/"size-mtime-br" for a precompressed variant).
// RFC 9110 §13.1.5 lets only a strong validator match If-Range; the weak one is
// accepted there on purpose, as Express and Fastify do.
export function generateETag(stat: { size: number; mtimeMs: number }, encoding?: string): string {
  const size = stat.size.toString(16)
  const mtime = Math.floor(stat.mtimeMs).toString(16)
  return encoding === undefined ? `W/"${size}-${mtime}"` : `W/"${size}-${mtime}-${encoding}"`
}

export function matchETag(ifNoneMatch: string, etag: string): boolean {
  if (ifNoneMatch.trim() === '*') return true
  return ifNoneMatch.split(',').some((tag) => tag.trim() === etag)
}
