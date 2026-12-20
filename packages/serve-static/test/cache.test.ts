import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miia } from '@miiajs/core'
import { createHandler } from '../src/handler.js'
import { type ServeStaticOptions, createStaticHandler } from '../src/index.js'
import { type CountingSource, countingSource, settle } from './counting-source.js'

let root: string
let source: CountingSource
let app: Miia | null
let clock: number

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'miia-static-cache-'))
  writeFileSync(join(root, 'a.txt'), 'aaaaaaaaaa')
  writeFileSync(join(root, 'b.txt'), 'bbbbbbbbbb')
  writeFileSync(join(root, 'c.txt'), 'cccccccccc')
  writeFileSync(join(root, 'index.html'), '<title>home</title>')
  source = countingSource(root)
  app = null
  clock = 0
})

afterEach(async () => {
  await app?.destroy()
  rmSync(root, { recursive: true, force: true })
})

async function mount(options: ServeStaticOptions = {}): Promise<Miia> {
  const handler = createHandler(source, options, () => clock)
  app = new Miia({ logger: false })
  app.addRoute('GET', '/s/*', handler)
  await app.init()
  return app
}

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return app!.fetch(new Request(`http://localhost/s/${path}`, { headers }))
}

describe('serve-static cache - lookups', () => {
  it('resolves a path once for concurrent first requests', async () => {
    await mount()
    const answers = await Promise.all([get('a.txt'), get('a.txt'), get('a.txt')])
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200])
    expect(await Promise.all(answers.map((res) => res.text()))).toEqual(['aaaaaaaaaa', 'aaaaaaaaaa', 'aaaaaaaaaa'])
    expect(source.calls.resolve).toEqual(['a.txt'])
  })

  it('answers a hit with one check and no resolve', async () => {
    await mount()
    await get('a.txt')
    expect(source.calls.check).toHaveLength(0)
    const res = await get('a.txt')
    expect(await res.text()).toBe('aaaaaaaaaa')
    expect(source.calls.resolve).toEqual(['a.txt'])
    expect(source.calls.check).toHaveLength(1)
    expect(source.calls.check[0]!.endsWith('a.txt')).toBe(true)
  })

  it('sees a changed file at once: new size, or the same size with a new mtime', async () => {
    await mount()
    const first = await get('a.txt')
    await first.text()

    writeFileSync(join(root, 'a.txt'), 'a longer body')
    const longer = await get('a.txt')
    expect(longer.headers.get('content-length')).toBe('13')
    expect(await longer.text()).toBe('a longer body')
    expect(longer.headers.get('etag')).not.toBe(first.headers.get('etag'))

    utimesSync(join(root, 'a.txt'), new Date(2001, 0, 1), new Date(2001, 0, 1))
    const touched = await get('a.txt')
    expect(touched.headers.get('etag')).not.toBe(longer.headers.get('etag'))
    expect(touched.headers.get('last-modified')).toBe(new Date(2001, 0, 1).toUTCString())
    expect(source.calls.resolve).toEqual(['a.txt'])
  })

  it('answers 404 at once for a deleted file', async () => {
    await mount()
    expect((await get('a.txt')).status).toBe(200)
    unlinkSync(join(root, 'a.txt'))
    expect((await get('a.txt')).status).toBe(404)
  })

  it('does not serve a file replaced by a directory', async () => {
    await mount()
    expect((await get('a.txt')).status).toBe(200)
    unlinkSync(join(root, 'a.txt'))
    mkdirSync(join(root, 'a.txt'))
    expect((await get('a.txt')).status).toBe(404)
  })

  it('does not follow a symlink that replaced a cached file', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'miia-static-outside-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'secret')
      writeFileSync(join(root, 'two.txt'), 'two')
      await mount({ cache: { ttl: Number.POSITIVE_INFINITY } })
      expect(await (await get('a.txt')).text()).toBe('aaaaaaaaaa')
      expect(await (await get('b.txt')).text()).toBe('bbbbbbbbbb')

      unlinkSync(join(root, 'a.txt'))
      symlinkSync(join(outside, 'secret.txt'), join(root, 'a.txt'))
      expect((await get('a.txt')).status).toBe(404)

      // One that stays inside root is looked up again and served
      unlinkSync(join(root, 'b.txt'))
      symlinkSync(join(root, 'two.txt'), join(root, 'b.txt'))
      expect(await (await get('b.txt')).text()).toBe('two')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('serves a new file at once after a 404', async () => {
    await mount()
    expect((await get('new.txt')).status).toBe(404)
    writeFileSync(join(root, 'new.txt'), 'new')
    const res = await get('new.txt')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('new')
  })

  it('keeps one entry for //a, a and a/../a', async () => {
    await mount()
    for (const path of ['%2Fa.txt', 'a.txt', 'a.txt%2F..%2Fa.txt']) {
      const res = await get(path)
      expect([path, res.status]).toEqual([path, 200])
    }
    expect(source.calls.resolve).toEqual(['a.txt'])
    expect(source.calls.check).toHaveLength(2)
  })

  it("reads '' and a/.. as the mount root", async () => {
    await mount()
    const root = await get('')
    expect(await root.text()).toBe('<title>home</title>')
    const up = await get('a%2F..%2F')
    expect(await up.text()).toBe('<title>home</title>')
    expect(source.calls.resolve).toEqual(['index.html'])
    const redirect = await get('a%2F..')
    expect(redirect.status).toBe(301)
  })

  it('serves a file named ..foo with dotfiles on', async () => {
    writeFileSync(join(root, '..foo'), 'dots')
    await mount({ dotfiles: true })
    const res = await get('..foo')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('dots')
    expect((await get('..%2Fa.txt')).status).toBe(404)
  })

  it('evicts the oldest entry past maxEntries, a hit does not reorder', async () => {
    await mount({ cache: { maxEntries: 2 } })
    await get('a.txt')
    await get('b.txt')
    await get('a.txt')
    await get('c.txt')
    expect(source.calls.resolve).toEqual(['a.txt', 'b.txt', 'c.txt'])
    // A hit does not reorder: a.txt, inserted first, went first
    await get('b.txt')
    await get('c.txt')
    expect(source.calls.resolve).toEqual(['a.txt', 'b.txt', 'c.txt'])
    await get('a.txt')
    expect(source.calls.resolve).toEqual(['a.txt', 'b.txt', 'c.txt', 'a.txt'])
  })

  it('with cache: false resolves every request and never checks', async () => {
    await mount({ cache: false })
    await get('a.txt')
    await get('a.txt')
    expect(source.calls.resolve).toEqual(['a.txt', 'a.txt'])
    expect(source.calls.check).toEqual([])
  })
})

