import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { createToken, Miia, provider } from '@miiajs/core'
import type { LoggerService, MiiaOptions } from '@miiajs/core'
import { serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): `server.close()` of node:http waits for an event stream the client keeps
// open, so destroy() goes on to the hooks once `shutdownTimeout` is over.

const HOOKS = createToken<object>('Hooks')

interface Run {
  app: Miia
  port: number
  events: string[]
  warnings: string[]
}

const clients = new Set<http.ClientRequest>()
const destroying = new Set<Promise<unknown>>()

afterEach(async () => {
  for (const client of clients) client.destroy()
  clients.clear()
  await Promise.allSettled(destroying)
  destroying.clear()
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

async function start(options: MiiaOptions): Promise<Run> {
  const events: string[] = []
  const warnings: string[] = []
  const logger: LoggerService = {
    log() {},
    error() {},
    warn(message) {
      warnings.push(message)
    },
  }
  const app = new Miia({ logger, shutdownHooks: false, ...options }).provide(
    provider(HOOKS, () => ({
      onShutdown() {
        events.push('onShutdown')
      },
      onDestroy() {
        events.push('onDestroy')
      },
    })),
  )
  app.addRoute('GET', '/events', (ctx) => {
    ctx.res.header('Content-Type', 'text/event-stream').stream(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: open\n\n'))
        },
      }),
    )
  })
  app.addRoute('GET', '/plain', () => ({ ok: true }))
  const port = await freePort()
  await app.listen(port, '127.0.0.1', serve)
  return { app, port, events, warnings }
}

/** An event stream the client keeps open, its first event read. */
function openStream(port: number): Promise<http.ClientRequest> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events', agent: false }, (res) => {
      res.once('data', () => resolve(req))
    })
    req.on('error', (error) => {
      if (!req.destroyed) reject(error)
    })
    clients.add(req)
  })
}

function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode!))
      })
      .on('error', reject)
  })
}

/** destroy(), timed; tracked, so a test that fails still waits for it once its client is gone. */
async function destroy(app: Miia): Promise<{ ms: number; error?: unknown }> {
  const started = performance.now()
  const run = app.destroy()
  destroying.add(run)
  try {
    await run
    return { ms: performance.now() - started }
  } catch (error) {
    return { ms: performance.now() - started, error }
  }
}

async function settled(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false
  promise.then(
    () => (done = true),
    () => (done = true),
  )
  await sleep(ms)
  return done
}

describe('node-server: shutdownTimeout', () => {
  it('an open event stream: destroy() goes on after the timeout and runs the hooks', async () => {
    const { app, port, events, warnings } = await start({ shutdownTimeout: 100 })
    await openStream(port)
    const { ms, error } = await destroy(app)
    assert.equal(error, undefined)
    assert.ok(ms >= 95 && ms < 3000, `destroy() took ${ms} ms`)
    assert.deepEqual(events, ['onShutdown', 'onDestroy'])
    assert.deepEqual(warnings, ['The server did not close within 100 ms, shutting down with connections still open'])
  })

  it('no open connection: no wait and no warning under the default', async () => {
    const { app, port, events, warnings } = await start({})
    assert.equal(await get(port, '/plain'), 200)
    const { ms, error } = await destroy(app)
    assert.equal(error, undefined)
    assert.ok(ms < 1000, `destroy() took ${ms} ms`)
    assert.deepEqual(events, ['onShutdown', 'onDestroy'])
    assert.deepEqual(warnings, [])
  })

  it('false: destroy() waits for the stream, and ends once the client goes', async () => {
    const { app, port, events, warnings } = await start({ shutdownTimeout: false })
    const client = await openStream(port)
    const run = app.destroy()
    destroying.add(run)
    assert.equal(await settled(run, 300), false)
    assert.deepEqual(events, [])
    client.destroy()
    await run
    assert.deepEqual(events, ['onShutdown', 'onDestroy'])
    assert.deepEqual(warnings, [])
  })
})
