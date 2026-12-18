import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miia } from '@miiajs/core'
import { BUFFER_LIMIT, createFsSource } from '../src/fs-source.js'
import { createHandler } from '../src/handler.js'
import { serveStatic } from '../src/index.js'
import type { SourceBody, StaticSource } from '../src/source.js'
import { countingSource } from './counting-source.js'

const SMALL = '0123456789'.repeat(100)
const LARGE_SIZE = BUFFER_LIMIT + 1000
const large = Buffer.alloc(LARGE_SIZE, 0).map((_, i) => i % 251)

let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'miia-static-body-'))
  writeFileSync(join(root, 'small.bin'), SMALL)
  writeFileSync(join(root, 'large.bin'), large)
  writeFileSync(join(root, 'empty.bin'), '')
  writeFileSync(join(root, 'index.html'), '<title>spa</title>')
  mkdirSync(join(root, 'dir'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

async function bytesOf(body: SourceBody | null): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

async function absOf(source: StaticSource, rel: string): Promise<string> {
  return (await source.resolve(rel))!.abs
}

describe('fs source - Node and Deno', () => {
  const source = () => createFsSource(root, 'other')

  it('reads a small file whole', async () => {
    const fs = source()
    const body = await fs.body(await absOf(fs, 'small.bin'), SMALL.length, null, true)
    expect(body).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(body as Uint8Array)).toBe(SMALL)
  })

  it('streams a file above the buffer limit, and a range of any file', async () => {
    const fs = source()
    const whole = await fs.body(await absOf(fs, 'large.bin'), LARGE_SIZE, null, true)
    expect(whole).toBeInstanceOf(ReadableStream)
    expect(await bytesOf(whole)).toEqual(new Uint8Array(large))

    const part = await fs.body(await absOf(fs, 'small.bin'), SMALL.length, { start: 5, end: 14 }, true)
    expect(part).toBeInstanceOf(ReadableStream)
    expect(new TextDecoder().decode(await bytesOf(part))).toBe('5678901234')
  })

  it('gives null for a file that is gone, and the handler a 404', async () => {
    const fs = source()
    expect(await fs.body(join(root, 'nope.bin'), 10, null, true)).toBeNull()

    writeFileSync(join(root, 'brief.txt'), 'brief')
    const counting = countingSource(root, 'other')
    counting.beforeBody = (abs) => rmSync(abs)
    const app = new Miia({ logger: false })
    app.addRoute('GET', '/static/*', createHandler(counting))
    await app.init()
    try {
      const res = await app.fetch(new Request('http://localhost/static/brief.txt'))
      expect(res.status).toBe(404)
      expect(res.headers.get('etag')).toBeNull()
    } finally {
      await app.destroy()
    }
  })

  it('checks a regular file only', async () => {
    const fs = source()
    expect(await fs.check(await absOf(fs, 'small.bin'))).toMatchObject({ size: SMALL.length, isFile: true })
    expect(await fs.check(await absOf(fs, 'dir'))).toBeNull()
    expect(await fs.check(join(root, 'nope.bin'))).toBeNull()
    expect(await fs.check(join(root, 'small.bin', 'x'))).toBeNull()
  })

  it('reads the file only for a body that goes out', async () => {
    const counting = countingSource(root, 'other')
    const app = new Miia({ logger: false })
    app.addRoute('GET', '/static/*', createHandler(counting))
    await app.init()
    const get = (path: string, init?: RequestInit) => app.fetch(new Request(`http://localhost/static/${path}`, init))
    try {
      const head = await get('small.bin', { method: 'HEAD' })
      expect(head.headers.get('content-length')).toBe('1000')
      expect((await get('small.bin', { headers: { 'If-None-Match': head.headers.get('etag')! } })).status).toBe(304)
      expect((await get('small.bin', { headers: { Range: 'bytes=5000-' } })).status).toBe(416)
      expect((await get('empty.bin')).headers.get('content-length')).toBe('0')
      expect(counting.calls.body).toEqual([])

      const file = await get('small.bin')
      expect(file.headers.get('content-length')).toBe('1000')
      expect(await file.text()).toBe(SMALL)
      const part = await get('large.bin', { headers: { Range: 'bytes=10-19' } })
      expect(part.status).toBe(206)
      expect(part.headers.get('content-length')).toBe('10')
      expect(await part.bytes()).toEqual(new Uint8Array(large.subarray(10, 20)))
      const whole = await get('large.bin')
      expect(whole.headers.get('content-length')).toBe(String(LARGE_SIZE))
      expect(await whole.bytes()).toEqual(new Uint8Array(large))
      expect(counting.calls.body).toHaveLength(3)
    } finally {
      await app.destroy()
    }
  })
})

describe('fs source - Bun', () => {
  const source = () => createFsSource(root, 'bun')

  it('sends Bun.file, sliced for a range', async () => {
    const fs = source()
    const abs = await absOf(fs, 'small.bin')
    const whole = await fs.body(abs, SMALL.length, null, true)
    expect(whole).toBeInstanceOf(Blob)
    expect((whole as Blob).size).toBe(SMALL.length)
    const part = await fs.body(abs, SMALL.length, { start: 5, end: 14 }, true)
    expect(part).toBeInstanceOf(Blob)
    expect(await (part as Blob).text()).toBe('5678901234')
  })

  it('reads bytes or a node:fs stream for a body Bun must not slice', async () => {
    const fs = source()
    const small = await fs.body(await absOf(fs, 'small.bin'), SMALL.length, null, false)
    expect(small).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(small as Uint8Array)).toBe(SMALL)
    const whole = await fs.body(await absOf(fs, 'large.bin'), LARGE_SIZE, null, false)
    expect(whole).toBeInstanceOf(ReadableStream)
    expect(await bytesOf(whole)).toEqual(new Uint8Array(large))
    expect(await fs.body(join(root, 'nope.bin'), 10, null, false)).toBeNull()
  })

  it('sets Content-Length through app.fetch', async () => {
    const app = new Miia({ logger: false })
    serveStatic(app, '/static', root)
    await app.init()
    const get = (path: string, headers: Record<string, string> = {}) =>
      app.fetch(new Request(`http://localhost/static/${path}`, { headers }))
    try {
      const small = await get('small.bin')
      expect(small.headers.get('content-length')).toBe('1000')
      expect(await small.text()).toBe(SMALL)
      const whole = await get('large.bin')
      expect(whole.headers.get('content-length')).toBe(String(LARGE_SIZE))
      expect((await whole.bytes()).byteLength).toBe(LARGE_SIZE)
      const part = await get('large.bin', { Range: 'bytes=100-109' })
      expect(part.headers.get('content-length')).toBe('10')
      expect(await part.bytes()).toEqual(new Uint8Array(large.subarray(100, 110)))
    } finally {
      await app.destroy()
    }
  })
})