describe('serve-static cache - background re-resolve', () => {
  it('starts after ttl and picks up a symlink pointed elsewhere', async () => {
    writeFileSync(join(root, 'one.txt'), 'one')
    writeFileSync(join(root, 'two.txt'), 'two')
    symlinkSync(join(root, 'one.txt'), join(root, 'link.txt'))
    await mount()
    expect(await (await get('link.txt')).text()).toBe('one')

    unlinkSync(join(root, 'link.txt'))
    symlinkSync(join(root, 'two.txt'), join(root, 'link.txt'))
    clock = 9_999
    expect(await (await get('link.txt')).text()).toBe('one')
    expect(source.calls.resolve).toEqual(['link.txt'])

    clock = 10_000
    expect(await (await get('link.txt')).text()).toBe('one')
    expect(source.calls.resolve).toEqual(['link.txt', 'link.txt'])
    await settle(source)
    expect(await (await get('link.txt')).text()).toBe('two')
  })

  it('never starts with ttl: Infinity', async () => {
    await mount({ cache: { ttl: Number.POSITIVE_INFINITY } })
    await get('a.txt')
    clock = 1e12
    await get('a.txt')
    await settle(source)
    expect(source.calls.resolve).toEqual(['a.txt'])
  })

  it('keeps the entry when getMimeType() throws during it', async () => {
    let fail = false
    await mount({
      getMimeType: () => {
        if (fail) throw new Error('mime')
        return 'text/x-a'
      },
    })
    expect((await get('a.txt')).headers.get('content-type')).toBe('text/x-a; charset=utf-8')

    fail = true
    clock = 50_000
    expect((await get('a.txt')).status).toBe(200)
    await settle(source)
    const res = await get('a.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/x-a; charset=utf-8')
    // Tried again only after another ttl
    expect(source.calls.resolve).toEqual(['a.txt', 'a.txt'])
  })

  it('does not overwrite a newer entry', async () => {
    let n = 0
    writeFileSync(join(root, 'one.txt'), 'one')
    symlinkSync(join(root, 'one.txt'), join(root, 'link.txt'))
    await mount({ getMimeType: () => `x/${++n}` })
    expect((await get('link.txt')).headers.get('content-type')).toBe('x/1')

    clock = 20_000
    const release = source.holdNextResolve()
    expect((await get('link.txt')).headers.get('content-type')).toBe('x/1')

    // The entry goes and a new one, with another target, takes its key while the re-resolve waits
    unlinkSync(join(root, 'one.txt'))
    expect((await get('link.txt')).status).toBe(404)
    writeFileSync(join(root, 'two.txt'), 'two')
    unlinkSync(join(root, 'link.txt'))
    symlinkSync(join(root, 'two.txt'), join(root, 'link.txt'))
    const newer = await get('link.txt')
    expect(newer.headers.get('content-type')).toBe('x/2')
    expect(await newer.text()).toBe('two')

    release()
    await settle(source)
    expect(n).toBe(3)
    expect((await get('link.txt')).headers.get('content-type')).toBe('x/2')
  })

  it('deletes the entry when it finds nothing', async () => {
    writeFileSync(join(root, 'one.txt'), 'one')
    symlinkSync(join(root, 'one.txt'), join(root, 'link.txt'))
    await mount()
    expect((await get('link.txt')).status).toBe(200)

    // The target stays, so check() alone keeps answering
    unlinkSync(join(root, 'link.txt'))
    expect((await get('link.txt')).status).toBe(200)
    clock = 10_000
    expect((await get('link.txt')).status).toBe(200)
    await settle(source)
    expect((await get('link.txt')).status).toBe(404)
  })
})

