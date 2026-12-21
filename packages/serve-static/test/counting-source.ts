import { createFsSource } from '../src/fs-source.js'
import type { SourceBody, StaticSource } from '../src/source.js'

export interface CountingSource extends StaticSource {
  calls: { resolve: string[]; check: string[]; body: string[] }
  /** The streams body() handed out, and how many of them were cancelled */
  streams: { opened: number; cancelled: number }
  /** Every resolve() started so far */
  resolving: Promise<unknown>[]
  /** The next resolve() waits until the returned function is called */
  holdNextResolve(): () => void
  /** Runs inside body() before it delegates, e.g. to delete the file */
  beforeBody: ((abs: string) => void) | null
}

/** A source over the file system that records its calls. */
export function countingSource(root: string, runtime?: 'bun' | 'other'): CountingSource {
  const fs = createFsSource(root, runtime)
  let hold: Promise<void> | null = null

  // The same bytes through a stream that counts its cancel()
  const counted = (body: SourceBody | null): SourceBody | null => {
    if (!(body instanceof ReadableStream)) return body
    source.streams.opened++
    const reader = body.getReader()
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel(reason) {
        source.streams.cancelled++
        return reader.cancel(reason)
      },
    })
  }

  const source: CountingSource = {
    calls: { resolve: [], check: [], body: [] },
    streams: { opened: 0, cancelled: 0 },
    resolving: [],
    beforeBody: null,
    holdNextResolve() {
      let release!: () => void
      hold = new Promise<void>((resolve) => {
        release = resolve
      })
      return release
    },
    resolve(rel) {
      source.calls.resolve.push(rel)
      const wait = hold
      hold = null
      const result = wait === null ? fs.resolve(rel) : wait.then(() => fs.resolve(rel))
      source.resolving.push(result)
      return result
    },
    check(abs) {
      source.calls.check.push(abs)
      return fs.check(abs)
    },
    body(abs, size, range, native) {
      source.calls.body.push(abs)
      source.beforeBody?.(abs)
      const body = fs.body(abs, size, range, native)
      return body instanceof Promise ? body.then(counted) : (counted(body) as SourceBody)
    },
  }
  return source
}

/** Waits for every resolve() started so far and for what the handler does with the results. */
export async function settle(source: CountingSource): Promise<void> {
  await Promise.allSettled(source.resolving)
  await new Promise((resolve) => setTimeout(resolve, 0))
}
