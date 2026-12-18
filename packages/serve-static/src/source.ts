export interface SourceStat {
  abs: string
  size: number
  mtimeMs: number
  isFile: boolean
  isDirectory: boolean
}

export type SourceBody = Uint8Array<ArrayBuffer> | Blob | ReadableStream<Uint8Array>

export interface StaticSource {
  /** realpath inside root + stat; null - missing or outside root */
  resolve(rel: string): Promise<SourceStat | null>
  /** stat of an already checked path (no realpath); null - gone or not a regular file */
  check(abs: string): Promise<SourceStat | null>
  /** body of [start, end]; native false - a body Bun does not slice; null - the file is gone (ENOENT) */
  body(
    abs: string,
    size: number,
    range: { start: number; end: number } | null,
    native: boolean,
  ): SourceBody | Promise<SourceBody | null>
}

/** A file system error that means the path is no longer there. */
export function isGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}
