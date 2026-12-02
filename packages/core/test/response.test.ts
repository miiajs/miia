import { describe, expect, it } from 'bun:test'
import { ResponseBuilder } from '../src/index.js'
import { headersOf, headerValue } from '../src/response.js'

// Headers takes them, node:http and Deno refuse to write them
const UNWRITABLE = ['\x01', '\x0b', '\x1f', '\x7f']

/** A finite body read through `pull()`, which tells whether it was cancelled. */
function trackedBody(text: string): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(text))
      else controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return { stream, cancelled: () => cancelled }
}

describe('ResponseBuilder', () => {
  it('should build a default 200 response', () => {
    const res = new ResponseBuilder().build()
    expect(res.status).toBe(200)
  })

  it('should set status', () => {
    const res = new ResponseBuilder().status(201).build()
    expect(res.status).toBe(201)
  })

  it('should set headers', () => {
    const res = new ResponseBuilder().header('X-Custom', 'hello').header('X-Another', 'world').build()
    expect(res.headers.get('X-Custom')).toBe('hello')
    expect(res.headers.get('X-Another')).toBe('world')
  })

  it('should build JSON response', async () => {
    const data = { name: 'Miia', version: 1 }
    const res = new ResponseBuilder().json(data).build()
    expect(res.headers.get('Content-Type')).toBe('application/json')
    expect(await res.json()).toEqual(data)
  })

  it('should build text response', async () => {
    const res = new ResponseBuilder().text('Hello ✓').build()
    expect(res.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
    expect(await res.text()).toBe('Hello ✓')
  })

  it('should build HTML response', async () => {
    const res = new ResponseBuilder().html('<h1>Hi</h1>').build()
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('<h1>Hi</h1>')
  })

  it('should build redirect response', () => {
    const res = new ResponseBuilder().redirect('/login').build()
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/login')
  })

  it('should build redirect with custom status', () => {
    const res = new ResponseBuilder().redirect('/new-url', 301).build()
    expect(res.status).toBe(301)
    expect(res.headers.get('Location')).toBe('/new-url')
  })

  it('should build stream response', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'))
        controller.close()
      },
    })
    const res = new ResponseBuilder().stream(stream).build()
    expect(await res.text()).toBe('chunk')
  })

  it('should support fluent chaining', async () => {
    const res = new ResponseBuilder().status(201).header('X-Request-Id', 'abc').json({ created: true })

    const response = res.build()
    expect(response.status).toBe(201)
    expect(response.headers.get('X-Request-Id')).toBe('abc')
    expect(await response.json()).toEqual({ created: true })
  })

  it('should expose getStatus and getHeaders', () => {
    const builder = new ResponseBuilder().status(404).header('X-Foo', 'bar')
    expect(builder.getStatus()).toBe(404)
    expect(builder.getHeaders().get('X-Foo')).toBe('bar')
  })

  it('getHeaders() marks the response modified and its headers as handed out', () => {
    const builder = new ResponseBuilder()
    builder.getHeaders().set('X-Custom', 'v')
    expect(builder._modified).toBe(true)
    expect(builder._rawHeaders).toBe(true)
  })

  it('headersOf() and the writes of the builder itself leave the headers unmarked', () => {
    const builder = new ResponseBuilder()
    expect(headersOf(builder)).toBeNull()
    expect(builder._modified).toBe(false)
    builder.status(201).header('X-A', '1').cookie('sid', 'abc').deleteCookie('old')
    builder.json({ a: 1 }).text('t').html('<p></p>').redirect('/next')
    builder.stream(new ReadableStream())
    expect(headersOf(builder)?.get('x-a')).toBe('1')
    expect(builder._rawHeaders).toBe(false)
  })

  it('header() rejects a value with a control character other than tab', () => {
    for (const char of UNWRITABLE) {
      expect(() => new ResponseBuilder().header('X-File', `a${char}b`)).toThrow(TypeError)
    }
  })

  it('redirect() rejects a location with a control character other than tab', () => {
    for (const char of UNWRITABLE) {
      expect(() => new ResponseBuilder().redirect(`/next${char}`)).toThrow(TypeError)
    }
  })

  it('cookie() rejects a serialized cookie with a control character other than tab', () => {
    for (const char of UNWRITABLE) {
      const expires = { getTime: () => 0, toUTCString: () => `x${char}` } as never
      expect(() => new ResponseBuilder().cookie('sid', 'abc', { expires })).toThrow(TypeError)
    }
  })

  it('a rejected header leaves the builder untouched', () => {
    const builder = new ResponseBuilder()
    expect(() => builder.header('X-File', 'a\x7fb')).toThrow(TypeError)
    expect(builder._modified).toBe(false)
    expect(builder.getHeaders().has('X-File')).toBe(false)
  })

  it('a rejected redirect leaves the status as it was', () => {
    const builder = new ResponseBuilder()
    expect(() => builder.redirect('/next\x01')).toThrow(TypeError)
    expect(builder.getStatus()).toBe(200)
    expect(builder.getHeaders().has('Location')).toBe(false)
  })

  it('keeps a tab and latin1 characters as given', () => {
    const builder = new ResponseBuilder().header('X-Name', 'a\tb café').redirect('/a\tb café')
    expect(builder.getHeaders().get('X-Name')).toBe('a\tb café')
    expect(builder.getHeaders().get('Location')).toBe('/a\tb café')
  })

  it('leaves trimming of edge whitespace to Headers', () => {
    const builder = new ResponseBuilder().header('X-Value', 'value\r\n')
    expect(builder.getHeaders().get('X-Value')).toBe('value')
  })

  it('stores a number passed as a header value as its string', () => {
    const builder = new ResponseBuilder().header('X-Count', 42 as never)
    expect(builder.getHeaders().get('X-Count')).toBe('42')
  })

  it('redirect() drops a body set before, with the headers that described it', async () => {
    const writes: ((builder: ResponseBuilder) => ResponseBuilder)[] = [
      (builder) => builder.json({ a: 1 }),
      (builder) => builder.text('plain'),
    ]
    for (const write of writes) {
      const res = write(new ResponseBuilder().header('Content-Encoding', 'gzip').header('X-Keep', '1'))
        .redirect('/next', 303)
        .build()
      expect(res.status).toBe(303)
      expect(res.headers.get('location')).toBe('/next')
      expect(res.headers.get('content-type')).toBeNull()
      expect(res.headers.get('content-encoding')).toBeNull()
      expect(res.headers.get('x-keep')).toBe('1')
      expect(await res.text()).toBe('')
    }
  })
})

