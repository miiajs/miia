import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { Miia } from '@miiajs/core'
import { LightResponse, serve } from '../dist/index.js'

// What `fetch()` and `clone()` return, and a Response a handler builds itself, are of the platform's class and go out
// through the uncached path; LightResponse hands the rest of the platform's members to one. The upstream is a node:http
// server; one it never stops writing to shows whether the body of a passed-on `fetch()` is cancelled.

type Handle = Awaited<ReturnType<typeof serve>>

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

async function startApp(setup: (app: Miia) => void): Promise<{ port: number; errors: string[] }> {
  const app = new Miia({ logger: false, shutdownHooks: false })
  setup(app)
  const port = await freePort()
  const errors: string[] = []
  const logger = {
    error(message: string, trace?: string) {
      errors.push(`${message}: ${trace}`)
    },
  }
  await app.listen(port, '127.0.0.1', (options) => serve({ ...options, logger }))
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

describe('a response of the platform class returned through core', () => {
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
      app.addRoute('GET', '/clone', () => new LightResponse('cloned body', { status: 202 }).clone()),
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

describe('serve() and the Response class', () => {
  it('serve() leaves globalThis.Response alone', async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'Response')
    const port = await freePort()
    const handle = await serve({ port, hostname: '127.0.0.1', fetch: () => new Response('served') })
    handles.add(handle)
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Response'), before)
    assert.equal((await request(port, 'GET', '/')).body, 'served')

    handles.delete(handle)
    await handle.close()
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Response'), before)
  })

  it('calls setResponseClass once it listens, with LightResponse, which core then builds its own with', async () => {
    const port = await freePort()
    const calls: unknown[] = []
    let answered: Promise<string> | undefined
    const handle = await serve({
      port,
      hostname: '127.0.0.1',
      fetch: () => new Response('served'),
      setResponseClass: (ResponseClass) => {
        calls.push(ResponseClass)
        answered = request(port, 'GET', '/').then((res) => res.body)
      },
    })
    handles.add(handle)
    assert.deepEqual(calls, [LightResponse])
    assert.equal(await answered, 'served')

    let built: Response | undefined
    const { port: appPort } = await startApp((app) =>
      app.addRoute('GET', '/built', (ctx) => {
        built = ctx.res.text('built').build()
        return built
      }),
    )
    const res = await request(appPort, 'GET', '/built')
    assert.ok(built instanceof LightResponse)
    assert.deepEqual({ length: res.headers['content-length'], body: res.body }, { length: '5', body: 'built' })
  })

  it("a handler's own Response goes out as the platform has it, a LightResponse from its cache", async () => {
    const { port } = await startApp((app) => {
      app.addRoute('GET', '/own', () => new Response('abc'))
      app.addRoute('GET', '/light', () => new LightResponse('abc'))
    })
    const framing = (res: Awaited<ReturnType<typeof request>>) => ({
      length: res.headers['content-length'],
      coding: res.headers['transfer-encoding'],
      type: res.headers['content-type'],
      body: res.body,
    })
    assert.deepEqual(framing(await request(port, 'GET', '/own')), {
      length: undefined,
      coding: 'chunked',
      type: 'text/plain;charset=UTF-8',
      body: 'abc',
    })
    assert.deepEqual(framing(await request(port, 'GET', '/light')), {
      length: '3',
      coding: undefined,
      type: undefined,
      body: 'abc',
    })
  })
})

describe('LightResponse', () => {
  it('a delegated member answers as the platform Response does, from one real Response', async () => {
    for (const key of Object.getOwnPropertyNames(Response.prototype)) {
      assert.ok(Object.hasOwn(LightResponse.prototype, key), `${key} is not a member of its own`)
    }
    assert.equal(Object.prototype.toString.call(new LightResponse('body')), '[object Response]')

    const init = { status: 201, headers: { 'x-a': '1' } }
    const light = new LightResponse('body', init)
    assert.equal(await light.text(), await new Response('body', init).text())
    assert.equal(light.bodyUsed, true)
    await assert.rejects(async () => light.text(), TypeError)

    assert.deepEqual(
      new Uint8Array(await new LightResponse('body').arrayBuffer()),
      new Uint8Array(await new Response('body').arrayBuffer()),
    )

    const original = new LightResponse('body', init)
    const copy = original.clone()
    assert.ok(!(copy instanceof LightResponse))
    assert.deepEqual([copy.status, copy.headers.get('x-a'), await copy.text()], [201, '1', 'body'])
    assert.equal(await original.text(), 'body')

    if ('textStream' in Response.prototype) {
      let text = ''
      for await (const part of (new LightResponse('body') as any).textStream()) text += part
      assert.equal(text, 'body')
    }
  })

  it('answers its own members without the real Response, which refuses this statusText', () => {
    const light = new LightResponse('x', { statusText: 'Ā', headers: { 'x-a': '1' } })
    assert.deepEqual(
      [light.status, light.ok, light.headers.get('x-a'), light.bodyUsed, light.type, light.url, light.redirected],
      [200, true, '1', false, 'default', '', false],
    )
    assert.throws(() => light.text(), TypeError)
  })

  it('an undefined body is cached: the real Response, which refuses this statusText, is never built', async () => {
    const port = await freePort()
    const handle = await serve({
      port,
      hostname: '127.0.0.1',
      logger: { error() {} },
      fetch: (req) =>
        new URL(req.url).pathname === '/204'
          ? new LightResponse(undefined, { status: 204, statusText: 'Ā' })
          : new LightResponse(undefined, { statusText: 'Ā', headers: { 'x-a': '1' } }),
    })
    handles.add(handle)
    const res = await request(port, 'GET', '/')
    assert.deepEqual(
      { status: res.status, header: res.headers['x-a'], body: res.body },
      { status: 200, header: '1', body: '' },
    )
    assert.equal((await request(port, 'GET', '/204')).status, 204)
  })

  it('loaded under a foreign Response class: the members up its chain are delegated too, its own first', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Response')!
    // What another adapter in the process may leave global: a class whose own prototype has text() only
    class Foreign extends Response {
      text(): Promise<string> {
        return Promise.resolve('foreign')
      }
    }
    Object.defineProperty(globalThis, 'Response', { ...descriptor, value: Foreign })
    let loaded: typeof import('../dist/index.js')
    try {
      loaded = await import(new URL('../dist/index.js?foreign', import.meta.url).href)
    } finally {
      Object.defineProperty(globalThis, 'Response', descriptor)
    }
    const Light = loaded.LightResponse
    assert.notEqual(Light, LightResponse)
    assert.equal(await new Light('abc').text(), 'foreign')
    if ('bytes' in Response.prototype) assert.deepEqual([...(await new Light('abc').bytes())], [97, 98, 99])
    if ('textStream' in Response.prototype) {
      let text = ''
      for await (const part of (new Light('abc') as any).textStream()) text += part
      assert.equal(text, 'abc')
    }
  })
})

