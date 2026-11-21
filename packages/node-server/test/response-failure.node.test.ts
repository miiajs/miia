import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { Miia } from '@miiajs/core'
import { type ServeOptions, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): a response node:http refuses to write, or a body whose source fails, has
// to end in a 500 or a closed connection. A throw that escapes the adapter is an uncaught exception, which fails the
// test it happens in.

const NativeResponse = globalThis.Response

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
): Promise<{ port: number; errors: string[] }> {
  const port = await freePort()
  const errors: string[] = []
  const logger = {
    error(message: string, trace?: string) {
      errors.push(`${message}: ${trace}`)
    },
  }
  const handle = await serve({ port, hostname: '127.0.0.1', mode, logger, fetch, ...options })
  handles.add(handle)
  return { port, errors }
}

/** Collects what the connection answers, and waits for it to say something or end. */
function listen(socket: net.Socket): {
  received: () => string
  until: (pattern: RegExp, ms: number) => Promise<boolean>
  closedWithin: (ms: number) => Promise<boolean>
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
    async until(pattern, ms) {
      const started = Date.now()
      while (!pattern.test(received) && !closed && Date.now() - started < ms) await sleep(5)
      return pattern.test(received)
    },
    async closedWithin(ms) {
      const started = Date.now()
      while (!closed && Date.now() - started < ms) await sleep(5)
      return closed
    },
  }
}

async function connect(port: number): Promise<{ socket: net.Socket; conn: ReturnType<typeof listen> }> {
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  return { socket, conn: listen(socket) }
}

/** A GET that leaves the connection open: a server that does not close it shows as a wait. */
async function get(port: number, path = '/'): Promise<{ socket: net.Socket; conn: ReturnType<typeof listen> }> {
  const { socket, conn } = await connect(port)
  socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`)
  return { socket, conn }
}

/** The status line and header lines of the first response, lower-cased. */
function headOf(received: string): string[] {
  const end = received.indexOf('\r\n\r\n')
  return (end === -1 ? received : received.slice(0, end)).toLowerCase().split('\r\n')
}

const BODY_500 = JSON.stringify({ statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' })

/** `Headers` takes the value, node:http refuses it (ERR_INVALID_CHAR). */
function unwritable(status?: number, body: string | null = 'x'): Response {
  return new Response(body, { status, headers: new Headers({ 'x-a': 'a\x01b', 'x-b': 'ok' }) })
}

/** Answers `/next` as usual and anything else with `respond()`. */
function serving(respond: () => Response): ServeOptions['fetch'] {
  return async (req) => (new URL(req.url).pathname === '/next' ? new Response('next') : respond())
}

async function assertNextServed(port: number): Promise<void> {
  const next = await fetch(`http://127.0.0.1:${port}/next`)
  assert.equal(await next.text(), 'next')
}

function failingAfterOneChunk(): ReadableStream<Uint8Array> {
  let pulls = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(new TextEncoder().encode('part'))
        return
      }
      // The head and the first chunk reach the client before the source fails
      await sleep(20)
      controller.error(new Error('boom'))
    },
  })
}