describe('serve-static cache - contents in memory', () => {
  it('keeps small files in memory and answers 200 and 206 from there', async () => {
    await mount({ cache: { memoryFileSize: 100 } })
    expect(await (await get('a.txt')).text()).toBe('aaaaaaaaaa')
    expect(source.calls.body).toHaveLength(1)

    const again = await get('a.txt')
    expect(again.headers.get('content-length')).toBe('10')
    expect(await again.text()).toBe('aaaaaaaaaa')

    writeFileSync(join(root, 'a.txt'), '0123456789')
    const part = await get('a.txt', { Range: 'bytes=2-4' })
    expect(part.status).toBe(206)
    expect(source.calls.body).toHaveLength(2)
    expect(await part.text()).toBe('234')

    expect(await (await get('a.txt')).text()).toBe('0123456789')
    const memoryPart = await get('a.txt', { Range: 'bytes=7-' })
    expect(memoryPart.status).toBe(206)
    expect(memoryPart.headers.get('content-length')).toBe('3')
    expect(memoryPart.headers.get('content-range')).toBe('bytes 7-9/10')
    expect(await memoryPart.text()).toBe('789')
    expect(source.calls.body).toHaveLength(3)
  })

  it('stays within memoryBudget and frees an evicted entry', async () => {
    await mount({ cache: { memoryFileSize: 100, memoryBudget: 15, maxEntries: 2 } })
    await (await get('a.txt')).text()
    await (await get('a.txt')).text()
    expect(source.calls.body).toHaveLength(1)

    // No room for b.txt next to a.txt
    await (await get('b.txt')).text()
    expect(await (await get('b.txt')).text()).toBe('bbbbbbbbbb')
    expect(source.calls.body).toHaveLength(3)

    // c.txt evicts a.txt, and takes its room
    await (await get('c.txt')).text()
    expect(await (await get('c.txt')).text()).toBe('cccccccccc')
    expect(source.calls.body).toHaveLength(4)
  })

  it('keeps nothing for a file above memoryFileSize', async () => {
    await mount({ cache: { memoryFileSize: 5 } })
    await (await get('a.txt')).text()
    await (await get('a.txt')).text()
    expect(source.calls.body).toHaveLength(2)
  })
})

describe('serve-static cache - options', () => {
  it('refuses a ttl of 0, below 0 or NaN, and points to cache: false', () => {
    for (const ttl of [0, -1, Number.NaN]) {
      expect(() => createStaticHandler(root, { cache: { ttl } })).toThrow(TypeError)
      expect(() => createStaticHandler(root, { cache: { ttl } })).toThrow(/use cache: false/)
    }
    expect(() => createStaticHandler(root, { cache: { ttl: Number.POSITIVE_INFINITY } })).not.toThrow()
  })

  it('refuses a maxEntries that is not a positive integer', () => {
    for (const maxEntries of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createStaticHandler(root, { cache: { maxEntries } })).toThrow(TypeError)
    }
  })

  it('refuses a memoryFileSize or memoryBudget below 0 or not finite', () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createStaticHandler(root, { cache: { memoryFileSize: value } })).toThrow(TypeError)
      expect(() => createStaticHandler(root, { cache: { memoryBudget: value } })).toThrow(TypeError)
    }
    expect(() => createStaticHandler(root, { cache: { memoryFileSize: 0, memoryBudget: 0 } })).not.toThrow()
  })
})