describe('LightResponse.json() and a null body as the platform has them', () => {
  it('LightResponse.json() keeps a Content-Type the caller set, and it goes out with it', async () => {
    const port = await freePort()
    const handle = await serve({
      port,
      hostname: '127.0.0.1',
      fetch: () => LightResponse.json({ a: 1 }, { headers: { 'content-type': 'application/vnd.api+json' } }),
    })
    handles.add(handle)

    assert.equal(LightResponse.json({ a: 1 }).headers.get('content-type'), 'application/json')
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
      const expected = Response.json({ a: 1 }, init).headers.get('content-type')
      assert.equal(LightResponse.json({ a: 1 }, init).headers.get('content-type'), expected, name)
    }
    // As Bun's Response.json() takes it; Node's refuses a number
    assert.equal(LightResponse.json({ a: 1 }, 201).status, 201)

    const res = await request(port, 'GET', '/')
    assert.deepEqual(
      { status: res.status, type: res.headers['content-type'], body: res.body },
      { status: 200, type: 'application/vnd.api+json', body: '{"a":1}' },
    )
  })

  it('LightResponse.json() of a value JSON cannot hold throws a TypeError', () => {
    const values: [string, unknown][] = [
      ['undefined', undefined],
      ['a function', () => {}],
      ['a symbol', Symbol('x')],
    ]
    for (const [name, value] of values) {
      assert.throws(() => Response.json(value), TypeError, `the platform, ${name}`)
      assert.throws(() => LightResponse.json(value), TypeError, name)
    }
  })

  it('a null body is null, and GET and HEAD of a response with one are answered', async () => {
    const { port } = await startApp((app) =>
      app.addRoute('GET', '/empty', () => new LightResponse(null, { headers: { 'x-empty': '1' } })),
    )
    assert.equal(new LightResponse(null).body, null)
    assert.equal(new LightResponse().body, null)
    assert.equal(new LightResponse(undefined, { status: 204 }).body, null)
    assert.ok(new LightResponse('x').body instanceof ReadableStream)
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

describe('a binary body set with ctx.res.body()', () => {
  const BYTES = new Uint8Array([0, 1, 127, 128, 200, 255])
  const png = () => new Blob([BYTES], { type: 'image/png' })
  const bytesOf = (body: string) => [...Buffer.from(body, 'latin1')]

  it('a Uint8Array: the same bytes under its own Content-Length', async () => {
    const { port } = await startApp((app) => app.addRoute('GET', '/bytes', (ctx) => ctx.res.body(BYTES)))
    const res = await request(port, 'GET', '/bytes')
    assert.deepEqual(
      { status: res.status, length: res.headers['content-length'], type: res.headers['content-type'] },
      { status: 200, length: String(BYTES.length), type: undefined },
    )
    assert.deepEqual(bytesOf(res.body), [...BYTES])
  })

  it('a Blob: the same bytes under the declared Content-Length, chunked without one', async () => {
    const { port } = await startApp((app) => {
      app.addRoute('GET', '/sized', (ctx) => ctx.res.header('Content-Length', String(BYTES.length)).body(png()))
      app.addRoute('GET', '/unsized', (ctx) => ctx.res.body(png()))
    })
    const sized = await request(port, 'GET', '/sized')
    assert.deepEqual(
      { length: sized.headers['content-length'], coding: sized.headers['transfer-encoding'] },
      { length: String(BYTES.length), coding: undefined },
    )
    assert.equal(sized.headers['content-type'], 'image/png')
    assert.deepEqual(bytesOf(sized.body), [...BYTES])

    const unsized = await request(port, 'GET', '/unsized')
    assert.deepEqual(
      { length: unsized.headers['content-length'], coding: unsized.headers['transfer-encoding'] },
      { length: undefined, coding: 'chunked' },
    )
    assert.deepEqual(bytesOf(unsized.body), [...BYTES])
  })

  it('HEAD of a Blob: its type as the Content-Type, no body', async () => {
    const { port } = await startApp((app) => app.addRoute('GET', '/blob', (ctx) => ctx.res.body(png())))
    const res = await request(port, 'HEAD', '/blob')
    assert.deepEqual(
      { status: res.status, type: res.headers['content-type'], body: res.body },
      { status: 200, type: 'image/png', body: '' },
    )
  })
})

describe('a status uws-server cannot write', () => {
  it("Response.error() of the platform class: the adapter's 500, logged, and the connection carries on", async () => {
    const { port, errors } = await startApp((app) => {
      app.addRoute('GET', '/error', () => Response.error())
      app.addRoute('GET', '/next', () => ({ next: true }))
    })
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
