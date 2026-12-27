import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { Miia } from '@miiajs/core'
import type { LoggerService } from '@miiajs/core'
import { type ServeOptions, serve } from '../dist/index.js'

// Runs on Node (`bun run test:uws`): uWebSockets.js has no idle timeout to set for HTTP, so the option only warns.

const WARNING = 'idleTimeout has no effect: uWebSockets.js has no such setting for HTTP'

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

/** What `serve()` warns about. */
async function warningsOf(idleTimeout: ServeOptions['idleTimeout']): Promise<string[]> {
  const warnings: string[] = []
  const logger = { error() {}, warn: (message: string) => void warnings.push(message) }
  const server = await serve({
    port: await freePort(),
    hostname: '127.0.0.1',
    idleTimeout,
    logger,
    fetch: () => new Response(),
  })
  await server.close()
  return warnings
}

describe('uws-server: idleTimeout', () => {
  it('a number logs a warning, no limit does not', async () => {
    assert.deepEqual(await warningsOf(60_000), [WARNING])
    for (const idleTimeout of [undefined, false, Number.POSITIVE_INFINITY] as const) {
      assert.deepEqual(await warningsOf(idleTimeout), [])
    }
  })

  it('a logger without warn() is no failure', async () => {
    const server = await serve({
      port: await freePort(),
      hostname: '127.0.0.1',
      idleTimeout: 60_000,
      logger: { error() {} },
      fetch: () => new Response(),
    })
    await server.close()
  })

  it('`server.idleTimeout` of the app warns through its logger', async () => {
    for (const [idleTimeout, expected] of [
      [60_000, [WARNING]],
      [false, []],
      [undefined, []],
    ] as const) {
      const warnings: string[] = []
      const logger: LoggerService = {
        log() {},
        error() {},
        warn(message) {
          warnings.push(message)
        },
      }
      const app = new Miia({ logger, shutdownHooks: false, server: { idleTimeout } })
      await app.listen(await freePort(), '127.0.0.1', serve)
      await app.destroy()
      assert.deepEqual(warnings, expected)
    }
  })
})
