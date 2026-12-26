import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { cors, Miia } from '@miiajs/core'
import type { AddRouteOptions, ListenAdapter, Middleware } from '@miiajs/core'
import { type ServeOptions, serve } from '../dist/index.js'

// Runs on Node (`bun run test:uws`): a declared Content-Length over the cap, answered by the adapter for a standalone
// `serve()` and by core behind `app.listen(port, serve)`.

const ORIGIN = 'http://front.test'
const CEILING = 1000

const handles = new Set<{ close(): Promise<void> }>()

// Kept connections: uWS closes one whose client says `Connection: close` right after the answer, and that can reset an
// upload still under way
let agent = new http.Agent({ keepAlive: true })

afterEach(async () => {
  agent.destroy()
  agent = new http.Agent({ keepAlive: true })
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

async function start(options: Omit<ServeOptions, 'port' | 'hostname'>): Promise<number> {
  const port = await freePort()
  handles.add(await serve({ port, hostname: '127.0.0.1', logger: { error() {} }, ...options }))
  return port
}

interface AppOptions extends AddRouteOptions {
  middleware?: Middleware
  adapter?: ListenAdapter
}

/** An app that answers `POST /upload` with the length of the body, behind `middleware`. */
async function startApp({ middleware, adapter = serve, ...options }: AppOptions = {}): Promise<number> {
  const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize: CEILING })
  if (middleware) app.use(middleware)
  app.addRoute('POST', '/upload', async (ctx) => ({ len: (await ctx.text()).length }), options)
  app.addRoute('GET', '/next', () => ({ next: true }))
  const port = await freePort()
  await app.listen(port, '127.0.0.1', adapter)
  handles.add({ close: () => app.destroy() })
  return port
}

interface Answer {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

function post(port: number, path: string, size: number, chunked = false): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { Origin: ORIGIN }
    if (!chunked) headers['Content-Length'] = size
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers, agent }, (res) => {
      let body = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
      res.on('error', reject)
    })
    req.on('error', reject)
    if (chunked) req.write('x'.repeat(size))
    req.end(chunked ? undefined : 'x'.repeat(size))
  })
}

// Under and over `bufferThreshold`, 100 KB: a body of the first size is read into memory when it is within the cap
const SIZES = [5000, 500_000]

describe('a declared Content-Length over maxBodySize - serve() on its own', () => {
  it('is answered by the adapter, the handler never runs', { timeout: 5000 }, async () => {
    let calls = 0
    const fetch = () => new Response(`call ${++calls}`)
    // The limit of fetch is false, not set, or above the cap: the handler would take a body the cap refuses
    for (const fetchBodyLimit of [undefined, false, CEILING + 1] as const) {
      const port = await start({ maxBodySize: CEILING, fetchBodyLimit, fetch })
      for (const size of SIZES) {
        const res = await post(port, '/', size)
        assert.equal(res.status, 413, `fetchBodyLimit ${fetchBodyLimit}, ${size} bytes`)
        assert.equal(res.headers.connection, 'close')
        assert.deepEqual(JSON.parse(res.body), {
          statusCode: 413,
          error: 'Payload Too Large',
          message: 'Payload Too Large',
        })
      }
    }
    assert.equal(calls, 0)
  })

  for (const size of SIZES) {
    it(`goes to a handler that limits bodies itself, a read past the cap rejects (${size} bytes)`, {
      timeout: 5000,
    }, async () => {
      const port = await start({
        maxBodySize: CEILING,
        fetchBodyLimit: CEILING,
        fetch: async (req) => {
          let read = 0
          try {
            for await (const chunk of req.body!) read += chunk.byteLength
            return new Response('read whole')
          } catch (error) {
            const { name, message } = error as Error
            return Response.json({ name, message, within: read <= CEILING }, { status: 413 })
          }
        },
      })
      const res = await post(port, '/', size)
      assert.equal(res.status, 413)
      assert.deepEqual(JSON.parse(res.body), {
        name: 'PayloadTooLargeError',
        message: `Request body exceeded ${CEILING} byte limit`,
        within: true,
      })
    })
  }
})

