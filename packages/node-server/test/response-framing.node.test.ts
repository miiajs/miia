import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as net from 'node:net'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { type ServeOptions, type ServerHandle, serve } from '../dist/index.js'

// Runs on Node (`bun run test:node-server`): the adapter frames a response itself, whatever its headers declare. A
// second request is pipelined behind the first, so a body that disagrees with its framing shows as a second answer
// that is corrupted or missing.

const handles = new Set<ServerHandle>()
const sockets = new Set<net.Socket>()

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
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

type Mode = 'optimized' | 'native'

/** Answers `/next` with `next` and anything else with `respond()`. */
async function start(mode: Mode, respond: ServeOptions['fetch']): Promise<{ port: number; errors: string[] }> {
  const port = await freePort()
  const errors: string[] = []
  const logger = {
    error(message: string, trace?: string) {
      errors.push(`${message}: ${trace}`)
    },
  }
  const fetch: ServeOptions['fetch'] = (req) =>
    new URL(req.url).pathname === '/next' ? new Response('next') : respond(req)
  const handle = await serve({ port, hostname: '127.0.0.1', mode, logger, fetch })
  handles.add(handle)
  return { port, errors }
}

async function connect(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1')
  sockets.add(socket)
  socket.on('error', () => {})
  await once(socket, 'connect')
  return socket
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const started = Date.now()
  while (!check() && Date.now() - started < ms) await sleep(5)
  return check()
}

interface Answer {
  status: number
  /** Header lines in wire order, names lower-cased. */
  headers: [string, string][]
  body: string
  complete: boolean
}

/**
 * The answers on the wire to requests of `methods`, framed as a client frames them: a chunked body by its chunks, a
 * Content-Length body by its length, no body for HEAD, 1xx, 204 and 304, anything else up to the close. Stops at the
 * first answer that is not complete yet. Throws on a malformed status line, header line, length or chunk, on two
 * Content-Length lines and on both framings at once.
 */
function parseAnswers(received: string, methods: string[], closed: boolean): { answers: Answer[]; rest: string } {
  const answers: Answer[] = []
  let at = 0
  for (const method of methods) {
    const end = received.indexOf('\r\n\r\n', at)
    if (end === -1) break
    const [statusLine, ...lines] = received.slice(at, end).split('\r\n')
    const status = /^HTTP\/1\.1 (\d{3}) [^\r\n]*$/.exec(statusLine)
    if (!status) throw new Error(`not a status line: ${JSON.stringify(received.slice(at, at + 80))}`)
    const headers = lines.map((line): [string, string] => {
      const header = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(line)
      if (!header) throw new Error(`not a header line: ${JSON.stringify(line)}`)
      return [header[1].toLowerCase(), header[2]]
    })
    at = end + 4
    const code = Number(status[1])
    const lengths = headers.filter(([name]) => name === 'content-length')
    const codings = headers.filter(([name]) => name === 'transfer-encoding')
    const answer: Answer = { status: code, headers, body: '', complete: true }
    answers.push(answer)
    if (method === 'HEAD' || code < 200 || code === 204 || code === 304) continue
    if (codings.length > 0) {
      if (codings.length !== 1 || codings[0][1] !== 'chunked') throw new Error(`transfer codings: ${codings}`)
      if (lengths.length > 0) throw new Error(`both Transfer-Encoding and Content-Length: ${lengths}`)
      while (true) {
        const lineEnd = received.indexOf('\r\n', at)
        if (lineEnd === -1) {
          answer.complete = false
          break
        }
        const size = received.slice(at, lineEnd)
        if (!/^[0-9a-f]+$/i.test(size)) throw new Error(`not a chunk size: ${JSON.stringify(size)}`)
        const bytes = Number.parseInt(size, 16)
        if (received.length < lineEnd + 2 + bytes + 2) {
          answer.body += received.slice(lineEnd + 2, lineEnd + 2 + bytes)
          answer.complete = false
          break
        }
        if (received.slice(lineEnd + 2 + bytes, lineEnd + 4 + bytes) !== '\r\n') {
          throw new Error(`a chunk longer than its size ${bytes}`)
        }
        answer.body += received.slice(lineEnd + 2, lineEnd + 2 + bytes)
        at = lineEnd + 4 + bytes
        if (bytes === 0) break
      }
      if (!answer.complete) {
        at = received.length
        break
      }
    } else if (lengths.length > 0) {
      if (lengths.length !== 1 || !/^\d+$/.test(lengths[0][1])) throw new Error(`Content-Length lines: ${lengths}`)
      answer.body = received.slice(at, at + Number(lengths[0][1]))
      answer.complete = answer.body.length === Number(lengths[0][1])
      at += answer.body.length
      if (!answer.complete) break
    } else {
      answer.body = received.slice(at)
      answer.complete = closed
      at = received.length
      if (!closed) break
    }
  }
  return { answers, rest: received.slice(at) }
}

