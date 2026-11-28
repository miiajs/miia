import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { Miia } from '@miiajs/core'
import { serve } from '../dist/index.js'

// In optimized mode `Response` is the adapter's LightResponse while a server is up, so what `fetch()` and `clone()`
// return is a response of the platform's class. The upstream is a node:http server; one it never stops writing to
// shows whether the body of a passed-on `fetch()` is cancelled.

// The platform's class, before any serve() replaces the global
const Real = globalThis.Response

type Handle = Awaited<ReturnType<typeof serve>>
type Mode = 'optimized' | 'native'

const handles = new Set<Handle>()
const apps = new Set<Miia>()
const upstreams = new Set<http.Server>()
const sockets = new Set<net.Socket>()

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  const running = [...apps]
  apps.clear()
  const open = [...handles]
  handles.clear()
  await Promise.all([...running.map((app) => app.destroy()), ...open.map((handle) => handle.close())])
  for (const upstream of upstreams) {
    upstream.closeAllConnections()
    upstream.close()
  }
  upstreams.clear()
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

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const started = Date.now()
  while (!check() && Date.now() - started < ms) await sleep(5)
  return check()
}

const DECODED = 'HELLO-'.repeat(20)
const GZIPPED = gzipSync(DECODED)

interface Upstream {
  url: string
  /** Requests to `/endless` so far, and how many of their connections have closed. */
  endless: { started: number; closed: number }
}