describe('a body over the limit behind app.listen(port, serve)', () => {
  for (const size of SIZES) {
    it(`a declared length: the 413 of core, with the headers of the global middleware (${size} bytes)`, {
      timeout: 5000,
    }, async () => {
      const port = await startApp({ middleware: cors({ origin: ORIGIN }) })
      const res = await post(port, '/upload', size)
      assert.equal(res.status, 413)
      assert.equal(res.headers['access-control-allow-origin'], ORIGIN)
      assert.equal(JSON.parse(res.body).message, `Request body of ${size} bytes exceeds the ${CEILING} byte limit`)
      const missing = await post(port, '/missing', size)
      assert.equal(missing.status, 404)
      assert.equal(missing.headers['access-control-allow-origin'], ORIGIN)
    })
  }

  it('a client uploading the body gets the 413, every time', { timeout: 30000 }, async () => {
    const port = await startApp({ middleware: cors({ origin: ORIGIN }) })
    const body = new Uint8Array(64_000_000)
    for (let attempt = 1; attempt <= 10; attempt++) {
      const status = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST', body }).then(
        (res) => res.status,
        (error: Error & { cause?: { code?: string } }) => error.cause?.code ?? error.message,
      )
      assert.equal(status, 413, `attempt ${attempt}`)
    }
  })

  it('the connection carries the next request once the body is through', { timeout: 5000 }, async () => {
    const port = await startApp()
    const socket = net.connect(port, '127.0.0.1')
    await once(socket, 'connect')
    let received = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk: string) => {
      received += chunk
    })
    const until = async (pattern: RegExp) => {
      const started = Date.now()
      while (!pattern.test(received) && Date.now() - started < 2000) await sleep(5)
      assert.match(received, pattern)
    }
    try {
      socket.write('POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5000\r\n\r\n')
      await until(/^HTTP\/1\.1 413\r\n[^]*byte limit"\}/)
      socket.write(`${'a'.repeat(5000)}GET /next HTTP/1.1\r\nHost: localhost\r\n\r\n`)
      await until(/"next":true/)
    } finally {
      socket.destroy()
    }
  })

  for (const size of SIZES) {
    it(`a global middleware that reads a declared body is held to the ceiling (${size} bytes)`, {
      timeout: 5000,
    }, async () => {
      let observed: unknown
      const port = await startApp({
        middleware: async (ctx, next) => {
          try {
            await ctx.req.text()
          } catch (error) {
            observed = error
            throw error
          }
          await next()
        },
      })
      const res = await post(port, '/upload', size)
      assert.equal(res.status, 413)
      assert.equal((observed as Error).name, 'PayloadTooLargeError')
      assert.equal(JSON.parse(res.body).message, `Request body exceeded ${CEILING} byte limit`)
    })
  }

  for (const middleware of [undefined, cors({ origin: ORIGIN })]) {
    it(`a route without a limit takes it${middleware ? ', under a global middleware too' : ''}`, {
      timeout: 5000,
    }, async () => {
      const port = await startApp({ bodyLimit: false, middleware })
      for (const size of SIZES) {
        for (const chunked of [false, true]) {
          const res = await post(port, '/upload', size, chunked)
          assert.equal(res.status, 200, `${size} bytes, ${chunked ? 'chunked' : 'declared'}`)
          assert.deepEqual(JSON.parse(res.body), { len: size })
        }
      }
    })
  }

  it('a wrapper that lowers maxBodySize: the adapter answers past it, on a route without a limit too', {
    timeout: 5000,
  }, async () => {
    const port = await startApp({
      bodyLimit: false,
      middleware: cors({ origin: ORIGIN }),
      adapter: (info) => serve({ ...info, maxBodySize: 100 }),
    })
    const declared = await post(port, '/upload', 200)
    assert.equal(declared.status, 413)
    assert.equal(JSON.parse(declared.body).message, 'Payload Too Large')
    const chunked = await post(port, '/upload', 200, true)
    assert.equal(chunked.status, 413)
    assert.equal(JSON.parse(chunked.body).message, 'Request body exceeded 100 byte limit')
    assert.equal((await post(port, '/upload', 100)).status, 200)
  })
})
