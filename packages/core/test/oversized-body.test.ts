import { afterEach, describe, expect, it } from 'bun:test'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { AddRouteOptions } from '../src/index.js'
import { cors, Miia } from '../src/index.js'

// Bodies over the limit under core's own listen() on Bun: core answers them, not Bun.serve

const CEILING = 1000
const ORIGIN = 'http://front.test'

const apps = new Set<Miia>()

afterEach(async () => {
  const open = [...apps]
  apps.clear()
  await Promise.all(open.map((app) => app.destroy()))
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

/** An app that answers `POST /upload` with the length of the body, with `cors()` in front unless `global` is false. */
async function start({ global = true, ...options }: AddRouteOptions & { global?: boolean } = {}): Promise<number> {
  const app = new Miia({ logger: false, shutdownHooks: false, shutdownTimeout: 1000, maxBodySize: CEILING })
  if (global) app.use(cors({ origin: ORIGIN }))
  app.addRoute('POST', '/upload', async (ctx) => ({ len: (await ctx.text()).length }), options)
  const port = await freePort()
  await app.listen(port, '127.0.0.1')
  apps.add(app)
  return port
}

type Framing = 'declared length' | 'chunked'

const FRAMINGS: Framing[] = ['declared length', 'chunked']

/** `Connection: close`: after a body left half read Bun now and then holds a kept connection, and stop() with it. */
function post(port: number, path: string, framing: Framing, size: number): Promise<Response> {
  const bytes = new Uint8Array(size).fill(120)
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { origin: ORIGIN, connection: 'close' },
    body: framing === 'chunked' ? new Blob([bytes]).stream() : bytes,
    duplex: 'half',
  } as RequestInit)
}

describe.skipIf(!('Bun' in globalThis))("a body over the limit under core's own listen() on Bun", () => {
  for (const framing of FRAMINGS) {
    it(`${framing}: a JSON 413 with the headers of the global middleware`, async () => {
      const port = await start()
      const res = await post(port, '/upload', framing, 5000)
      expect(res.status).toBe(413)
      expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
      expect(await res.json()).toMatchObject({ statusCode: 413, error: 'Payload Too Large' })
    })

    it(`${framing}: a 404 on a path no route has`, async () => {
      const port = await start()
      const res = await post(port, '/missing', framing, 5000)
      expect(res.status).toBe(404)
      expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
      expect(await res.json()).toMatchObject({ statusCode: 404 })
    })

    it(`${framing}: a client that sends all of it before it reads gets the answer`, async () => {
      const port = await start()
      const SIZE = 16_000_000 // More than the socket buffers of both sides hold: the server has to take the rest
      const socket = connect(port, '127.0.0.1')
      await once(socket, 'connect')
      socket.pause()
      let received = ''
      socket.setEncoding('latin1')
      const failed = once(socket, 'error').then(([error]) => Promise.reject(error))
      failed.catch(() => {})
      try {
        const chunk = Buffer.alloc(64_000, 120)
        const length = framing === 'chunked' ? 'Transfer-Encoding: chunked' : `Content-Length: ${SIZE}`
        socket.write(`POST /upload HTTP/1.1\r\nHost: localhost\r\nOrigin: ${ORIGIN}\r\n${length}\r\n\r\n`)
        for (let sent = 0; sent < SIZE; sent += chunk.length) {
          if (framing === 'chunked') socket.write(`${chunk.length.toString(16)}\r\n`)
          socket.write(chunk)
          if (framing === 'chunked') socket.write('\r\n')
        }
        const written = new Promise<void>((resolve) =>
          socket.write(framing === 'chunked' ? '0\r\n\r\n' : '', () => resolve()),
        )
        await Promise.race([written, failed])
        const answered = new Promise<void>((resolve) =>
          socket.on('data', (data: string) => {
            received += data
            if (received.includes('"statusCode"')) resolve()
          }),
        )
        socket.resume()
        await Promise.race([answered, failed])
      } finally {
        socket.destroy()
      }
      expect(received).toStartWith('HTTP/1.1 413 ')
    })

    for (const global of [false, true]) {
      it(`${framing}: a route without a limit takes it${global ? ', under a global middleware too' : ''}`, async () => {
        const port = await start({ bodyLimit: false, global })
        const res = await post(port, '/upload', framing, 3_000_000)
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ len: 3_000_000 })
      })
    }
  }

  for (const global of [false, true]) {
    it(`a chunked body under an invalid Host: a 400 of the app${global ? ', under a global middleware too' : ''}`, async () => {
      const port = await start({ global })
      const socket = connect(port, '127.0.0.1')
      await once(socket, 'connect')
      let received = ''
      socket.setEncoding('latin1')
      socket.on('data', (data: string) => {
        received += data
      })
      const closed = once(socket, 'close')
      socket.write(
        'POST /upload HTTP/1.1\r\nHost: x/y\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhi\r\n0\r\n\r\n',
      )
      await closed
      expect(received).toStartWith('HTTP/1.1 400 ')
      expect(received).toContain('"message":"Invalid Host header"')
    })
  }
})