describe('ResponseBuilder over a stream', () => {
  it('json(), text() and html() cancel the stream they replace', async () => {
    const replacements: [(builder: ResponseBuilder) => ResponseBuilder, string][] = [
      [(builder) => builder.json({ a: 1 }), '{"a":1}'],
      [(builder) => builder.text('plain'), 'plain'],
      [(builder) => builder.html('<p>page</p>'), '<p>page</p>'],
    ]
    for (const [replace, expected] of replacements) {
      const body = trackedBody('x')
      const builder = replace(new ResponseBuilder().stream(body.stream))
      expect(body.cancelled()).toBe(true)
      expect(await builder.build().text()).toBe(expected)
    }
  })

  it('a json() that throws leaves the stream as the body, not cancelled', async () => {
    const body = trackedBody('x')
    const builder = new ResponseBuilder().stream(body.stream)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => builder.json(circular)).toThrow(TypeError)
    expect(body.cancelled()).toBe(false)
    expect(await builder.build().text()).toBe('x')
  })

  it('stream() does not cancel the stream it replaces, which the new one may wrap', async () => {
    const first = trackedBody('a')
    const second = trackedBody('b')
    const builder = new ResponseBuilder().stream(first.stream).stream(second.stream)
    expect(first.cancelled()).toBe(false)
    expect(await builder.build().text()).toBe('b')

    const same = trackedBody('c')
    const twice = new ResponseBuilder().stream(same.stream).stream(same.stream)
    expect(same.cancelled()).toBe(false)
    expect(await twice.build().text()).toBe('c')
  })

  it('redirect() cancels the stream set before and drops it with its Content-Type', async () => {
    const body = trackedBody('x')
    const res = new ResponseBuilder()
      .header('Content-Type', 'text/event-stream')
      .stream(body.stream)
      .redirect('/next')
      .build()
    expect(body.cancelled()).toBe(true)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/next')
    expect(res.headers.get('content-type')).toBeNull()
    expect(await res.text()).toBe('')
  })
})

describe('headerValue', () => {
  it('returns a clean value as it is', () => {
    expect(headerValue('X-Name', 'plain value')).toBe('plain value')
  })

  it('throws for DEL, naming the header', () => {
    expect(() => headerValue('X-File', 'a\x7fb')).toThrow(
      new TypeError('Invalid character in the value of header "X-File"'),
    )
  })
})