for (const mode of ['optimized', 'native'] as const) {
  describe(`${mode} mode: a response the adapter cannot write`, () => {
    const handlers: [string, ServeOptions['fetch']][] = [['an async handler', serving(() => unwritable())]]
    // Native mode awaits whatever the handler returns, so only optimized mode has a path of its own for a sync one
    if (mode === 'optimized') {
      handlers.push([
        'a sync handler',
        (req) => (new URL(req.url).pathname === '/next' ? new Response('next') : unwritable()),
      ])
    }

    for (const [name, handler] of handlers) {
      it(`${name}, a header value node:http refuses: a 500 with none of the headers, and the connection closed`, {
        timeout: 5000,
      }, async () => {
        const { port, errors } = await start(mode, handler)
        const { socket, conn } = await get(port)
        try {
          assert.ok(await conn.closedWithin(1000), `the connection was held: ${conn.received().slice(0, 200)}`)
          const head = headOf(conn.received())
          assert.equal(head[0], 'http/1.1 500 internal server error')
          assert.ok(head.includes('connection: close'), head.join(' | '))
          assert.ok(!head.some((line) => line.startsWith('x-a:') || line.startsWith('x-b:')), head.join(' | '))
          assert.ok(conn.received().includes(BODY_500), conn.received())
          assert.equal(errors.length, 1)
          assert.match(errors[0], /Invalid character in header content/)
        } finally {
          socket.destroy()
        }
        await assertNextServed(port)
      })
    }

    for (const status of [204, 304]) {
      // writeHead(204 | 304) marks the response bodiless before the header values fail: the 500 has no framing
      it(`the same on a ${status}: the 500 goes out and the connection is closed at once`, {
        timeout: 5000,
      }, async () => {
        const { port, errors } = await start(
          mode,
          serving(() => unwritable(status, null)),
        )
        const { socket, conn } = await get(port)
        try {
          // Well inside the keep-alive timeout (5 s): only a close by the server ends this response
          assert.ok(await conn.closedWithin(1000), `the connection was held: ${conn.received().slice(0, 200)}`)
          const head = headOf(conn.received())
          assert.equal(head[0], 'http/1.1 500 internal server error')
          assert.ok(head.includes('connection: close'), head.join(' | '))
          assert.ok(!head.some((line) => line.startsWith('x-a:')), head.join(' | '))
          assert.equal(errors.length, 1)
        } finally {
          socket.destroy()
        }
        await assertNextServed(port)
      })
    }

    it('a POST whose body the handler never read: a 500 with Connection: close', { timeout: 5000 }, async () => {
      const { port, errors } = await start(
        mode,
        serving(() => unwritable()),
      )
      const { socket, conn } = await connect(port)
      try {
        // Over the 100KB buffer threshold, so the body is a stream nobody reads; most of it is never sent
        socket.write('POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 200000\r\n\r\nabc')
        assert.ok(await conn.closedWithin(2000), `the connection was held: ${conn.received().slice(0, 200)}`)
        const head = headOf(conn.received())
        assert.equal(head[0], 'http/1.1 500 internal server error')
        assert.ok(head.includes('connection: close'), head.join(' | '))
        assert.ok(conn.received().includes(BODY_500), conn.received())
        assert.equal(errors.length, 1)
      } finally {
        socket.destroy()
      }
      await assertNextServed(port)
    })

    it('a body stream that fails after its first chunk: cut off, not ended, and the connection closed', {
      timeout: 5000,
    }, async () => {
      const { port, errors } = await start(
        mode,
        serving(() => new Response(failingAfterOneChunk())),
      )
      const { socket, conn } = await get(port)
      try {
        assert.ok(await conn.closedWithin(1000), `the connection was held: ${conn.received().slice(0, 200)}`)
        const received = conn.received()
        assert.match(received, /^HTTP\/1\.1 200 /)
        assert.ok(received.includes('part'), received)
        assert.ok(!received.endsWith('0\r\n\r\n'), 'the body went out as complete')
        assert.equal(errors.length, 1)
        assert.match(errors[0], /boom/)
      } finally {
        socket.destroy()
      }
      await assertNextServed(port)
    })

    it('a body stream that fails before its first chunk: the connection closed without a complete response', {
      timeout: 5000,
    }, async () => {
      const { port, errors } = await start(
        mode,
        serving(
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.error(new Error('boom'))
                },
              }),
            ),
        ),
      )
      const { socket, conn } = await get(port)
      try {
        assert.ok(await conn.closedWithin(1000), `the connection was held: ${conn.received().slice(0, 200)}`)
        assert.ok(!conn.received().endsWith('0\r\n\r\n'), 'the body went out as complete')
        assert.equal(errors.length, 1)
        assert.match(errors[0], /boom/)
      } finally {
        socket.destroy()
      }
      await assertNextServed(port)
    })

    it('a handler that rejects: a 500 that keeps the connection', { timeout: 5000 }, async () => {
      const { port, errors } = await start(mode, async (req) => {
        if (new URL(req.url).pathname === '/next') return new Response('next')
        throw new Error('boom')
      })
      const { socket, conn } = await get(port)
      try {
        assert.ok(await conn.until(/Internal Server Error"}/, 2000), `no 500: ${conn.received().slice(0, 200)}`)
        const head = headOf(conn.received())
        assert.equal(head[0], 'http/1.1 500 internal server error')
        assert.ok(!head.includes('connection: close'), head.join(' | '))
        assert.equal(errors.length, 1)
        socket.write('GET /next HTTP/1.1\r\nHost: localhost\r\n\r\n')
        assert.ok(await conn.until(/next/, 2000), 'no answer to the next request')
      } finally {
        socket.destroy()
      }
    })
  })
}