interface Exchange {
  answers: Answer[]
  /** What came after the last answer. */
  rest: string
  closed: boolean
}

interface Wire {
  /** What has come so far. */
  read(): Exchange
  /** Waits until every answer is complete, the connection closes or `ms` runs out, then reads. */
  settle(ms?: number): Promise<Exchange>
}

/** Sends the requests on one connection at once (pipelining). */
async function send(port: number, requests: [method: string, path: string][]): Promise<Wire> {
  const socket = await connect(port)
  let received = ''
  let closed = false
  socket.setEncoding('latin1')
  socket.on('data', (chunk: string) => {
    received += chunk
  })
  socket.on('close', () => {
    closed = true
  })
  socket.write(requests.map(([method, path]) => `${method} ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`).join(''))
  const methods = requests.map(([method]) => method)
  const read = (): Exchange => ({ ...parseAnswers(received, methods, closed), closed })
  return {
    read,
    async settle(ms = 2000) {
      await waitFor(() => {
        if (closed) return true
        try {
          const { answers } = read()
          return answers.length === methods.length && answers.every((answer) => answer.complete)
        } catch {
          return true
        }
      }, ms)
      // Anything sent after the last answer
      await sleep(20)
      return read()
    },
  }
}

/** The answer to `method path` and to `GET /next` behind it. */
async function exchange(port: number, method = 'GET', path = '/'): Promise<Exchange> {
  const wire = await send(port, [
    [method, path],
    ['GET', '/next'],
  ])
  return wire.settle()
}

/** An exchange for a failure message, cut short: an endless body would fill the screen. */
function show(result: Exchange): string {
  return JSON.stringify(result).slice(0, 600)
}

function lengthsOf(answer: Answer): string[] {
  return answer.headers.filter(([name]) => name === 'content-length').map(([, value]) => value)
}

function codingsOf(answer: Answer): string[] {
  return answer.headers.filter(([name]) => name === 'transfer-encoding').map(([, value]) => value)
}

/** The first answer whole, `/next` whole behind it, nothing after, and the connection still open. */
function assertBothIntact(result: Exchange): Answer {
  assert.equal(result.answers.length, 2, `answers: ${show(result)}`)
  const [first, next] = result.answers
  assert.ok(first.complete, 'the first answer is not complete')
  assert.equal(next.status, 200)
  assert.equal(next.body, 'next')
  assert.ok(next.complete, 'the second answer is not complete')
  assert.equal(result.rest, '')
  assert.ok(!result.closed, 'the connection was closed')
  return first
}

/** No answer went out complete, no byte past the declared length, and the connection is closed. */
function assertCutOff(result: Exchange): void {
  assert.ok(result.closed, `the connection was held: ${show(result)}`)
  assert.ok(
    result.answers.every((answer) => !answer.complete),
    `an answer went out complete: ${show(result)}`,
  )
  assert.equal(result.rest, '')
}

const encoder = new TextEncoder()

type Shape = [name: string, make: (headers: Record<string, string>) => HeadersInit]