describe('Bun.serve - a Range the answer does not honour', () => {
  let app: Miia
  let server: ReturnType<typeof Bun.serve>

  beforeAll(async () => {
    app = new Miia({ logger: false })
    serveStatic(app, '/static', root, { fallback: 'index.html' })
    await app.init()
    server = Bun.serve({ port: 0, fetch: app.fetch })
  })

  afterAll(async () => {
    server.stop(true)
    await app.destroy()
  })

  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://localhost:${server.port}/static/${path}`, { headers })

  for (const [name, size] of [
    ['small.bin', SMALL.length],
    ['large.bin', LARGE_SIZE],
  ] as const) {
    it(`sends the whole ${name} when If-Range does not match`, async () => {
      const res = await get(name, { Range: 'bytes=0-9', 'If-Range': 'W/"deadbeef-0"' })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-range')).toBeNull()
      expect((await res.bytes()).byteLength).toBe(size)
    })

    it(`sends the whole ${name} for several ranges`, async () => {
      const res = await get(name, { Range: 'bytes=0-1,5-6' })
      expect(res.status).toBe(200)
      expect((await res.bytes()).byteLength).toBe(size)
    })

    it(`sends 206 with 10 bytes of ${name} for Bytes=0-9`, async () => {
      const res = await get(name, { Range: 'Bytes=0-9' })
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe(`bytes 0-9/${size}`)
      expect(res.headers.get('content-length')).toBe('10')
      expect((await res.bytes()).byteLength).toBe(10)
    })

    it(`sends the last 10 bytes of ${name}`, async () => {
      const res = await get(name, { Range: `bytes=${size - 10}-` })
      expect(res.status).toBe(206)
      const body = await res.bytes()
      expect(body.byteLength).toBe(10)
      if (name === 'large.bin') expect(body).toEqual(new Uint8Array(large.subarray(size - 10)))
      else expect(new TextDecoder().decode(body)).toBe('0123456789')
    })
  }

  it('sends the whole file when If-Range gives the date in another form', async () => {
    // Bun's server matches this date, serve-static matches the Last-Modified value as sent
    const first = await get('small.bin')
    await first.arrayBuffer()
    const date = new Date(first.headers.get('last-modified')!)
    const [, day, month, year, time] = date.toUTCString().split(' ')
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(date)
    const rfc850 = `${weekday}, ${day}-${month}-${year!.slice(2)} ${time} GMT`
    const res = await get('small.bin', { Range: 'bytes=0-9', 'If-Range': rfc850 })
    expect(res.status).toBe(200)
    expect((await res.bytes()).byteLength).toBe(SMALL.length)
  })

  it('sends the whole fallback page', async () => {
    const res = await get('about', { Accept: 'text/html', Range: 'bytes=0-3' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<title>spa</title>')
  })
})
