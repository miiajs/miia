import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { Miia } from '@miiajs/core'
import type { LoggerService } from '@miiajs/core'
import { serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): a port node:http cannot listen on is an 'error' event of the server, an
// uncaught exception when nothing listens for it.

const uncaught: unknown[] = []
const record = (error: unknown) => {
  uncaught.push(error)
}
const holders = new Set<net.Server>()

beforeEach(() => {
  uncaught.length = 0
  process.on('uncaughtException', record)
})

afterEach(async () => {
  // The Deno types leave `process.off()` only 'memoryPressure'
  ;(process as NodeJS.EventEmitter).off('uncaughtException', record)
  const open = [...holders]
  holders.clear()
  await Promise.all(open.map((server) => new Promise((resolve) => server.close(resolve))))
})

/** A port another server listens on. */
async function takenPort(): Promise<{ port: number; holder: net.Server }> {
  const holder = net.createServer()
  holder.listen(0, '127.0.0.1')
  await once(holder, 'listening')
  holders.add(holder)
  return { port: (holder.address() as AddressInfo).port, holder }
}

/** The promise, or a rejection that says it did not settle in time. */
function settled<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  return Promise.race([
    promise,
    sleep(ms, undefined, { ref: false }).then(() => {
      throw new Error(`did not settle in ${ms} ms`)
    }),
  ])
}

const ok = () => new Response('ok')

describe('serve() on a port it cannot listen on', () => {
  it('rejects with the error of the listen, and hands no Response class over', { timeout: 5000 }, async () => {
    const { port } = await takenPort()
    let handedOver = false
    await assert.rejects(
      settled(
        serve({
          fetch: ok,
          port,
          hostname: '127.0.0.1',
          setResponseClass: () => {
            handedOver = true
          },
        }),
      ),
      { code: 'EADDRINUSE' },
    )
    await sleep(10)
    assert.deepEqual(uncaught, [])
    assert.equal(handedOver, false)
  })

  it('makes listen() of the app reject and log that the server did not start', { timeout: 5000 }, async () => {
    const { port } = await takenPort()
    const errors: string[] = []
    const logger: LoggerService = {
      log() {},
      warn() {},
      error(message) {
        errors.push(String(message))
      },
    }
    const app = new Miia({ logger, shutdownHooks: false })
    app.addRoute('GET', '/', () => 'ok')
    try {
      await assert.rejects(settled(app.listen(port, '127.0.0.1', serve)), { code: 'EADDRINUSE' })
      await sleep(10)
      assert.deepEqual(uncaught, [])
      assert.ok(
        errors.some((message) => message.includes(`Failed to start server on port ${port}`)),
        `logged: ${JSON.stringify(errors)}`,
      )
    } finally {
      await app.destroy()
    }
  })

  it('listens on the port once it is free, and closes', { timeout: 5000 }, async () => {
    const { port, holder } = await takenPort()
    await assert.rejects(settled(serve({ fetch: ok, port, hostname: '127.0.0.1' })), { code: 'EADDRINUSE' })
    holders.delete(holder)
    await new Promise((resolve) => holder.close(resolve))
    const handle = await settled(serve({ fetch: ok, port, hostname: '127.0.0.1' }))
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`)
      assert.equal(await res.text(), 'ok')
    } finally {
      await settled(handle.close())
    }
    assert.deepEqual(uncaught, [])
  })
})
