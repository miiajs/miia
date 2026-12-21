import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miia } from '@miiajs/core'
import { BUFFER_LIMIT } from '../src/fs-source.js'
import { createHandler } from '../src/handler.js'
import type { ServeStaticOptions } from '../src/index.js'
import { type CountingSource, countingSource } from './counting-source.js'

// A getMimeType() or cacheControl() value with a control character makes the header write throw after the body is
// open. A node:fs stream left behind holds its file descriptor until the process runs out of them.

const LARGE = BUFFER_LIMIT + 1000
const BAD_POLICY: ServeStaticOptions = { cacheControl: () => 'public,\nmax-age=1' }
const BAD_TYPE: ServeStaticOptions = { getMimeType: () => 'application/octet-stream\u0001' }

let root: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'miia-static-header-failure-'))
  writeFileSync(join(root, 'large.bin'), Buffer.alloc(LARGE, 97))
  writeFileSync(join(root, 'large.bin.br'), Buffer.alloc(LARGE, 98))
  writeFileSync(join(root, 'small.bin'), 'small')
  writeFileSync(join(root, 'page.html'), Buffer.alloc(LARGE, 99))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

let app: Miia | null = null

afterEach(async () => {
  await app?.destroy()
  app = null
})

async function mount(source: CountingSource, options: ServeStaticOptions): Promise<void> {
  app = new Miia({ logger: false })
  app.addRoute('GET', '/s/*', createHandler(source, options))
  await app.init()
}

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const res = await app!.fetch(new Request(`http://localhost/s/${path}`, { headers }))
  await res.arrayBuffer()
  // A cancel() lands in the stream's own cancel algorithm, which may run after the response is built
  await new Promise((resolve) => setTimeout(resolve, 0))
  return res
}

async function failures(path: string, headers: Record<string, string> = {}, times = 1): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < times; i++) statuses.push((await get(path, headers)).status)
  return statuses
}

describe('serve-static: a header that throws once the body is open - Node and Deno', () => {
  it('a file above the buffer limit: every one of 50 streams is cancelled', async () => {
    const source = countingSource(root, 'other')
    await mount(source, BAD_POLICY)
    expect(await failures('large.bin', {}, 50)).toEqual(Array(50).fill(500))
    expect(source.streams).toEqual({ opened: 50, cancelled: 50 })
  })

  it('a getMimeType() value with a control character', async () => {
    const source = countingSource(root, 'other')
    await mount(source, BAD_TYPE)
    expect(await failures('large.bin')).toEqual([500])
    expect(source.streams).toEqual({ opened: 1, cancelled: 1 })
  })

  it('a range (206), of a large file and of a small one', async () => {
    const source = countingSource(root, 'other')
    await mount(source, BAD_POLICY)
    expect(await failures('large.bin', { Range: 'bytes=0-99' })).toEqual([500])
    expect(await failures('small.bin', { Range: 'bytes=0-1' })).toEqual([500])
    expect(source.streams).toEqual({ opened: 2, cancelled: 2 })
  })

  it('a precompressed variant, the fallback page and the notFound page above the buffer limit', async () => {
    const source = countingSource(root, 'other')
    await mount(source, { ...BAD_TYPE, precompressed: true, fallback: 'page.html', notFound: 'page.html' })
    expect(await failures('large.bin', { 'Accept-Encoding': 'br' })).toEqual([500])
    expect(await failures('about', { Accept: 'text/html' })).toEqual([500])
    expect(await failures('missing.js')).toEqual([500])
    expect(source.streams).toEqual({ opened: 3, cancelled: 3 })
  })

  it('a small file read whole: 500, no stream to leave open', async () => {
    const source = countingSource(root, 'other')
    await mount(source, BAD_POLICY)
    expect(await failures('small.bin', {}, 3)).toEqual([500, 500, 500])
    expect(source.calls.body).toHaveLength(3)
    expect(source.streams).toEqual({ opened: 0, cancelled: 0 })
  })

  it('a stream whose headers are written is sent, not cancelled', async () => {
    const source = countingSource(root, 'other')
    await mount(source, {})
    const res = await app!.fetch(new Request('http://localhost/s/large.bin'))
    expect(res.status).toBe(200)
    expect((await res.arrayBuffer()).byteLength).toBe(LARGE)
    expect(source.streams).toEqual({ opened: 1, cancelled: 0 })
  })
})

describe('serve-static: a header that throws once the body is open - Bun', () => {
  it('a node:fs stream for a Range the answer does not honour is cancelled', async () => {
    const source = countingSource(root, 'bun')
    await mount(source, BAD_POLICY)
    const headers = { Range: 'bytes=0-9', 'If-Range': 'W/"deadbeef-0"' }
    expect(await failures('large.bin', headers, 5)).toEqual(Array(5).fill(500))
    expect(source.streams).toEqual({ opened: 5, cancelled: 5 })
  })

  it('the same for the fallback page under a Range it ignores', async () => {
    const source = countingSource(root, 'bun')
    await mount(source, { ...BAD_TYPE, fallback: 'page.html' })
    expect(await failures('about', { Accept: 'text/html', Range: 'bytes=0-9' })).toEqual([500])
    expect(source.streams).toEqual({ opened: 1, cancelled: 1 })
  })

  it('Bun.file: the file, a range, a variant, the fallback and the notFound page - 500, no stream', async () => {
    const source = countingSource(root, 'bun')
    await mount(source, { ...BAD_TYPE, precompressed: true, fallback: 'page.html', notFound: 'page.html' })
    expect(await failures('large.bin')).toEqual([500])
    expect(await failures('large.bin', { Range: 'bytes=0-9' })).toEqual([500])
    expect(await failures('large.bin', { 'Accept-Encoding': 'br' })).toEqual([500])
    expect(await failures('about', { Accept: 'text/html' })).toEqual([500])
    expect(await failures('missing.js')).toEqual([500])
    expect(source.calls.body).toHaveLength(5)
    expect(source.streams).toEqual({ opened: 0, cancelled: 0 })
  })

  it('a small file read whole for a Range the answer does not honour: 500, no stream', async () => {
    const source = countingSource(root, 'bun')
    await mount(source, BAD_POLICY)
    expect(await failures('small.bin', { Range: 'bytes=0-1', 'If-Range': 'W/"deadbeef-0"' })).toEqual([500])
    expect(source.calls.body).toHaveLength(1)
    expect(source.streams).toEqual({ opened: 0, cancelled: 0 })
  })
})
