import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { Miia, PayloadTooLargeException } from '@miiajs/core'
import { serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): the body stream that errors past the cap is the adapter's own.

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

/** No Content-Length, so node:http sends the body chunked. */
function postChunked(port: number, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, agent: false }, (res) => {
      let text = ''
      res.setEncoding('latin1')
      res.on('data', (chunk: string) => {
        text += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode!, body: text }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

describe('a chunked body past the cap', () => {
  it('reaches a catching middleware as PayloadTooLargeException from ctx.text()', { timeout: 5000 }, async () => {
    let observed: unknown
    const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize: 100 })
    app.use(async (_ctx, next) => {
      try {
        await next()
      } catch (error) {
        observed = error
        throw error
      }
    })
    app.addRoute('POST', '/upload', (ctx) => ctx.text())
    const port = await freePort()
    await app.listen(port, '127.0.0.1', serve)
    try {
      const res = await postChunked(port, '/upload', 'x'.repeat(500))
      assert.equal(res.status, 413)
      assert.ok(observed instanceof PayloadTooLargeException, `observed ${String(observed)}`)
    } finally {
      await app.destroy()
    }
  })
})

describe('a chunked body against a route limit below the ceiling', () => {
  /** A route limited to 1000 bytes next to one that lifts the ceiling to 1 MiB; `early` sees the request before routing. */
  async function listen(maxBodySize: number | false, early?: (req: Request) => void | Promise<void>) {
    const app = new Miia({ logger: false, shutdownHooks: false, maxBodySize })
    if (early) {
      app.use(async (ctx, next) => {
        await early(ctx.req)
        return next()
      })
    }
    app.addRoute('POST', '/small', async (ctx) => ({ len: (await ctx.text()).length }), { bodyLimit: 1000 })
    app.addRoute('POST', '/big', async (ctx) => ({ len: (await ctx.text()).length }), { bodyLimit: 1_048_576 })
    const port = await freePort()
    await app.listen(port, '127.0.0.1', serve)
    return { app, port }
  }

  it('answers 413 past the route limit', { timeout: 5000 }, async () => {
    const { app, port } = await listen(1000)
    try {
      const over = await postChunked(port, '/small', 'x'.repeat(5000))
      assert.equal(over.status, 413)
      assert.equal(JSON.parse(over.body).message, 'Request body exceeded 1000 byte limit')
      const big = await postChunked(port, '/big', 'x'.repeat(5000))
      assert.equal(big.status, 200)
      assert.deepEqual(JSON.parse(big.body), { len: 5000 })
    } finally {
      await app.destroy()
    }
  })

  it('delivers a body under the route limit', { timeout: 5000 }, async () => {
    const { app, port } = await listen(1000)
    try {
      const res = await postChunked(port, '/small', 'x'.repeat(900))
      assert.equal(res.status, 200)
      assert.deepEqual(JSON.parse(res.body), { len: 900 })
    } finally {
      await app.destroy()
    }
  })

  it('holds a route limit when maxBodySize is false', { timeout: 5000 }, async () => {
    const { app, port } = await listen(false)
    try {
      const res = await postChunked(port, '/small', 'x'.repeat(5000))
      assert.equal(res.status, 413)
      assert.equal(JSON.parse(res.body).message, 'Request body exceeded 1000 byte limit')
    } finally {
      await app.destroy()
    }
  })

  for (const maxBodySize of [1000, false] as const) {
    it(`holds the route limit for a body a global middleware touched (maxBodySize ${maxBodySize})`, {
      timeout: 5000,
    }, async () => {
      const { app, port } = await listen(maxBodySize, (req) => void req.body)
      try {
        const over = await postChunked(port, '/small', 'x'.repeat(5000))
        assert.equal(over.status, 413)
        assert.equal(JSON.parse(over.body).message, 'Request body exceeded 1000 byte limit')
        const under = await postChunked(port, '/small', 'x'.repeat(900))
        assert.equal(under.status, 200)
        assert.deepEqual(JSON.parse(under.body), { len: 900 })
      } finally {
        await app.destroy()
      }
    })
  }

  it('holds the route limit for a body that arrived whole before the route was matched', {
    timeout: 5000,
  }, async () => {
    const { app, port } = await listen(1000, async (req) => {
      void req.body
      await new Promise((resolve) => setTimeout(resolve, 100))
    })
    try {
      const res = await postChunked(port, '/small', 'x'.repeat(5000))
      assert.equal(res.status, 413)
      assert.equal(JSON.parse(res.body).message, 'Request body exceeded 1000 byte limit')
    } finally {
      await app.destroy()
    }
  })

  it('holds the route limit for a request a global middleware cloned', { timeout: 5000 }, async () => {
    const { app, port } = await listen(1000, (req) => void req.clone())
    try {
      const res = await postChunked(port, '/small', 'x'.repeat(5000))
      assert.equal(res.status, 413)
      assert.equal(JSON.parse(res.body).message, 'Request body exceeded 1000 byte limit')
    } finally {
      await app.destroy()
    }
  })
})
