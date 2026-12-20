import { createReadStream, realpathSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { join, normalize, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { isGone } from './source.js'
import type { SourceBody, SourceStat, StaticSource } from './source.js'

/** Up to this size a body is read whole where it is not sent as a file; above it, streamed. */
export const BUFFER_LIMIT = 512 * 1024

function toStat(abs: string, stats: Stats): SourceStat {
  return { abs, size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile(), isDirectory: stats.isDirectory() }
}

function fileStream(abs: string, range: { start: number; end: number } | null): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(abs, range ?? undefined)) as unknown as ReadableStream<Uint8Array>
}

async function readWhole<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (err) {
    if (isGone(err)) return null
    throw err
  }
}

export function createFsSource(
  root: string,
  runtime: 'bun' | 'other' = 'Bun' in globalThis ? 'bun' : 'other',
): StaticSource {
  // realpathSync resolves any symlinks in the root path itself - common in
  // Docker/atomic deploy setups (e.g. /app/current → /app/releases/xxx).
  // Must be sync so createStaticHandler stays sync; cost is one syscall at startup.
  const resolvedRoot = realpathSync(resolve(root))

  const inRoot = (path: string): boolean => path === resolvedRoot || path.startsWith(resolvedRoot + sep)

  return {
    async resolve(rel) {
      const filePath = normalize(join(resolvedRoot, rel))

      // Lexical traversal protection - the separator keeps out a sibling that merely starts with the root's name
      if (!inRoot(filePath)) return null

      // Resolve symlinks inside root and re-check prefix - prevents symlink escape
      // where a file inside root links to something outside.
      const realPath = await realpath(filePath).catch(() => null)
      if (!realPath || !inRoot(realPath)) return null

      try {
        return toStat(realPath, await stat(realPath))
      } catch {
        return null
      }
    },

    async check(abs) {
      let stats: Stats
      try {
        // lstat: a symlink put in place of the cached file goes back through resolve() and its root check
        stats = await lstat(abs)
      } catch (err) {
        if (isGone(err)) return null
        throw err
      }
      return stats.isFile() ? toStat(abs, stats) : null
    },

    body(abs, size, range, native) {
      if (runtime === 'bun') {
        // Bun's server applies a request's Range to a Bun.file body even at 200, but not to bytes or a node:fs stream
        if (native) return range ? Bun.file(abs).slice(range.start, range.end + 1) : Bun.file(abs)
        if (range === null && size <= BUFFER_LIMIT) return readWhole(() => Bun.file(abs).bytes())
        return fileStream(abs, range)
      }
      if (range === null && size <= BUFFER_LIMIT) return readWhole<SourceBody>(() => readFile(abs))
      return fileStream(abs, range)
    },
  }
}