const shapes: Shape[] = [
  ['an array of pairs', (headers) => Object.entries(headers)],
  ['Headers', (headers) => new Headers(headers)],
  // Capitalised: a plain object is case-sensitive in JS
  [
    'a plain object',
    (headers) =>
      Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name.replace(/(^|-)[a-z]/g, (s) => s.toUpperCase()), value]),
      ),
  ],
]

/** Enqueues `chunks` and closes. */
function closed(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      controller.close()
    },
  })
}

/** A source that gives `chunks` one per pull, over and over, `pause` ms apart: it never ends. */
function endless(chunks: string[], pause = 0): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let next = 0
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next > 0 && pause > 0) await sleep(pause)
      controller.enqueue(encoder.encode(chunks[next++ % chunks.length]))
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, cancelled: () => cancelled }
}

/** Enqueues `chunks` and then nothing more, open. */
function idle(chunks: string[]): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, cancelled: () => cancelled }
}

const BODY_500 = JSON.stringify({ statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' })

describe('optimized mode: an in-memory body and the Content-Length its headers declare', () => {
  for (const [shapeName, shape] of shapes) {
    for (const body of ['0123456789', encoder.encode('0123456789')]) {
      const type = typeof body === 'string' ? 'a string' : 'a Uint8Array'
      for (const [kind, declared] of [
        ['longer', '4'],
        ['shorter', '20'],
      ]) {
        it(`${type} ${kind} than declared, ${shapeName}: goes out under its own length`, async () => {
          const { port, errors } = await start(
            'optimized',
            () => new Response(body, { headers: shape({ 'content-length': declared, 'x-a': 'a' }) }),
          )
          const first = assertBothIntact(await exchange(port))
          assert.deepEqual(lengthsOf(first), ['10'])
          assert.equal(first.body, '0123456789')
          assert.deepEqual(errors, [])
        })
      }
    }
  }

  for (const [shapeName, shape] of shapes) {
    it(`a Transfer-Encoding header, ${shapeName}: not forwarded, the body goes out under its own length`, async () => {
      const { port } = await start(
        'optimized',
        () => new Response('0123456789', { headers: shape({ 'transfer-encoding': 'chunked' }) }),
      )
      const first = assertBothIntact(await exchange(port))
      assert.deepEqual(codingsOf(first), [])
      assert.deepEqual(lengthsOf(first), ['10'])
      assert.equal(first.body, '0123456789')
    })
  }
})

describe('native mode: an in-memory body the declared Content-Length disagrees with', () => {
  // A real Response holds it as a stream, so it is counted against the declared length like any streamed body
  for (const [kind, declared] of [
    ['longer', '4'],
    ['shorter', '20'],
  ]) {
    it(`${kind} than declared: cut off, the connection closed and the mismatch logged`, async () => {
      const { port, errors } = await start(
        'native',
        () => new Response('0123456789', { headers: new Headers({ 'content-length': declared }) }),
      )
      assertCutOff(await exchange(port))
      assert.equal(errors.length, 1, errors.join('\n'))
      assert.match(
        errors[0],
        new RegExp(`Content-Length of ${declared}: ${kind === 'longer' ? 'at least ' : ''}10 bytes`),
      )
    })
  }
})

for (const mode of ['optimized', 'native'] as const) {
  describe(`${mode} mode: a response with a null body`, () => {
    for (const [shapeName, shape] of shapes) {
      for (const coding of [false, true]) {
        it(`without a declared length${coding ? ', with Transfer-Encoding' : ''}, ${shapeName}: framed, the connection kept`, async () => {
          const headers: Record<string, string> = { location: '/x/' }
          if (coding) headers['transfer-encoding'] = 'chunked'
          const { port } = await start(mode, () => new Response(null, { status: 301, headers: shape(headers) }))
          const first = assertBothIntact(await exchange(port))
          assert.equal(first.status, 301)
          assert.equal(first.body, '')
        })
      }

      for (const declared of ['0', '10', 'abc']) {
        it(`a declared length of ${declared} on a 200, ${shapeName}: goes out as 0`, async () => {
          const { port } = await start(
            mode,
            () => new Response(null, { headers: shape({ 'content-length': declared }) }),
          )
          const first = assertBothIntact(await exchange(port))
          assert.equal(first.status, 200)
          assert.deepEqual(lengthsOf(first), ['0'])
          assert.deepEqual(codingsOf(first), [])
          assert.equal(first.body, '')
        })
      }

      it(`a declared length on a 204, ${shapeName}: not forwarded`, async () => {
        const { port } = await start(
          mode,
          () => new Response(null, { status: 204, headers: shape({ 'content-length': '10' }) }),
        )
        const first = assertBothIntact(await exchange(port))
        assert.equal(first.status, 204)
        assert.deepEqual(lengthsOf(first), [])
      })

      it(`a declared length on a 304, ${shapeName}: goes out as set`, async () => {
        const { port } = await start(
          mode,
          () => new Response(null, { status: 304, headers: shape({ 'content-length': '10' }) }),
        )
        const first = assertBothIntact(await exchange(port))
        assert.equal(first.status, 304)
        assert.deepEqual(lengthsOf(first), ['10'])
      })

      it(`a declared length on a HEAD answer, ${shapeName}: goes out as set`, async () => {
        const { port } = await start(mode, () => new Response(null, { headers: shape({ 'content-length': '10' }) }))
        const first = assertBothIntact(await exchange(port, 'HEAD'))
        assert.deepEqual(lengthsOf(first), ['10'])
      })

      it(`a malformed declared length on a HEAD answer and a 304, ${shapeName}: not forwarded`, async () => {
        const { port } = await start(mode, (req) =>
          req.method === 'HEAD'
            ? new Response(null, { headers: shape({ 'content-length': '1e3' }) })
            : new Response(null, { status: 304, headers: shape({ 'content-length': '-1' }) }),
        )
        assert.deepEqual(lengthsOf(assertBothIntact(await exchange(port, 'HEAD'))), [])
        assert.deepEqual(lengthsOf(assertBothIntact(await exchange(port))), [])
      })
    }

    it('Response.redirect(): framed, the connection kept', async () => {
      const { port } = await start(mode, () => Response.redirect('http://localhost/elsewhere', 302))
      const first = assertBothIntact(await exchange(port))
      assert.equal(first.status, 302)
      assert.equal(first.body, '')
    })
  })

  describe(`${mode} mode: an in-memory body on a HEAD answer`, () => {
    for (const [shapeName, shape] of shapes) {
      it(`with a declared length, ${shapeName}: the declared length goes out as set`, async () => {
        const { port } = await start(
          mode,
          () => new Response('0123456789', { headers: shape({ 'content-length': '100' }) }),
        )
        const first = assertBothIntact(await exchange(port, 'HEAD'))
        assert.deepEqual(lengthsOf(first), ['100'])
      })
    }
  })

  describe(`${mode} mode: a streamed body under a declared Content-Length`, () => {
    it('longer, the chunk that completes it followed by more: nothing of it sent, the source cancelled', async () => {
      const source = endless(['0123', '4567'], 20)
      const { port, errors } = await start(
        mode,
        () => new Response(source.stream, { headers: { 'content-length': '4' } }),
      )
      assertCutOff(await exchange(port))
      assert.ok(await waitFor(source.cancelled, 1000), 'the source was not cancelled')
      assert.equal(errors.length, 1, errors.join('\n'))
      assert.match(errors[0], /longer than its Content-Length of 4: at least 8 bytes/)
    })

    it('longer, a chunk that runs past it: cut off at the chunks before, the source cancelled', async () => {
      const source = endless(['0123', '4567'], 20)
      const { port, errors } = await start(
        mode,
        () => new Response(source.stream, { headers: { 'content-length': '6' } }),
      )
      const result = await exchange(port)
      assertCutOff(result)
      assert.equal(result.answers[0]?.body, '0123')
      assert.ok(await waitFor(source.cancelled, 1000), 'the source was not cancelled')
      assert.equal(errors.length, 1, errors.join('\n'))
      assert.match(errors[0], /longer than its Content-Length of 6: at least 8 bytes/)
    })

    for (const [name, chunks, sent] of [
      ['shorter', ['0123'], 4],
      ['empty', [], 0],
    ] as const) {
      it(`${name}: the connection closed without a complete answer, and the mismatch logged`, async () => {
        const { port, errors } = await start(
          mode,
          () => new Response(closed([...chunks]), { headers: { 'content-length': '10' } }),
        )
        assertCutOff(await exchange(port))
        assert.equal(errors.length, 1, errors.join('\n'))
        assert.match(errors[0], new RegExp(`shorter than its Content-Length of 10: ${sent} bytes`))
      })
    }

    for (const [name, chunks, declared, expected] of [
      ['one chunk', ['0123456789'], '10', '0123456789'],
      ['several chunks', ['012', '345', '6789'], '10', '0123456789'],
      ['an empty chunk after the last one', ['01234', '56789', new Uint8Array(0)], '10', '0123456789'],
      ['an empty chunk between two', ['01234', new Uint8Array(0), '56789'], '10', '0123456789'],
      ['no chunks, a length of 0', [], '0', ''],
    ] as const) {
      it(`exact, ${name}: whole, the connection kept`, async () => {
        const { port, errors } = await start(
          mode,
          () => new Response(closed([...chunks]), { headers: { 'content-length': declared } }),
        )
        const first = assertBothIntact(await exchange(port))
        assert.deepEqual(lengthsOf(first), [declared])
        assert.equal(first.body, expected)
        assert.deepEqual(errors, [])
      })
    }

    it('exact, string chunks: counted in bytes, whole, the connection kept', async () => {
      const { port, errors } = await start(mode, () => {
        const stream = new ReadableStream<string>({
          start(controller) {
            controller.enqueue('héllo')
            controller.enqueue('wörld')
            controller.close()
          },
        })
        return new Response(stream, { headers: { 'content-length': '12' } })
      })
      const first = assertBothIntact(await exchange(port))
      assert.deepEqual(lengthsOf(first), ['12'])
      assert.equal(first.body, Buffer.from('héllowörld').toString('latin1'))
      assert.deepEqual(errors, [])
    })

    it('exact, a source that closes late: the last chunk goes out at the close, whole', async () => {
      let close = () => {}
      const { port, errors } = await start(mode, () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('01234'))
            controller.enqueue(encoder.encode('56789'))
            close = () => controller.close()
          },
        })
        return new Response(stream, { headers: { 'content-length': '10' } })
      })
      const wire = await send(port, [
        ['GET', '/'],
        ['GET', '/next'],
      ])
      assert.ok(await waitFor(() => wire.read().answers[0]?.body === '01234', 2000), 'the first chunk did not arrive')
      await sleep(100)
      const before = wire.read()
      assert.equal(before.answers[0].body, '01234')
      assert.ok(!before.answers[0].complete, 'the body went out before its source ended')
      close()
      const first = assertBothIntact(await wire.settle())
      assert.equal(first.body, '0123456789')
      assert.deepEqual(errors, [])
    })

    for (const declared of ['abc', '-1', '1e3', 'twice']) {
      it(`a malformed declared length (${declared}): not forwarded, the body goes out chunked`, async () => {
        const { port } = await start(mode, () => {
          const headers = new Headers()
          if (declared === 'twice') {
            headers.append('content-length', '4')
            headers.append('content-length', '4')
          } else {
            headers.set('content-length', declared)
          }
          return new Response(closed(['0123']), { headers })
        })
        const first = assertBothIntact(await exchange(port))
        assert.deepEqual(lengthsOf(first), [])
        assert.deepEqual(codingsOf(first), ['chunked'])
        assert.equal(first.body, '0123')
      })
    }

    it('Transfer-Encoding next to it: one framing, the declared length', async () => {
      const { port } = await start(
        mode,
        () =>
          new Response(closed(['0123456789']), {
            headers: { 'transfer-encoding': 'chunked', 'content-length': '10' },
          }),
      )
      const first = assertBothIntact(await exchange(port))
      assert.deepEqual(lengthsOf(first), ['10'])
      assert.deepEqual(codingsOf(first), [])
      assert.equal(first.body, '0123456789')
    })
  })

  describe(`${mode} mode: a streamed body with a Transfer-Encoding header`, () => {
    it('goes out chunked once', async () => {
      const { port } = await start(
        mode,
        () => new Response(closed(['0123456789']), { headers: { 'transfer-encoding': 'chunked' } }),
      )
      const first = assertBothIntact(await exchange(port))
      assert.deepEqual(codingsOf(first), ['chunked'])
      assert.equal(first.body, '0123456789')
    })
  })

  describe(`${mode} mode: a client gone from a streamed body under a declared Content-Length`, () => {
    for (const [name, chunks] of [
      ['part of the body sent', ['01234']],
      ['the chunk that completes it held', ['0123456789']],
    ] as const) {
      for (const queued of [false, true]) {
        it(`${name}${queued ? ', queued behind an open response' : ''}: nothing logged, the sources cancelled`, {
          timeout: 5000,
        }, async () => {
          const open = idle(['first'])
          const counted = idle([...chunks])
          let handled = 0
          const { port, errors } = await start(mode, (req) => {
            handled++
            return new URL(req.url).pathname === '/first'
              ? new Response(open.stream)
              : new Response(counted.stream, { headers: { 'content-length': '10' } })
          })
          const socket = await connect(port)
          const request = (path: string) => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`
          socket.write(queued ? request('/first') + request('/counted') : request('/counted'))
          assert.ok(await waitFor(() => handled === (queued ? 2 : 1), 2000), 'the requests were not handled')
          // The response is under way
          await sleep(50)
          socket.destroy()
          assert.ok(await waitFor(counted.cancelled, 1000), 'the source was not cancelled')
          if (queued) assert.ok(await waitFor(open.cancelled, 1000), 'the open source was not cancelled')
          await sleep(50)
          assert.deepEqual(errors, [])
        })
      }
    }
  })

  describe(`${mode} mode: a header node:http refuses next to a declared Content-Length`, () => {
    const bodies: [string, () => BodyInit][] = [
      ['an in-memory body', () => '0123'],
      ['a streamed body', () => closed(['0123'])],
    ]
    for (const [name, body] of bodies) {
      for (const [shapeName, shape] of mode === 'optimized' ? shapes : shapes.slice(1, 2)) {
        it(`${name}, ${shapeName}: the 500 goes out under its own length`, async () => {
          const { port, errors } = await start(
            mode,
            () => new Response(body(), { headers: shape({ 'content-length': '4', 'x-a': 'a\x01b' }) }),
          )
          const wire = await send(port, [['GET', '/']])
          const result = await wire.settle()
          assert.equal(result.answers.length, 1, show(result))
          const [answer] = result.answers
          assert.equal(answer.status, 500)
          assert.deepEqual(lengthsOf(answer), [String(BODY_500.length)])
          assert.equal(answer.body, BODY_500)
          assert.equal(result.rest, '')
          assert.equal(errors.length, 1)
        })
      }
    }

    it('on a 204: the 500 goes out with no length, since node:http sends it no body', async () => {
      const { port, errors } = await start(
        mode,
        () => new Response(null, { status: 204, headers: new Headers({ 'content-length': '4', 'x-a': 'a\x01b' }) }),
      )
      const wire = await send(port, [['GET', '/']])
      const result = await wire.settle()
      assert.equal(result.answers.length, 1, show(result))
      const [answer] = result.answers
      assert.equal(answer.status, 500)
      assert.deepEqual(lengthsOf(answer), [])
      assert.ok(answer.complete, 'the connection was held')
      assert.equal(errors.length, 1)
    })
  })
}
