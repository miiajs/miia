import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { Miia } from '@miiajs/core'
import { LightResponse, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): the method and the target of a request come from Node's parser, which
// hands on a TRACE that Node's own Request refuses.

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

async function start(fetch: (req: Request) => Response | Promise<Response>): Promise<{ port: number }> {
  const port = await freePort()
  const handle = await serve({ port, hostname: '127.0.0.1', logger: { error() {} }, fetch })
  handles.add(handle)
  return { port }
}

/** Sends `head` on a connection of its own and reads the answer to the close. */
async function exchange(port: number, head: string): Promise<{ status: number; body: string }> {
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => chunks.push(chunk))
  socket.on('error', () => {})
  const closed = once(socket, 'close')
  socket.write(`${head}Connection: close\r\n\r\n`)
  await closed
  const text = Buffer.concat(chunks).toString()
  return { status: Number(text.split(' ')[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) }
}

describe('a method a Request cannot carry', () => {
  it('reaches the app, as on Bun and Deno', async () => {
    const { port } = await start((req) => new LightResponse(req.method))
    const res = await exchange(port, 'TRACE / HTTP/1.1\r\nHost: localhost\r\n')
    assert.equal(res.status, 200)
    assert.equal(res.body, 'TRACE')
  })
})

describe('a Host header with more than a host in it', () => {
  // An empty one too: `http:///public` parses with `public` for its host
  const hosts = ['x/admin', 'x\\admin', 'x?q=/admin', 'x#f', 'u@x', '']

  it('routes by the request target, not the Host', async () => {
    const app = new Miia({ logger: false })
    app.addRoute('GET', '/admin/public', () => ({ route: 'admin' }))
    app.addRoute('GET', '/public', () => ({ route: 'public' }))
    const port = await freePort()
    await app.listen(port, '127.0.0.1', serve)
    handles.add({ close: () => app.destroy() })

    for (const host of hosts) {
      const res = await exchange(port, `GET /public HTTP/1.1\r\nHost: ${host}\r\n`)
      assert.equal(res.status, 200, `Host ${host}`)
      assert.equal(JSON.parse(res.body).route, 'public', `Host ${host}`)
    }
  })
})
