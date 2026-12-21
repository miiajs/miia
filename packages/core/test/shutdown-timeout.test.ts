import { afterEach, describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { TestApp } from '@miiajs/testing'
import type { LoggerService, MiiaOptions } from '../src/index.js'
import { createToken, Logger, Miia, provider } from '../src/index.js'

const HOOKS = createToken<object>('Hooks')

interface Run {
  app: Miia
  events: string[]
  warnings: string[]
}

function newApp(options: MiiaOptions = {}): Run {
  const events: string[] = []
  const warnings: string[] = []
  const logger: LoggerService = {
    log() {},
    error() {},
    warn(message) {
      warnings.push(message)
    },
  }
  const app = new Miia({ logger, shutdownHooks: false, ...options }).provide(
    provider(HOOKS, () => ({
      onShutdown() {
        events.push('onShutdown')
      },
      onDestroy() {
        events.push('onDestroy')
      },
    })),
  )
  return { app, events, warnings }
}

/** listen() through a stub adapter whose close() is `close`. */
async function listenWith(app: Miia, close: () => void | Promise<void>): Promise<void> {
  await app.listen(4040, () => ({ close }))
}

/** How long `promise` takes to settle, in ms, and how. */
async function timed(promise: Promise<unknown>): Promise<{ ms: number; error?: unknown }> {
  const started = performance.now()
  try {
    await promise
    return { ms: performance.now() - started }
  } catch (error) {
    return { ms: performance.now() - started, error }
  }
}

async function settled(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false
  promise.then(
    () => (done = true),
    () => (done = true),
  )
  await Bun.sleep(ms)
  return done
}

const never = () => new Promise<void>(() => {})

describe('shutdownTimeout', () => {
  it.each([0, -1, Number.NaN, '100', true, null])('rejects %p in the constructor', (value) => {
    expect(() => new Miia({ logger: false, shutdownTimeout: value as number })).toThrow(
      new TypeError(`[Miia] shutdownTimeout must be a number above 0, Infinity or false, got ${String(value)}`),
    )
  })

  it('takes a number above 0, Infinity and false', () => {
    for (const value of [1, 0.5, 10_000, Number.POSITIVE_INFINITY, false] as const) {
      expect(() => new Miia({ logger: false, shutdownTimeout: value })).not.toThrow()
    }
  })

  it('a constructor that rejects it leaves the global logger as it was', () => {
    const before = Logger.getLogger()
    expect(() => new Miia({ logger: false, shutdownTimeout: 0 })).toThrow(TypeError)
    expect(Logger.getLogger()).toBe(before)
  })

  it('a close that never ends: destroy() goes on after the timeout, warns and runs the hooks', async () => {
    const { app, events, warnings } = newApp({ shutdownTimeout: 50 })
    await listenWith(app, never)
    const { ms, error } = await timed(app.destroy())
    expect(error).toBeUndefined()
    expect(ms).toBeGreaterThanOrEqual(45)
    expect(ms).toBeLessThan(2000)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual(['The server did not close within 50 ms, shutting down with connections still open'])
  })

  it('a close that ends in time: no wait for the timeout and no warning, by default too', async () => {
    for (const close of [() => {}, () => Bun.sleep(5)]) {
      const { app, events, warnings } = newApp()
      await listenWith(app, close)
      const { ms } = await timed(app.destroy())
      expect(ms).toBeLessThan(1000)
      expect(events).toEqual(['onShutdown', 'onDestroy'])
      expect(warnings).toEqual([])
    }
  })

  it('a close that fails before the timeout: destroy() rejects with it after the hooks, no warning', async () => {
    const failure = new Error('close failed')
    const { app, events, warnings } = newApp({ shutdownTimeout: 1000 })
    await listenWith(app, async () => {
      await Bun.sleep(5)
      throw failure
    })
    const { ms, error } = await timed(app.destroy())
    expect(error).toBe(failure)
    expect(ms).toBeLessThan(1000)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual([])
  })

  it('a close that fails after the timeout fails nothing and is no unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    const emitter: NodeJS.EventEmitter = process
    process.on('unhandledRejection', onUnhandled)
    try {
      const { app, events, warnings } = newApp({ shutdownTimeout: 20 })
      let fail!: (error: Error) => void
      await listenWith(
        app,
        () =>
          new Promise<void>((_, reject) => {
            fail = reject
          }),
      )
      const { error } = await timed(app.destroy())
      expect(error).toBeUndefined()
      expect(events).toEqual(['onShutdown', 'onDestroy'])
      expect(warnings).toHaveLength(1)
      fail(new Error('late close failure'))
      await Bun.sleep(20)
      expect(unhandled).toEqual([])
    } finally {
      emitter.off('unhandledRejection', onUnhandled)
    }
  })

  it('a close that throws synchronously: destroy() rejects with it after the hooks, no warning', async () => {
    const failure = new Error('close threw')
    const { app, events, warnings } = newApp({ shutdownTimeout: 1000 })
    await listenWith(app, () => {
      throw failure
    })
    const { ms, error } = await timed(app.destroy())
    expect(error).toBe(failure)
    expect(ms).toBeLessThan(1000)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual([])
  })

  it('a logger whose warn() throws at the timeout: destroy() rejects with it after the hooks', async () => {
    const failure = new Error('warn failed')
    const logger: LoggerService = {
      log() {},
      error() {},
      warn() {
        throw failure
      },
    }
    const { app, events } = newApp({ shutdownTimeout: 20, logger })
    await listenWith(app, never)
    const { error } = await timed(app.destroy())
    expect(error).toBe(failure)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
  })

  it('false, Infinity and a delay longer than a timer holds: destroy() waits for the close', async () => {
    for (const shutdownTimeout of [false, Number.POSITIVE_INFINITY, 3_000_000_000] as const) {
      const { app, events, warnings } = newApp({ shutdownTimeout })
      let close!: () => void
      await listenWith(
        app,
        () =>
          new Promise<void>((resolve) => {
            close = resolve
          }),
      )
      const destroying = app.destroy()
      expect({ shutdownTimeout, settled: await settled(destroying, 60) }).toEqual({ shutdownTimeout, settled: false })
      expect(events).toEqual([])
      close()
      await destroying
      expect(events).toEqual(['onShutdown', 'onDestroy'])
      expect(warnings).toEqual([])
    }
  })

  it('without listen(), and through TestApp, there is no server to wait for', async () => {
    const { app, events, warnings } = newApp()
    await app.init()
    expect((await timed(app.destroy())).ms).toBeLessThan(1000)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual([])

    const testApp = await TestApp.create().compile()
    expect((await timed(testApp.close())).ms).toBeLessThan(1000)
  })
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

function eventStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: open\n\n'))
    },
  })
}

