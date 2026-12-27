import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as diagnostics from 'node:diagnostics_channel'
import { once } from 'node:events'
import type * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { Miia } from '@miiajs/core'
import { type ServeOptions, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): the socket timeout behind `idleTimeout` is Node's own.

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

async function start(idleTimeout: ServeOptions['idleTimeout'], fetch: ServeOptions['fetch']): Promise<number> {
  const port = await freePort()
  handles.add(await serve({ port, hostname: '127.0.0.1', idleTimeout, fetch }))
  return port
}

/** Sends a GET and collects the answer until the server closes the connection. */
async function get(port: number): Promise<{ received: string; ms: number }> {
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  let received = ''
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    received += chunk
  })
  const started = performance.now()
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
  await once(socket, 'close')
  return { received, ms: performance.now() - started }
}

const silent = () => new Promise<never>(() => {})

/** Sends a chunk every `every` ms, `count` of them. */
function ticking(every: number, count: number): Response {
  let sent = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === count) return controller.close()
        if (sent > 0) await sleep(every)
        controller.enqueue(new TextEncoder().encode(`tick ${++sent}\n`))
      },
    }),
  )
}

describe('idleTimeout', () => {
  it('closes a connection whose handler sends nothing, and aborts the request', { timeout: 5000 }, async () => {
    const aborted = Promise.withResolvers<void>()
    const port = await start(200, (req) => {
      req.signal.addEventListener('abort', () => aborted.resolve())
      return silent()
    })
    const { received, ms } = await get(port)
    assert.equal(received, '')
    assert.ok(ms >= 190 && ms < 2000, `closed after ${ms} ms`)
    await aborted.promise
  })

  it('closes a connection whose stream goes quiet, not one that keeps sending', { timeout: 5000 }, async () => {
    const lively = await get(await start(500, () => ticking(100, 8)))
    assert.match(lively.received, /tick 8\n\r\n0\r\n\r\n$/)
    assert.ok(lively.ms > 500, `ended after ${lively.ms} ms`)

    const quiet = await get(await start(500, () => ticking(1500, 2)))
    assert.match(quiet.received, /tick 1\n/)
    assert.doesNotMatch(quiet.received, /tick 2|\r\n0\r\n\r\n$/)
  })

  it('false, Infinity, a number not above 0 or nothing leaves the server without a limit', {
    timeout: 5000,
  }, async () => {
    const seen: number[] = []
    const record = (message: unknown) => {
      seen.push((message as { server: http.Server }).server.timeout)
    }
    diagnostics.subscribe('http.server.request.start', record)
    try {
      for (const idleTimeout of [undefined, false, Number.POSITIVE_INFINITY, 0, -1, Number.NaN] as const) {
        const { received } = await get(await start(idleTimeout, () => new Response('ok')))
        assert.match(received, /^HTTP\/1\.1 200 /)
      }
    } finally {
      diagnostics.unsubscribe('http.server.request.start', record)
    }
    assert.deepEqual(seen, [0, 0, 0, 0, 0, 0])
  })

  it('comes from `server.idleTimeout` of the app', { timeout: 5000 }, async () => {
    const app = new Miia({ logger: false, shutdownHooks: false, server: { idleTimeout: 200 } })
    app.addRoute('GET', '/', silent)
    const port = await freePort()
    await app.listen(port, '127.0.0.1', serve)
    handles.add({ close: () => app.destroy() })
    const { received, ms } = await get(port)
    assert.equal(received, '')
    assert.ok(ms >= 190 && ms < 2000, `closed after ${ms} ms`)
  })
})
