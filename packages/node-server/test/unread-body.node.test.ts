import { after, afterEach, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as diagnostics from 'node:diagnostics_channel'
import { once } from 'node:events'
import type * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { Miia, UnauthorizedException } from '@miiajs/core'
import { type ServeOptions, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): what node:http does with a connection whose request body is still
// arriving after the response is Node's own.

const handles = new Set<ServerHandle>()

afterEach(async () => {
  const open = [...handles]
  handles.clear()
  await Promise.all(open.map((handle) => handle.close()))
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })
}

type Mode = 'optimized' | 'native'

async function start(
  mode: Mode,
  fetch: ServeOptions['fetch'],
  options: Partial<ServeOptions> = {},
): Promise<{ handle: ServerHandle; port: number }> {
  const port = await freePort()
  const handle = await serve({ port, hostname: '127.0.0.1', mode, logger: { error() {} }, fetch, ...options })
  handles.add(handle)
  return { handle, port }
}

/** An app on the adapter, destroyed after the test. */
async function startApp(mode: Mode, app: Miia): Promise<number> {
  const port = await freePort()
  await app.listen(port, '127.0.0.1', (options) => serve({ ...options, mode }))
  handles.add({ close: () => app.destroy() })
  return port
}

/** `promise`, or a rejection after `ms`: a connection that is never let go fails the test instead of holding it. */
async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Collects what the connection answers, and waits for it to say something or end. */
function listen(socket: net.Socket): {
  received: () => string
  closed: () => boolean
  until: (pattern: RegExp, ms: number) => Promise<boolean>
} {
  let received = ''
  let closed = false
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    received += chunk
  })
  socket.on('error', () => {})
  socket.on('close', () => {
    closed = true
  })
  return {
    received: () => received,
    closed: () => closed,
    async until(pattern, ms) {
      const started = Date.now()
      while (!pattern.test(received) && !closed && Date.now() - started < ms) await sleep(5)
      return pattern.test(received)
    },
  }
}

async function connect(port: number): Promise<{ socket: net.Socket; conn: ReturnType<typeof listen> }> {
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  return { socket, conn: listen(socket) }
}

/** The status line and header lines of the first response, lower-cased. */
function headOf(received: string): string[] {
  const end = received.indexOf('\r\n\r\n')
  return (end === -1 ? received : received.slice(0, end)).toLowerCase().split('\r\n')
}

/** The length of the chunked body of the first response. */
function chunkedLength(received: string): number {
  let at = received.indexOf('\r\n\r\n') + 4
  let total = 0
  while (true) {
    const eol = received.indexOf('\r\n', at)
    const size = Number.parseInt(received.slice(at, eol), 16)
    if (eol === -1 || Number.isNaN(size)) throw new Error(`not a chunked body: ${received.slice(at, at + 40)}`)
    if (size === 0) return total
    total += size
    at = eol + 2 + size + 2
  }
}

type Framing = 'declared length' | 'declared length, buffered' | 'chunked'

const FRAMINGS: { framing: Framing; size: number }[] = [
  { framing: 'declared length', size: 1_000_000 }, // over bufferThreshold: a stream in optimized mode
  { framing: 'declared length, buffered', size: 50_000 }, // read into memory as it comes in optimized mode
  { framing: 'chunked', size: 1_000_000 },
]

function head(framing: Framing, size: number, path = '/upload'): string {
  const length = framing === 'chunked' ? 'Transfer-Encoding: chunked' : `Content-Length: ${size}`
  return `POST ${path} HTTP/1.1\r\nHost: localhost\r\n${length}\r\n\r\n`
}

/** `size` bytes of the body, framed. */
function piece(framing: Framing, size: number): string {
  const bytes = 'a'.repeat(size)
  return framing === 'chunked' ? `${size.toString(16)}\r\n${bytes}\r\n` : bytes
}

function end(framing: Framing): string {
  return framing === 'chunked' ? '0\r\n\r\n' : ''
}

const NEXT = 'GET /next HTTP/1.1\r\nHost: localhost\r\n\r\n'

const answering: ServeOptions['fetch'] = (req) => new Response(req.method === 'GET' ? 'next' : 'early')

const HANDLERS: [string, ServeOptions['fetch'], RegExp][] = [
  ['a handler that answers at once', answering, /early/],
  [
    'a handler that rejects',
    async (req) => {
      if (req.method === 'GET') return new Response('next')
      throw new Error('boom')
    },
    /Internal Server Error"\}/,
  ],
]