/** An event stream the client keeps open, its first event read. */
async function openStream(port: number): Promise<AbortController> {
  const aborter = new AbortController()
  const res = await fetch(`http://127.0.0.1:${port}/events`, { signal: aborter.signal })
  await res.body!.getReader().read()
  return aborter
}

describe.skipIf(!('Bun' in globalThis))("shutdownTimeout - Bun.serve under core's own listen()", () => {
  const clients: AbortController[] = []

  afterEach(() => {
    for (const client of clients.splice(0)) client.abort()
  })

  async function start(options: MiiaOptions): Promise<Run & { port: number }> {
    const run = newApp(options)
    run.app.addRoute('GET', '/events', (ctx) => {
      ctx.res.header('Content-Type', 'text/event-stream').stream(eventStream())
    })
    const port = await freePort()
    await run.app.listen(port, '127.0.0.1')
    return { ...run, port }
  }

  it('an open event stream: destroy() goes on after the timeout and runs the hooks', async () => {
    const { app, events, warnings, port } = await start({ shutdownTimeout: 100 })
    clients.push(await openStream(port))
    const { ms, error } = await timed(app.destroy())
    expect(error).toBeUndefined()
    expect(ms).toBeGreaterThanOrEqual(95)
    expect(ms).toBeLessThan(3000)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual(['The server did not close within 100 ms, shutting down with connections still open'])
  })

  it('no open connection: no wait and no warning under the default', async () => {
    const { app, events, warnings, port } = await start({})
    expect((await fetch(`http://127.0.0.1:${port}/missing`)).status).toBe(404)
    expect((await timed(app.destroy())).ms).toBeLessThan(1000)
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual([])
  })

  it('false: destroy() waits for the stream, and ends once the client goes', async () => {
    const { app, events, warnings, port } = await start({ shutdownTimeout: false })
    const client = await openStream(port)
    const destroying = app.destroy()
    expect(await settled(destroying, 300)).toBe(false)
    expect(events).toEqual([])
    client.abort()
    await destroying
    expect(events).toEqual(['onShutdown', 'onDestroy'])
    expect(warnings).toEqual([])
  })
})

const openStreamApp = join(import.meta.dir, 'fixtures', 'open-stream-app.ts')

// In a process of its own, like the signal tests of shutdown.test.ts
describe.skipIf(process.platform === 'win32')('a signal while an event stream is open', () => {
  it(
    'SIGTERM: the process exits once the timeout is over, the hooks run, a SIGINT meanwhile is ignored',
    async () => {
      const child = spawn(process.execPath, [openStreamApp], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      let ended = false
      child.stdout.on('data', (chunk) => (output += chunk))
      child.stderr.on('data', (chunk) => (output += chunk))
      const closed = new Promise<number | NodeJS.Signals | null>((resolve) =>
        child.on('close', (code, signal) => {
          ended = true
          resolve(code ?? signal)
        }),
      )
      const waitFor = async (text: string) => {
        while (!output.includes(text)) {
          if (ended) throw new Error(`the app ended without "${text}" in its output:\n${output}`)
          await Bun.sleep(5)
        }
      }
      // The deadline of every wait below
      const deadline = setTimeout(() => child.kill('SIGKILL'), 5000)
      let client: AbortController | undefined
      try {
        await waitFor('app ready on ')
        const port = Number(/app ready on (\d+)/.exec(output)![1])
        client = await openStream(port)
        const signalled = performance.now()
        child.kill('SIGTERM')
        await waitFor('Received SIGTERM')
        child.kill('SIGINT')
        expect(await closed).toBe(0)
        expect(performance.now() - signalled).toBeGreaterThanOrEqual(190)
        expect(output).toContain('The server did not close within 200 ms, shutting down with connections still open')
        expect(output).toContain('onShutdown ran')
        expect(output).toContain('onDestroy ran')
        expect(output).toContain('Shutdown complete')
        expect(output).not.toContain('Received SIGINT')
      } finally {
        clearTimeout(deadline)
        client?.abort()
        child.kill('SIGKILL')
      }
    },
    { timeout: 10_000 },
  )
})