describe('optimized mode: headers a failed write had already set', () => {
  it('are not on the 500', { timeout: 5000 }, async () => {
    // A plain object is written key by key, so `x-b` is set before `x-a` fails
    const { port } = await start(
      'optimized',
      serving(() => new Response('x', { headers: { 'x-b': 'ok', 'x-a': 'a\x01b' } })),
    )
    const { socket, conn } = await get(port)
    try {
      assert.ok(await conn.closedWithin(1000), `the connection was held: ${conn.received().slice(0, 200)}`)
      const head = headOf(conn.received())
      assert.equal(head[0], 'http/1.1 500 internal server error')
      assert.ok(!head.some((line) => line.startsWith('x-b:')), head.join(' | '))
      assert.ok(conn.received().includes(BODY_500), conn.received())
    } finally {
      socket.destroy()
    }
  })
})

describe('optimized mode: the status of a Response', () => {
  it('is checked as a real Response checks it', async () => {
    await start('optimized', () => new Response('ok'))
    assert.notEqual(globalThis.Response, NativeResponse, 'Response was not replaced')
    for (const status of [99, 1000, 'abc', '200 OK\r\nx-injected: 1']) {
      assert.throws(() => new Response('x', { status: status as never }), RangeError, String(status))
    }
    assert.equal(new Response('x', { status: '201' as never }).status, 201)
    assert.equal(new Response('x', { status: 200.7 }).status, 200)
  })

  it('a handler that returns a status out of range is answered with a 500', { timeout: 5000 }, async () => {
    const { port, errors } = await start(
      'optimized',
      serving(() => new Response('x', { status: 99 })),
    )
    const res = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(res.status, 500)
    assert.equal(await res.text(), BODY_500)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /RangeError/)
    await assertNextServed(port)
  })
})

describe('optimized mode: a body under 204, 205 or 304', () => {
  it('is refused as a real Response refuses it', async () => {
    await start('optimized', () => new Response('ok'))
    assert.notEqual(globalThis.Response, NativeResponse, 'Response was not replaced')
    for (const status of [204, 205, 304]) {
      for (const body of ['x', '', new Uint8Array([1]), new ReadableStream()]) {
        assert.throws(() => new Response(body, { status }), TypeError, `${status}, ${body.constructor.name}`)
      }
      assert.throws(() => Response.json({ a: 1 }, { status }), TypeError, `Response.json(), ${status}`)
      assert.equal(new Response(null, { status }).status, status)
      assert.equal(new Response(undefined, { status }).status, status)
    }
  })

  it('a handler that returns one is answered with a 500', { timeout: 5000 }, async () => {
    const { port, errors } = await start(
      'optimized',
      serving(() => new Response('x', { status: 204 })),
    )
    const res = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(res.status, 500)
    assert.equal(await res.text(), BODY_500)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /TypeError/)
    await assertNextServed(port)
  })
})

for (const mode of ['optimized', 'native'] as const) {
  describe(`${mode} mode: a value returned under @Status(204)`, () => {
    it('goes out as a 204 with no body, and the next request on the connection gets its own answer', {
      timeout: 5000,
    }, async () => {
      const port = await freePort()
      const app = new Miia({ logger: false, shutdownHooks: false })
      // What @Status(204) does - Node's type stripping has no decorators
      app.addRoute('GET', '/empty', (ctx) => {
        ctx.res.status(204)
        return { a: 1 }
      })
      app.addRoute('GET', '/next', () => ({ next: true }))
      await app.listen(port, '127.0.0.1', (options) => serve({ ...options, mode }))
      const { socket, conn } = await connect(port)
      try {
        socket.write('GET /empty HTTP/1.1\r\nHost: localhost\r\n\r\nGET /next HTTP/1.1\r\nHost: localhost\r\n\r\n')
        assert.ok(await conn.until(/\{"next":true\}/, 2000), `no answer to the next request: ${conn.received()}`)
        const received = conn.received()
        const head = headOf(received)
        assert.equal(head[0], 'http/1.1 204 no content')
        assert.ok(!head.some((line) => line.startsWith('content-length:')), head.join(' | '))
        // A body byte after the head would be read as the start of the next answer
        assert.match(received.slice(received.indexOf('\r\n\r\n') + 4), /^HTTP\/1\.1 200 OK\r\n/)
      } finally {
        socket.destroy()
        await app.destroy()
      }
    })
  })
}
