import { createFsSource } from '../src/fs-source.js'
import type { StaticSource } from '../src/source.js'

export interface CountingSource extends StaticSource {
  calls: { resolve: string[]; check: string[]; body: string[] }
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

  const source: CountingSource = {
    calls: { resolve: [], check: [], body: [] },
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
      return fs.body(abs, size, range, native)
    },
  }
  return source
}

/** Waits for every resolve() started so far and for what the handler does with the results. */
export async function settle(source: CountingSource): Promise<void> {
  await Promise.allSettled(source.resolving)
  await new Promise((resolve) => setTimeout(resolve, 0))
}