async function startUpstream(): Promise<Upstream> {
  const endless = { started: 0, closed: 0 }
  const server = http.createServer((req, res) => {
    if (req.url === '/plain') {
      res.writeHead(201, { 'content-type': 'text/plain', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'] })
      res.end('from upstream')
    } else if (req.url === '/endless') {
      endless.started++
      res.writeHead(203, { 'content-type': 'text/event-stream' })
      const timer = setInterval(() => res.write('tick\n'), 20)
      res.on('close', () => {
        clearInterval(timer)
        endless.closed++
      })
    } else if (req.url === '/gzip') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': GZIPPED.length })
      res.end(GZIPPED)
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  upstreams.add(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, endless }
}

async function startApp(
  setup: (app: Miia) => void,
  mode: Mode = 'optimized',
): Promise<{ port: number; errors: string[] }> {
  const app = new Miia({ logger: false, shutdownHooks: false })
  setup(app)
  const port = await freePort()
  const errors: string[] = []
  const logger = {
    error(message: string, trace?: string) {
      errors.push(`${message}: ${trace}`)
    },
  }
  await app.listen(port, '127.0.0.1', (options) => serve({ ...options, mode, logger }))
  apps.add(app)
  return { port, errors }
}

function request(
  port: number,
  method: string,
  path: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false }, (res) => {
      let body = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

/** GET requests for `paths`, pipelined on one connection; what came back once `until` matched or the connection closed. */
async function exchange(
  port: number,
  paths: string[],
  until: RegExp,
  ms = 2000,
): Promise<{ received: string; closed: boolean }> {
  const socket = net.connect(port, '127.0.0.1')
  sockets.add(socket)
  socket.on('error', () => {})
  await once(socket, 'connect')
  let received = ''
  let closed = false
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    received += chunk
  })
  socket.on('close', () => {
    closed = true
  })
  socket.write(paths.map((path) => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`).join(''))
  await waitFor(() => closed || until.test(received), ms)
  // Anything sent after it
  await sleep(20)
  return { received, closed }
}

/** Whether `received` holds a whole response: a head and the body its framing declares. */
function isComplete(received: string): boolean {
  const end = received.indexOf('\r\n\r\n')
  if (end === -1) return false
  const head = received.slice(0, end).toLowerCase()
  const body = received.slice(end + 4)
  const length = /\r\ncontent-length: *(\d+)/.exec(head)
  if (length) return body.length >= Number(length[1])
  if (/\r\ntransfer-encoding: *chunked/.test(head)) return /(^|\r\n)0\r\n\r\n$/.test(body)
  return false
}

describe('optimized mode: a response of the platform class returned through core', () => {
  it('fetch(): the upstream status, headers, both Set-Cookie lines and body', async () => {
    const upstream = await startUpstream()
    const { port } = await startApp((app) => app.addRoute('GET', '/proxy', () => fetch(`${upstream.url}/plain`)))
    const res = await request(port, 'GET', '/proxy')
    assert.deepEqual(
      { status: res.status, type: res.headers['content-type'], cookies: res.headers['set-cookie'], body: res.body },
      { status: 201, type: 'text/plain', cookies: ['a=1; Path=/', 'b=2; Path=/'], body: 'from upstream' },
    )
  })

  it('clone(): its status and body', async () => {
    const { port } = await startApp((app) =>
      app.addRoute('GET', '/clone', () => new Response('cloned body', { status: 202 }).clone()),
    )
    const res = await request(port, 'GET', '/clone')
    assert.deepEqual({ status: res.status, body: res.body }, { status: 202, body: 'cloned body' })
  })

  it('HEAD of fetch() from an upstream that never ends: its status and type, no body, the upstream closed', async () => {
    const upstream = await startUpstream()
    const { port } = await startApp((app) => app.addRoute('GET', '/endless', () => fetch(`${upstream.url}/endless`)))
    const res = await request(port, 'HEAD', '/endless')
    await waitFor(() => upstream.endless.closed === 1, 2000)
    assert.deepEqual(
      { status: res.status, type: res.headers['content-type'], body: res.body, upstream: upstream.endless },
      { status: 203, type: 'text/event-stream', body: '', upstream: { started: 1, closed: 1 } },
    )
  })

  it('a client gone mid-stream from an upstream that never ends: the upstream closed', async () => {
    const upstream = await startUpstream()
    const { port } = await startApp((app) => app.addRoute('GET', '/endless', () => fetch(`${upstream.url}/endless`)))
    const socket = net.connect(port, '127.0.0.1')
    sockets.add(socket)
    socket.on('error', () => {})
    await once(socket, 'connect')
    let received = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk: string) => {
      received += chunk
    })
    socket.write('GET /endless HTTP/1.1\r\nHost: localhost\r\n\r\n')
    await waitFor(() => received.includes('tick'), 2000)
    socket.destroy()
    await waitFor(() => upstream.endless.closed === 1, 2000)
    assert.deepEqual(
      { streamed: received.includes('tick'), upstream: upstream.endless },
      { streamed: true, upstream: { started: 1, closed: 1 } },
    )
  })

  it('a gzip upstream passed on as it is: cut off and the connection closed', async () => {
    const upstream = await startUpstream()
    const { port } = await startApp((app) => app.addRoute('GET', '/gzip', () => fetch(`${upstream.url}/gzip`)))
    const { received, closed } = await exchange(port, ['/gzip'], /$^/)
    assert.deepEqual({ complete: isComplete(received), closed }, { complete: false, closed: true }, received)
  })

  it('a gzip upstream passed on without its encoding and length: the decoded body', async () => {
    const upstream = await startUpstream()
    const { port, errors } = await startApp((app) =>
      app.addRoute('GET', '/gzip', async () => {
        const up = await fetch(`${upstream.url}/gzip`)
        const headers = new Headers(up.headers)
        headers.delete('content-encoding')
        headers.delete('content-length')
        return new Response(up.body, { status: up.status, headers })
      }),
    )
    const res = await request(port, 'GET', '/gzip')
    assert.deepEqual(
      { status: res.status, encoding: res.headers['content-encoding'], body: res.body },
      { status: 200, encoding: undefined, body: DECODED },
    )
    assert.deepEqual(errors, [])
  })
})

describe('optimized mode: instanceof Response', () => {
  it('holds for the platform responses and the adapter ones, not for anything else, until close()', async () => {
    const port = await freePort()
    const handle = await serve({ port, hostname: '127.0.0.1', fetch: () => new Response('served') })
    handles.add(handle)
    assert.notEqual(globalThis.Response, Real)

    const real = new Real('real')
    const light = new Response('light')
    const cloned = light.clone()
    const fetched = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(await fetched.text(), 'served')
    const instances: [string, unknown][] = [
      ['a real response', real],
      ['a cloned response', cloned],
      ['a fetched response', fetched],
      ['a light response', light],
    ]
    for (const [name, value] of instances) assert.ok(value instanceof Response, name)

    const others: [string, unknown][] = [
      ['{}', {}],
      ['null', null],
      ['undefined', undefined],
      ['a number', 0],
      ['a string', 'response'],
      ['a symbol', Symbol('response')],
      ['a function', () => {}],
      ['a null-prototype object', Object.create(null)],
    ]
    for (const [name, value] of others) assert.ok(!(value instanceof Response), name)

    class Sub extends Response {}
    const sub = new Sub('sub')
    assert.ok(!(real instanceof Sub), 'a subclass claims a real response')
    assert.ok(!(fetched instanceof Sub), 'a subclass claims a fetched response')
    assert.ok(sub instanceof Sub)
    assert.ok(sub instanceof Response)

    handles.delete(handle)
    await handle.close()
    assert.equal(globalThis.Response, Real)
  })
})

describe('optimized mode: Response.json() and a null body as the platform has them', () => {
  it('Response.json() keeps a Content-Type the caller set, and it goes out with it', async () => {
    const port = await freePort()
    const handle = await serve({
      port,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ a: 1 }, { headers: { 'content-type': 'application/vnd.api+json' } }),
    })
    handles.add(handle)
    assert.notEqual(globalThis.Response, Real)

    assert.equal(Response.json({ a: 1 }).headers.get('content-type'), 'application/json')
    const inits: [string, ResponseInit | undefined][] = [
      ['no init', undefined],
      ['no headers', { status: 201 }],
      ['other headers only', { headers: [['x-a', '1']] }],
      ['a vendor type', { headers: { 'content-type': 'application/vnd.api+json' } }],
      ['another case', { headers: { 'Content-Type': 'text/plain' } }],
      ['a Headers object', { headers: new Headers({ 'content-type': 'application/problem+json' }) }],
      ['an empty type', { headers: { 'content-type': '' } }],
    ]
    for (const [name, init] of inits) {
      const expected = Real.json({ a: 1 }, init).headers.get('content-type')
      assert.equal(Response.json({ a: 1 }, init).headers.get('content-type'), expected, name)
    }

    const res = await request(port, 'GET', '/')
    assert.deepEqual(
      { status: res.status, type: res.headers['content-type'], body: res.body },
      { status: 200, type: 'application/vnd.api+json', body: '{"a":1}' },
    )
  })

  it('Response.json() of a value JSON cannot hold throws a TypeError', async () => {
    const port = await freePort()
    handles.add(await serve({ port, hostname: '127.0.0.1', fetch: () => new Response('ok') }))
    assert.notEqual(globalThis.Response, Real)
    const values: [string, unknown][] = [
      ['undefined', undefined],
      ['a function', () => {}],
      ['a symbol', Symbol('x')],
    ]
    for (const [name, value] of values) {
      assert.throws(() => Real.json(value), TypeError, `the platform, ${name}`)
      assert.throws(() => Response.json(value), TypeError, name)
    }
  })

  it('a null body is null, and GET and HEAD of a response with one are answered', async () => {
    const { port } = await startApp((app) =>
      app.addRoute('GET', '/empty', () => new Response(null, { headers: { 'x-empty': '1' } })),
    )
    assert.equal(new Response(null).body, null)
    assert.equal(new Response().body, null)
    assert.equal(new Response(undefined, { status: 204 }).body, null)
    assert.equal(Response.redirect('/elsewhere').body, null)
    assert.ok(new Response('x').body instanceof ReadableStream)
    for (const method of ['GET', 'HEAD']) {
      const res = await request(port, method, '/empty')
      assert.deepEqual(
        { status: res.status, header: res.headers['x-empty'], body: res.body },
        { status: 200, header: '1', body: '' },
        method,
      )
    }
  })
})

describe('a status uws-server cannot write', () => {
  const cases: [Mode, string, () => Response][] = [
    ['native', 'Response.error()', () => Response.error()],
    ['optimized', 'Response.error() of the platform class', () => Real.error()],
  ]
  for (const [mode, name, respond] of cases) {
    it(`${mode} mode, ${name}: the adapter's 500, logged, and the connection carries on`, async () => {
      const { port, errors } = await startApp((app) => {
        app.addRoute('GET', '/error', respond)
        app.addRoute('GET', '/next', () => ({ next: true }))
      }, mode)
      const { received } = await exchange(port, ['/error', '/next'], /\{"next":true\}/)
      assert.deepEqual(
        {
          statuses: [...received.matchAll(/HTTP\/1\.1 (\d+)/g)].map((match) => Number(match[1])),
          error: received.includes('"statusCode":500'),
          next: received.includes('{"next":true}'),
        },
        { statuses: [500, 200], error: true, next: true },
        received,
      )
      assert.equal(errors.length, 1, errors.join('\n'))
      assert.match(errors[0], /status 0\b/)
    })
  }

  it('a response object with a status out of range: the 500, and its body stream cancelled', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const port = await freePort()
    const errors: string[] = []
    const logger = {
      error(message: string, trace?: string) {
        errors.push(`${message}: ${trace}`)
      },
    }
    const response = { status: 1000, headers: new Headers(), body } as unknown as Response
    const handle = await serve({ port, hostname: '127.0.0.1', logger, fetch: () => response })
    handles.add(handle)
    const res = await request(port, 'GET', '/')
    assert.equal(res.status, 500)
    assert.ok(await waitFor(() => cancelled, 1000), 'the body stream was not cancelled')
    assert.equal(errors.length, 1, errors.join('\n'))
    assert.match(errors[0], /status 1000\b/)
  })
})
