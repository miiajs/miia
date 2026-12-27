import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { ListenInfo, LoggerService, ServerOptions } from '../src/index.js'
import { Logger, Miia } from '../src/index.js'

type IdleTimeout = ServerOptions['idleTimeout']

function appWith(idleTimeout: IdleTimeout, logger: LoggerService | false = false): Miia {
  return new Miia({ logger, shutdownHooks: false, server: { idleTimeout } })
}

describe('server.idleTimeout', () => {
  it.each([0, -1, Number.NaN, '100', true, null])('rejects %p in the constructor', (value) => {
    const before = Logger.getLogger()
    expect(() => appWith(value as number)).toThrow(
      new TypeError(`[Miia] server.idleTimeout must be a number above 0, Infinity or false, got ${String(value)}`),
    )
    expect(Logger.getLogger()).toBe(before)
  })

  it('reaches an adapter in milliseconds: false for no limit, undefined when it is not set', async () => {
    const cases: [IdleTimeout, IdleTimeout][] = [
      [undefined, undefined],
      [false, false],
      [1500, 1500],
      [0.5, 0.5],
      [3_600_000, 3_600_000],
      // Longer than a timer holds
      [3_000_000_000, false],
      [Number.POSITIVE_INFINITY, false],
    ]
    for (const [option, expected] of cases) {
      let info: ListenInfo | undefined
      await appWith(option).listen(4040, (received) => {
        info = received
      })
      expect(info).toHaveProperty('idleTimeout', expected)
    }
    let info: ListenInfo | undefined
    await new Miia({ logger: false, shutdownHooks: false }).listen(4040, (received) => {
      info = received
    })
    expect(info!.idleTimeout).toBeUndefined()
  })
})

describe.skipIf(!('Bun' in globalThis))("server.idleTimeout under core's own listen() on Bun", () => {
  /** What Bun.serve is given as its `idleTimeout`, in seconds; null when listen() rejects before it. */
  async function given(app: Miia): Promise<{ seconds: unknown; error?: unknown }> {
    const server = { pendingRequests: 0, async stop() {} }
    const serve = spyOn(Bun, 'serve').mockImplementation((() => server) as unknown as typeof Bun.serve)
    try {
      const error = await app.listen(4040).then(
        () => undefined,
        (e: unknown) => e,
      )
      const options = serve.mock.calls[0]?.[0] as { idleTimeout?: number } | undefined
      return { seconds: options === undefined ? null : options.idleTimeout, error }
    } finally {
      serve.mockRestore()
      await app.destroy()
    }
  }

  it("is Bun's longest, 255 seconds, when it is not set", async () => {
    expect(await given(appWith(undefined))).toEqual({ seconds: 255, error: undefined })
    expect(await given(new Miia({ logger: false, shutdownHooks: false }))).toEqual({ seconds: 255, error: undefined })
  })

  it('goes to Bun in whole seconds, rounded up, and as 0 for no limit', async () => {
    for (const [option, seconds] of [
      [1, 1],
      [1000, 1],
      [1500, 2],
      [255_000, 255],
      [false, 0],
      [Number.POSITIVE_INFINITY, 0],
    ] as const) {
      expect({ option, ...(await given(appWith(option))) }).toEqual({ option, seconds, error: undefined })
    }
  })

  it('over 255 000 ms makes listen() reject, logged as a failed start', async () => {
    const errors: string[] = []
    const logger: LoggerService = {
      log() {},
      warn() {},
      error(message) {
        errors.push(message)
      },
    }
    const message = '[Miia] server.idleTimeout is at most 255000 ms on Bun, got 255001 - use false for no limit'
    const { seconds, error } = await given(appWith(255_001, logger))
    expect(seconds).toBeNull()
    expect(error).toEqual(new Error(message))
    expect(errors).toEqual([`Failed to start server on port 4040: ${message}`])
  })

  describe('a connection on which nothing is sent', () => {
    let app: Miia | undefined

    afterEach(async () => {
      await app?.destroy()
      app = undefined
    })

    // Bun's timer moves in steps of 4 s
    it('is closed while the handler works', async () => {
      app = new Miia({ logger: false, shutdownHooks: false, shutdownTimeout: 100, server: { idleTimeout: 1000 } })
      let aborted = false
      app.addRoute('GET', '/silent', (ctx) => {
        ctx.req.signal.addEventListener('abort', () => (aborted = true))
        return new Promise(() => {})
      })
      const port = await freePort()
      await app.listen(port, '127.0.0.1')
      const socket = connect(port, '127.0.0.1')
      await once(socket, 'connect')
      let received = ''
      socket.on('data', (data) => (received += data))
      const closed = once(socket, 'close')
      socket.write('GET /silent HTTP/1.1\r\nHost: localhost\r\n\r\n')
      await closed
      expect(received).toBe('')
      expect(aborted).toBe(true)
    }, 15_000)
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
