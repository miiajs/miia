import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { serve } from '../dist/index.js'

// What still arrives of a request body the app cancelled must not reach the stream: an enqueue on a cancelled stream
// throws inside uWS's onData, an uncaught exception that would end the process.

type Handle = Awaited<ReturnType<typeof serve>>

const handles = new Set<Handle>()
const uncaught: unknown[] = []
const record = (error: unknown) => {
  uncaught.push(error)
}

beforeEach(() => {
  uncaught.length = 0
  process.on('uncaughtException', record)
})

afterEach(async () => {
  // The Deno types leave `process.off()` only 'memoryPressure'
  ;(process as NodeJS.EventEmitter).off('uncaughtException', record)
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

async function start(options: Omit<Parameters<typeof serve>[0], 'port'>): Promise<number> {
  const port = await freePort()
  handles.add(await serve({ hostname: '127.0.0.1', logger: { error() {} }, ...options, port }))
  return port
}

/** A raw connection: what it answers, and a wait for a pattern in it. */
async function connect(port: number) {
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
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
    socket,
    received: () => received,
    async until(pattern: RegExp, ms = 2000): Promise<boolean> {
      const started = Date.now()
      while (!pattern.test(received) && !closed && Date.now() - started < ms) await sleep(5)
      return pattern.test(received)
    },
  }
}

type Cancel = (body: ReadableStream<Uint8Array>) => Promise<unknown>

const CANCELS: Record<string, Cancel> = {
  'body.cancel()': (body) => body.cancel(),
  "a reader's cancel()": (body) => body.getReader().cancel(),
  'a reader that gives up after its first chunk': async (body) => {
    const reader = body.getReader()
    await reader.read()
    await reader.cancel()
  },
}

/** Cancels the body, says so, and answers a while later; a GET is the next request on the connection. */
function cancelling(cancel: Cancel, before: () => Promise<unknown> = async () => {}) {
  const cancelled = Promise.withResolvers<void>()
  const fetch = async (req: Request) => {
    if (req.method === 'GET') return new Response('next')
    await before()
    await cancel(req.body!)
    cancelled.resolve()
    await sleep(100)
    return new Response('cancelled')
  }
  return { fetch, cancelled: cancelled.promise }
}

describe('a request body the app cancels', () => {
  for (const [name, cancel] of Object.entries(CANCELS)) {
    it(`${name}, chunked: what still arrives is dropped, and the connection is reused`, { timeout: 5000 }, async () => {
      const { fetch, cancelled } = cancelling(cancel)
      const port = await start({ fetch })
      const conn = await connect(port)
      try {
        conn.socket.write(
          'POST /upload HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
        )
        await cancelled
        for (let i = 0; i < 3; i++) {
          conn.socket.write('5\r\nworld\r\n')
          await sleep(10)
        }
        conn.socket.write('0\r\n\r\n')
        assert.ok(await conn.until(/cancelled/), `no answer: ${conn.received().slice(0, 200)}`)
        assert.match(conn.received(), /^HTTP\/1\.1 200\b/)
        assert.deepEqual(uncaught, [])
        conn.socket.write('GET /next HTTP/1.1\r\nHost: localhost\r\n\r\n')
        assert.ok(await conn.until(/next/), 'no answer to the next request')
        assert.deepEqual(uncaught, [])
      } finally {
        conn.socket.destroy()
      }
    })
  }

  it('a declared length past the buffer, paused when cancelled: the rest is dropped, and the connection is reused', {
    timeout: 5000,
  }, async () => {
    const size = 400_000
    const { fetch, cancelled } = cancelling(CANCELS['body.cancel()']!, () => sleep(50))
    const port = await start({ fetch, bodyHighWaterMark: 4096 })
    const conn = await connect(port)
    try {
      conn.socket.write(`POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${size}\r\n\r\n`)
      conn.socket.write('a'.repeat(size / 2))
      await cancelled
      conn.socket.write('a'.repeat(size / 2))
      assert.ok(await conn.until(/cancelled/), `no answer: ${conn.received().slice(0, 200)}`)
      assert.match(conn.received(), /^HTTP\/1\.1 200\b/)
      assert.deepEqual(uncaught, [])
      conn.socket.write('GET /next HTTP/1.1\r\nHost: localhost\r\n\r\n')
      assert.ok(await conn.until(/next/), 'no answer to the next request')
      assert.deepEqual(uncaught, [])
    } finally {
      conn.socket.destroy()
    }
  })
})