for (const mode of ['optimized', 'native'] as const) {
  describe(`${mode} mode: a response written before the request body is read`, () => {
    for (const { framing, size } of FRAMINGS) {
      for (const [name, fetch, answer] of HANDLERS) {
        it(`${name}, ${framing}: keeps the connection, which carries the next request once the body is through`, {
          timeout: 5000,
        }, async () => {
          const { port } = await start(mode, fetch, { maxBodySize: 10_000_000 })
          const { socket, conn } = await connect(port)
          try {
            const half = size / 2
            socket.write(head(framing, size) + piece(framing, half))
            assert.ok(await conn.until(answer, 2000), `no answer: ${conn.received().slice(0, 200)}`)
            const first = headOf(conn.received())
            assert.ok(first.includes('connection: keep-alive'), first.join(' | '))
            socket.write(piece(framing, size - half) + end(framing) + NEXT)
            assert.ok(await conn.until(/next/, 2000), `no answer to the next request: ${conn.received().slice(-200)}`)
          } finally {
            socket.destroy()
          }
        })
      }
    }

    for (const framing of ['declared length', 'chunked'] as const) {
      it(`${framing}: a client that stops sending is let go at the drain timeout`, { timeout: 5000 }, async () => {
        const { port } = await start(mode, answering, { maxBodySize: 10_000_000 })
        const { socket, conn } = await connect(port)
        try {
          socket.write(head(framing, 1_000_000) + piece(framing, 500_000))
          assert.ok(await conn.until(/early/, 2000), `no answer: ${conn.received().slice(0, 200)}`)
          const answered = Date.now()
          const first = headOf(conn.received())
          assert.ok(first.includes('connection: keep-alive'), first.join(' | '))
          // The server waits for the rest of the body for 500 ms, then gives up on it
          await sleep(150)
          assert.ok(!conn.closed(), 'the connection was closed right after the response')
          while (!conn.closed() && Date.now() - answered < 2000) await sleep(10)
          assert.ok(conn.closed(), 'the server still held the connection 2 s after the response')
        } finally {
          socket.destroy()
        }
      })
    }

    it('close() waits for a connection whose body never comes no longer than the drain', {
      timeout: 5000,
    }, async () => {
      const { handle, port } = await start(mode, answering, { maxBodySize: 10_000_000 })
      handles.delete(handle)
      const { socket, conn } = await connect(port)
      try {
        socket.write(head('declared length', 1_000_000) + piece('declared length', 500_000))
        assert.ok(await conn.until(/early/, 2000), `no answer: ${conn.received().slice(0, 200)}`)
        await within(handle.close(), 1500, 'close() waited past the drain')
      } finally {
        socket.destroy()
      }
    })

    for (const framing of ['declared length', 'chunked'] as const) {
      it(`${framing}: a response that streams the request body back gets all of it, and the connection is reused`, {
        timeout: 5000,
      }, async () => {
        const { port } = await start(
          mode,
          (req) => (req.method === 'GET' ? new Response('next') : new Response(req.body)),
          { maxBodySize: 10_000_000 },
        )
        const parts = 4
        const size = 200_000
        const { socket, conn } = await connect(port)
        try {
          socket.write(head(framing, parts * size) + piece(framing, size))
          // The handler has returned and the echo begun, with most of the body still to come
          assert.ok(await conn.until(/^HTTP\/1\.1 200 /, 2000), `no answer: ${conn.received().slice(0, 200)}`)
          for (let i = 1; i < parts; i++) {
            await sleep(30)
            socket.write(piece(framing, size))
          }
          socket.write(end(framing))
          assert.ok(await conn.until(/\r\n0\r\n\r\n$/, 2000), `the echo did not end: ${conn.received().slice(-200)}`)
          assert.equal(chunkedLength(conn.received()), parts * size)
          const first = headOf(conn.received())
          assert.ok(first.includes('connection: keep-alive'), first.join(' | '))
          socket.write(NEXT)
          assert.ok(await conn.until(/next/, 2000), `no answer to the next request: ${conn.received().slice(-200)}`)
        } finally {
          socket.destroy()
        }
      })
    }
  })

  describe(`${mode} mode: an app that answers before the request body is read`, () => {
    function app(): Miia {
      const app = new Miia({ logger: false, shutdownHooks: false })
      // What a guard that rejects does
      app.addRoute('POST', '/deny', () => {
        throw new UnauthorizedException()
      })
      app.addRoute('POST', '/small', async (ctx) => ({ len: (await ctx.text()).length }), { bodyLimit: 1000 })
      app.addRoute('GET', '/next', () => ({ next: true }))
      return app
    }

    const cases: [string, Framing, string, number, RegExp][] = [
      ['a 401 from the route', 'declared length', '/deny', 1_000_000, /"Unauthorized"\}/],
      ['a 401 from the route', 'chunked', '/deny', 1_000_000, /"Unauthorized"\}/],
      ['the 413 for a declared length over the route limit', 'declared length', '/small', 5000, /byte limit"\}/],
      ['the 413 of the in-stream cap', 'chunked', '/small', 5000, /byte limit"\}/],
    ]

    for (const [name, framing, path, size, answer] of cases) {
      it(`${name}, ${framing}: the next request on the connection is answered once the body is through`, {
        timeout: 5000,
      }, async () => {
        const port = await startApp(mode, app())
        const { socket, conn } = await connect(port)
        try {
          const half = size / 2
          socket.write(head(framing, size, path) + piece(framing, half))
          assert.ok(await conn.until(answer, 2000), `no answer: ${conn.received().slice(0, 200)}`)
          const first = headOf(conn.received())
          assert.ok(first.includes('connection: keep-alive'), first.join(' | '))
          socket.write(piece(framing, size - half) + end(framing) + NEXT)
          assert.ok(
            await conn.until(/"next":true/, 2000),
            `no answer to the next request: ${conn.received().slice(-200)}`,
          )
        } finally {
          socket.destroy()
        }
      })
    }
  })

  describe(`${mode} mode: the keep-alive timeout of a connection whose body got through after the response`, () => {
    // keepAliveTimeout of the server, shortened through Node's own channel; Node waits a second longer than it says
    const KEEP_ALIVE = 500
    const WINDOW = KEEP_ALIVE + 1000
    const shorten = (message: unknown) => {
      ;(message as { server: http.Server }).server.keepAliveTimeout = KEEP_ALIVE
    }
    before(() => diagnostics.subscribe('http.server.request.start', shorten))
    after(() => diagnostics.unsubscribe('http.server.request.start', shorten))

    const slow: ServeOptions['fetch'] = async (req) => {
      if (req.method !== 'GET') return new Response('early')
      await sleep(WINDOW + 500)
      return new Response('slow done')
    }

    /** Half the body, the response, then the rest of the body - after it, nothing more. */
    async function lateBody(port: number): Promise<{ socket: net.Socket; conn: ReturnType<typeof listen> }> {
      const { socket, conn } = await connect(port)
      socket.write(head('declared length', 1_000_000) + piece('declared length', 500_000))
      assert.ok(await conn.until(/early/, 2000), `no answer: ${conn.received().slice(0, 200)}`)
      return { socket, conn }
    }

    it('the idle connection is closed once the keep-alive timeout runs out', { timeout: 5000 }, async () => {
      const { port } = await start(mode, slow, { maxBodySize: 10_000_000 })
      const { socket, conn } = await lateBody(port)
      try {
        socket.write(piece('declared length', 500_000))
        const through = Date.now()
        await sleep(300)
        assert.ok(!conn.closed(), 'the connection was closed right after the body')
        while (!conn.closed() && Date.now() - through < WINDOW + 1500) await sleep(10)
        assert.ok(conn.closed(), `the server still held the idle connection ${WINDOW + 1500} ms after the body`)
      } finally {
        socket.destroy()
      }
    })

    for (const together of [false, true]) {
      it(`a next request slower than the timeout is answered, sent ${together ? 'right behind' : 'after'} the body`, {
        timeout: 8000,
      }, async () => {
        const { port } = await start(mode, slow, { maxBodySize: 10_000_000 })
        const { socket, conn } = await lateBody(port)
        try {
          const next = 'GET /slow HTTP/1.1\r\nHost: localhost\r\n\r\n'
          if (together) {
            socket.write(piece('declared length', 500_000) + next)
          } else {
            socket.write(piece('declared length', 500_000))
            await sleep(100)
            socket.write(next)
          }
          assert.ok(
            await conn.until(/slow done/, WINDOW + 2500),
            `the slow request was cut off: ${conn.received().slice(-200)}`,
          )
        } finally {
          socket.destroy()
        }
      })
    }

    it('close() resolves once the keep-alive timeout runs out, not when the client goes', {
      timeout: 5000,
    }, async () => {
      const { handle, port } = await start(mode, slow, { maxBodySize: 10_000_000 })
      handles.delete(handle)
      const { socket } = await lateBody(port)
      try {
        const closing = handle.close()
        await sleep(100)
        socket.write(piece('declared length', 500_000))
        await within(closing, WINDOW + 1500, 'close() waited for the client')
      } finally {
        socket.destroy()
      }
    })
  })
}
