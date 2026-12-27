import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { type ServeOptions, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): which requests of a connection hear that it closed, and when, is Node's
// own. The same reads of the signal run on Bun's node:http in node-server.test.ts.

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

/** A connection to a server of its own that answers with `fetch`. */
async function connect(fetch: ServeOptions['fetch']): Promise<{
  socket: net.Socket
  until: (text: string) => Promise<void>
}> {
  const port = await freePort()
  handles.add(await serve({ port, hostname: '127.0.0.1', fetch }))
  const socket = net.connect(port, '127.0.0.1')
  await once(socket, 'connect')
  let received = ''
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    received += chunk
  })
  return {
    socket,
    async until(text) {
      while (!received.includes(text)) await sleep(5)
    },
  }
}

/** Waits until the server has seen the connection of `req` close. */
async function closed(req: Request): Promise<void> {
  const { socket } = (req as unknown as { _incoming: IncomingMessage })._incoming
  while (!socket.destroyed) await sleep(5)
}

/** What a signal says when it is read, and how a wait that was given it ends. */
async function readSignal(req: Request): Promise<[aborted: boolean, wait: string]> {
  const { signal } = req
  const { aborted } = signal
  return [aborted, await sleep(1000, 'waited', { signal }).catch((error: Error) => error.name)]
}

const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`
const post = (headers: string, body: string) => `POST / HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n\r\n${body}`

describe('req.signal read for the first time after the client has gone', () => {
  const requests: [name: string, text: string, readsBody: boolean][] = [
    ['a GET', get('/'), false],
    ['a POST with a buffered body', post('Content-Length: 3', 'abc'), true],
    ['a POST over bufferThreshold', post('Content-Length: 200000', 'x'.repeat(200_000)), true],
    ['a chunked POST', post('Transfer-Encoding: chunked', '3\r\nabc\r\n0\r\n\r\n'), true],
    ['a buffered upload left halfway', post('Content-Length: 300', 'abc'), false],
    ['a streamed upload left halfway', post('Content-Length: 200000', 'abc'), false],
    ['a chunked upload left halfway', post('Transfer-Encoding: chunked', '3\r\nabc\r\n'), false],
  ]

  for (const [name, text, readsBody] of requests) {
    it(`${name}: aborted already, and a wait it is given to ends`, { timeout: 5000 }, async () => {
      const working = Promise.withResolvers<void>()
      const seen = Promise.withResolvers<[boolean, string]>()
      const { socket } = await connect(async (req) => {
        if (readsBody) await req.text()
        working.resolve()
        await closed(req)
        seen.resolve(await readSignal(req))
        return new Response('late')
      })
      socket.write(text)
      await working.promise
      socket.destroy()
      assert.deepEqual(await seen.promise, [true, 'AbortError'])
    })
  }

  it('a request queued behind another on the connection: aborted already', { timeout: 5000 }, async () => {
    const working = Promise.withResolvers<void>()
    const seen = Promise.withResolvers<[boolean, string]>()
    const { socket } = await connect(async (req) => {
      if (new URL(req.url).pathname === '/first') return new Promise<never>(() => {})
      working.resolve()
      await closed(req)
      seen.resolve(await readSignal(req))
      return new Response('late')
    })
    socket.write(get('/first') + get('/second'))
    await working.promise
    socket.destroy()
    assert.deepEqual(await seen.promise, [true, 'AbortError'])
  })
})

describe('req.signal read for the first time with the client still there', () => {
  it('in a handler at work: not aborted until the client goes', { timeout: 5000 }, async () => {
    const read = Promise.withResolvers<AbortSignal>()
    const { socket } = await connect(async (req) => {
      await sleep(50)
      read.resolve(req.signal)
      return new Promise<never>(() => {})
    })
    socket.write(get('/'))
    const signal = await read.promise
    await sleep(50)
    assert.equal(signal.aborted, false)
    const aborted = once(signal, 'abort')
    socket.destroy()
    await aborted
  })

  it('after a response that went out whole: not aborted, nor when the connection closes', {
    timeout: 5000,
  }, async () => {
    const requests: Request[] = []
    const { socket, until } = await connect(async (req) => {
      requests.push(req)
      return new Response(`answer ${requests.length}`)
    })
    socket.write(get('/'))
    await until('answer 1')
    socket.write(post('Content-Length: 3', 'abc'))
    await until('answer 2')
    const { signal } = requests[0]
    assert.equal(signal.aborted, false)
    socket.destroy()
    await closed(requests[1])
    assert.equal(signal.aborted, false)
    assert.equal(requests[1].signal.aborted, false)
  })
})
