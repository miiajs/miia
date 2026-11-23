import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { type ServeOptions, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): when node:http tells that a client is gone, or that a socket takes no
// more, is Node's own. A response source that is never cancelled shows as a wait that runs out.

const handles = new Set<ServerHandle>()
const sockets = new Set<net.Socket>()

afterEach(async () => {
  // A test that fails with a response still streaming would otherwise hold the server's close
  for (const socket of sockets) socket.destroy()
  sockets.clear()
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

async function start(mode: Mode, fetch: ServeOptions['fetch']): Promise<{ port: number; errors: string[] }> {
  const port = await freePort()
  const errors: string[] = []
  const logger = {
    error(message: string, trace?: string) {
      errors.push(`${message}: ${trace}`)
    },
  }
  const handle = await serve({ port, hostname: '127.0.0.1', mode, logger, fetch })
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
      return waitFor(() => closed, ms)
    },
  }
}

async function connect(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  sockets.add(socket)
  socket.on('error', () => {})
  await once(socket, 'connect')
  return socket
}

/** A GET that leaves the connection open. */
async function get(port: number, path = '/'): Promise<{ socket: net.Socket; conn: ReturnType<typeof listen> }> {
  const socket = await connect(port)
  const conn = listen(socket)
  socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`)
  return { socket, conn }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const started = Date.now()
  while (!check() && Date.now() - started < ms) await sleep(5)
  return check()
}

/** The names of the process warnings emitted while `run` runs. */
async function warningsDuring(run: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = []
  const onWarning = (warning: Error) => {
    warnings.push(warning.name)
  }
  process.on('warning', onWarning)
  try {
    await run()
    await sleep(10) // a warning is emitted on the next tick
  } finally {
    // The Deno types leave `process.off()` only 'memoryPressure'
    ;(process as NodeJS.EventEmitter).off('warning', onWarning)
  }
  return warnings
}

/** The status line and header lines of the first response, lower-cased. */
function headOf(received: string): string[] {
  const end = received.indexOf('\r\n\r\n')
  return (end === -1 ? received : received.slice(0, end)).toLowerCase().split('\r\n')
}

const encoder = new TextEncoder()

/** A response source that tells whether it was cancelled. */
function tracked(source: UnderlyingDefaultSource<Uint8Array>): {
  stream: ReadableStream<Uint8Array>
  cancelled: () => boolean
} {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    ...source,
    cancel() {
      cancelled = true
    },
  })
  return { stream, cancelled: () => cancelled }
}

/** Enqueues `first` and then nothing more, as an event stream between two events. */
function idle(first: string) {
  return tracked({
    start(controller) {
      controller.enqueue(encoder.encode(first))
    },
  })
}

for (const mode of ['optimized', 'native'] as const) {
  describe(`${mode} mode: a streamed response whose client goes away`, () => {
    it('an idle source (an event stream between events) is cancelled', { timeout: 5000 }, async () => {
      const source = idle('data: first\n\n')
      const { port } = await start(
        mode,
        () => new Response(source.stream, { headers: { 'content-type': 'text/event-stream' } }),
      )
      const { socket, conn } = await get(port)
      assert.ok(await conn.until(/data: first/, 2000), `no first event: ${conn.received().slice(0, 200)}`)
      socket.destroy()
      assert.ok(await waitFor(source.cancelled, 1000), 'the source was not cancelled')
    })

    it('a producing source is cancelled and pulled no more', { timeout: 5000 }, async () => {
      let pulls = 0
      const source = tracked({
        async pull(controller) {
          await sleep(5)
          if (source.cancelled()) return
          pulls++
          controller.enqueue(encoder.encode(`data: ${pulls}\n\n`))
        },
      })
      const { port } = await start(mode, () => new Response(source.stream))
      const { socket, conn } = await get(port)
      assert.ok(await conn.until(/data: 3\n/, 2000), `no third event: ${conn.received().slice(0, 200)}`)
      socket.destroy()
      assert.ok(await waitFor(source.cancelled, 1000), 'the source was not cancelled')
      const at = pulls
      await sleep(100)
      assert.equal(pulls, at, 'the source was still pulled')
    })

    it('a source the handler returns after the client went is cancelled, not dropped', { timeout: 5000 }, async () => {
      const entered = Promise.withResolvers<void>()
      let source: ReturnType<typeof idle> | undefined
      const { port } = await start(mode, async () => {
        entered.resolve()
        await sleep(200)
        source = idle('late')
        return new Response(source.stream)
      })
      const { socket } = await get(port)
      await entered.promise
      socket.destroy()
      assert.ok(await waitFor(() => source?.cancelled() ?? false, 2000), 'the source was not cancelled')
    })

    for (const [second, name] of [
      ['idle', 'an idle'],
      ['producing', 'a producing'],
    ] as const) {
      it(`${name} response queued behind an open one on the connection is cancelled, and so is the first`, {
        timeout: 5000,
      }, async () => {
        const first = idle('first')
        let pulls = 0
        const big = new Uint8Array(65_536).fill(98)
        const queued = tracked(
          second === 'idle'
            ? {
                start(controller) {
                  controller.enqueue(encoder.encode('second'))
                },
                pull() {
                  pulls++
                },
              }
            : {
                pull(controller) {
                  pulls++
                  controller.enqueue(big)
                },
              },
        )
        const { port } = await start(mode, (req) =>
          new URL(req.url).pathname === '/first' ? new Response(first.stream) : new Response(queued.stream),
        )
        const socket = await connect(port)
        const conn = listen(socket)
        socket.write('GET /first HTTP/1.1\r\nHost: localhost\r\n\r\nGET /second HTTP/1.1\r\nHost: localhost\r\n\r\n')
        assert.ok(await conn.until(/first/, 2000), `no first response: ${conn.received().slice(0, 200)}`)
        // The second response is under way: its first chunk was read and written into the queue
        assert.ok(await waitFor(() => pulls >= (second === 'idle' ? 1 : 2), 2000), 'the second response never started')
        await sleep(50)
        // Nothing reaches the client while the first response is open, so the queued one has to wait as well
        if (second === 'producing') assert.ok(pulls <= 3, `the queued source was pulled ${pulls} times`)
        assert.doesNotMatch(conn.received(), /second/)
        socket.destroy()
        assert.ok(await waitFor(queued.cancelled, 1000), 'the queued source was not cancelled')
        assert.ok(await waitFor(first.cancelled, 1000), 'the first source was not cancelled')
      })
    }

    it('twelve responses queued on one connection: no listener warning, and every source is cancelled', {
      timeout: 5000,
    }, async () => {
      const sources: ReturnType<typeof idle>[] = []
      const { port } = await start(mode, () => {
        const source = idle('event')
        sources.push(source)
        return new Response(source.stream)
      })
      const socket = await connect(port)
      const warnings = await warningsDuring(async () => {
        socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(12))
        assert.ok(await waitFor(() => sources.length === 12, 2000), `${sources.length} of 12 requests were handled`)
        await sleep(50)
      })
      assert.ok(!warnings.includes('MaxListenersExceededWarning'), warnings.join(' '))
      socket.destroy()
      const cancelled = () => sources.filter((source) => source.cancelled()).length
      assert.ok(await waitFor(() => cancelled() === 12, 1000), `${cancelled()} of 12 sources were cancelled`)
    })
  })

  describe(`${mode} mode: a streamed response to a client that reads slowly`, () => {
    it('is pulled no faster than the client reads, and still goes out whole', { timeout: 30000 }, async () => {
      const total = 64 * 1024 * 1024
      const chunk = new Uint8Array(65_536).fill(97)
      let pulled = 0
      const { port } = await start(
        mode,
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (pulled >= total) return controller.close()
                pulled += chunk.byteLength
                controller.enqueue(chunk)
              },
            }),
            { headers: { 'content-length': String(total) } },
          ),
      )
      const socket = await connect(port)
      try {
        socket.pause()
        socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
        await sleep(500)
        // What the socket buffers on both ends holds, and no more
        assert.ok(pulled < total / 4, `${pulled} of ${total} bytes were pulled for a client that read nothing`)

        let head = ''
        let headLength = -1
        let received = 0
        socket.on('data', (data: Buffer) => {
          received += data.length
          if (headLength === -1) {
            head += data.toString('latin1')
            const end = head.indexOf('\r\n\r\n')
            if (end !== -1) headLength = end + 4
          }
        })
        socket.resume()
        assert.ok(
          await waitFor(() => headLength !== -1 && received - headLength >= total, 20000),
          'the body fell short',
        )
        assert.equal(headOf(head)[0], 'http/1.1 200 ok')
        await sleep(20)
        assert.equal(received - headLength, total)
      } finally {
        socket.destroy()
      }
    })
  })

  describe(`${mode} mode: a streamed response that is not written`, () => {
    it('a header node:http refuses: the source is cancelled and the client gets the 500', {
      timeout: 5000,
    }, async () => {
      const source = idle('x')
      const { port, errors } = await start(
        mode,
        async () => new Response(source.stream, { headers: new Headers({ 'x-a': 'a\x01b' }) }),
      )
      const { socket, conn } = await get(port)
      try {
        assert.ok(await conn.closedWithin(1000), `the connection was held: ${conn.received().slice(0, 200)}`)
        const head = headOf(conn.received())
        assert.equal(head[0], 'http/1.1 500 internal server error')
        assert.ok(head.includes('connection: close'), head.join(' | '))
        assert.ok(await waitFor(source.cancelled, 1000), 'the source was not cancelled')
        assert.equal(errors.length, 1)
      } finally {
        socket.destroy()
      }
    })
  })

  describe(`${mode} mode: streamed responses on a kept connection`, () => {
    it('go out one after another and leave nothing listening on the connection', { timeout: 10000 }, async () => {
      const counts: number[] = []
      const part = new Uint8Array(65_536).fill(97)
      const { port } = await start(mode, (req) => {
        // Only optimized mode hands the handler something that reaches the socket
        if (mode === 'optimized') counts.push((req as any)._incoming.socket.listenerCount('close'))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(part)
              controller.enqueue(part)
              controller.close()
            },
          }),
        )
      })
      const socket = await connect(port)
      let ends = 0
      let tail = ''
      let closed = false
      socket.setEncoding('latin1')
      socket.on('data', (chunk: string) => {
        const text = tail + chunk
        ends += text.split('\r\n0\r\n\r\n').length - 1
        tail = text.slice(-6)
      })
      socket.on('close', () => {
        closed = true
      })
      const warnings = await warningsDuring(async () => {
        try {
          for (let i = 1; i <= 30; i++) {
            socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
            assert.ok((await waitFor(() => ends === i || closed, 2000)) && ends === i, `response ${i} did not end`)
          }
          assert.ok(!closed, 'the connection was closed')
        } finally {
          socket.destroy()
        }
      })
      if (mode === 'optimized') {
        // Node's own, and at most one of the adapter's from the first streamed response on, however many went through
        const after = counts.slice(1)
        assert.ok(after.every((count) => count === after[0]) && after[0] <= counts[0] + 1, counts.join(' '))
      }
      assert.ok(!warnings.includes('MaxListenersExceededWarning'), warnings.join(' '))
    })
  })

  describe(`${mode} mode: a streamed response to HEAD`, () => {
    it('goes out without a body, its source cancelled unread, and the next request on the connection is answered', {
      timeout: 5000,
    }, async () => {
      const chunk = 'abcdefgh'.repeat(128)
      const chunks = 64
      const total = chunk.length * chunks
      const sources: { method: string; pulls: () => number; cancelled: () => boolean }[] = []
      const { port, errors } = await start(mode, (req) => {
        let pulls = 0
        const source = tracked({
          pull(controller) {
            if (pulls++ === chunks) return controller.close()
            controller.enqueue(encoder.encode(chunk))
          },
        })
        sources.push({ method: req.method, pulls: () => pulls, cancelled: source.cancelled })
        return new Response(source.stream, { headers: { 'content-length': String(total) } })
      })
      const socket = await connect(port)
      const conn = listen(socket)
      socket.write('HEAD / HTTP/1.1\r\nHost: localhost\r\n\r\nGET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
      const bodyStart = () => {
        const received = conn.received()
        const first = received.indexOf('\r\n\r\n')
        const second = first === -1 ? -1 : received.indexOf('\r\n\r\n', first + 4)
        return second === -1 ? -1 : second + 4
      }
      assert.ok(
        await waitFor(() => bodyStart() !== -1 && conn.received().length - bodyStart() >= total, 2000),
        `the GET was not answered whole: ${conn.received().slice(0, 300)}`,
      )
      const received = conn.received()
      const head = headOf(received)
      assert.equal(head[0], 'http/1.1 200 ok')
      assert.ok(head.includes(`content-length: ${total}`), head.join(' | '))
      // The GET's status line right after the blank line of the HEAD answer: no body bytes in between
      const next = received.indexOf('\r\n\r\n') + 4
      assert.ok(received.startsWith('HTTP/1.1 200 OK\r\n', next), received.slice(next, next + 100))
      assert.equal(received.length - bodyStart(), total)
      assert.ok(received.endsWith(chunk), 'the GET body is not the source')

      assert.deepEqual(
        sources.map((source) => source.method),
        ['HEAD', 'GET'],
      )
      assert.ok(await waitFor(sources[0].cancelled, 1000), 'the HEAD source was not cancelled')
      // A stream pulls once on its own when it is made; a read to the end takes every chunk and the close
      assert.ok(sources[0].pulls() <= 2, `the HEAD source was pulled ${sources[0].pulls()} times`)
      assert.equal(sources[1].cancelled(), false)
      assert.deepEqual(errors, [])
    })
  })
}
