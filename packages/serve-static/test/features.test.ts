import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miia, cors } from '@miiajs/core'
import type { Middleware } from '@miiajs/core'
import { createHandler } from '../src/handler.js'
import { type ServeStaticOptions, createStaticHandler } from '../src/index.js'
import { type CountingSource, countingSource, settle } from './counting-source.js'

let base: string
let root: string
let source: CountingSource
let app: Miia | null
let clock: number

const PAST = new Date(2020, 0, 1)

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'miia-static-features-'))
  root = join(base, 'public')
  mkdirSync(root)
  writeFileSync(join(root, 'index.html'), '<title>home</title>')
  writeFileSync(join(root, 'a.txt'), 'aaaaaaaaaa')
  writeFileSync(join(root, '404.html'), '<title>missing</title>')
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'docs', 'index.html'), '<title>docs</title>')
  source = countingSource(root)
  app = null
  clock = 0
})

afterEach(async () => {
  await app?.destroy()
  rmSync(base, { recursive: true, force: true })
})

async function mount(options: ServeStaticOptions = {}, ...middleware: Middleware[]): Promise<Miia> {
  const handler = createHandler(source, options, () => clock)
  app = new Miia({ logger: false })
  if (middleware.length > 0) app.use(...middleware)
  app.addRoute('GET', '/s/*', handler)
  await app.init()
  return app
}

async function get(path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> {
  return app!.fetch(new Request(`http://localhost/s/${path}`, { headers, method }))
}

function noStore(): Middleware {
  return async (ctx, next) => {
    ctx.res.header('Cache-Control', 'no-store')
    await next()
  }
}

describe('serve-static - extensions', () => {
  beforeEach(() => {
    writeFileSync(join(root, 'about.html'), '<title>about</title>')
  })

  for (const ext of ['html', '.html']) {
    it(`serves /about from about.html with ['${ext}']`, async () => {
      await mount({ extensions: [ext] })
      const res = await get('about')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toBe('<title>about</title>')
      expect(source.calls.resolve).toEqual(['about', 'about.html'])

      // Cached under its key: a hit checks about.html and resolves nothing
      expect((await get('about')).status).toBe(200)
      expect(source.calls.resolve).toEqual(['about', 'about.html'])
      expect(source.calls.check.at(-1)!.endsWith('about.html')).toBe(true)
    })
  }

  it('does not serve about.html for /about/', async () => {
    await mount({ extensions: ['html'] })
    expect((await get('about/')).status).toBe(404)
    expect(source.calls.resolve).toEqual(['about/index.html'])
  })

  it('tries the extensions in order, after the file itself', async () => {
    writeFileSync(join(root, 'page.htm'), 'htm')
    writeFileSync(join(root, 'both'), 'no extension')
    await mount({ extensions: ['html', 'htm'] })
    expect(await (await get('page')).text()).toBe('htm')
    expect(source.calls.resolve).toEqual(['page', 'page.html', 'page.htm'])
    expect(await (await get('both')).text()).toBe('no extension')
  })

  it('lets a directory with an index beat about.html', async () => {
    mkdirSync(join(root, 'about'))
    writeFileSync(join(root, 'about', 'index.html'), '<title>about dir</title>')
    await mount({ extensions: ['html'] })
    const res = await get('about')
    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe('/s/about/')
    expect(await (await get('about/')).text()).toBe('<title>about dir</title>')
  })

  it('falls back to about.html for a directory without an index', async () => {
    mkdirSync(join(root, 'about'))
    await mount({ extensions: ['html'] })
    expect(await (await get('about')).text()).toBe('<title>about</title>')
  })

  it('does not try a.b.html for /a.b', async () => {
    writeFileSync(join(root, 'a.b.html'), 'ab')
    await mount({ extensions: ['html'] })
    expect((await get('a.b')).status).toBe(404)
    expect(source.calls.resolve).toEqual(['a.b'])
  })

  it('keeps an extension candidate inside root', async () => {
    symlinkSync(join(base, 'outside.html'), join(root, 'out.html'))
    writeFileSync(join(base, 'outside.html'), 'outside')
    await mount({ extensions: ['html'] })
    expect((await get('out')).status).toBe(404)
  })

  it('refuses extensions that are not a list of names', () => {
    for (const extensions of ['html', ['html', ''], ['.'], ['a/b'], ['a\\b'], ['..html'], ['a.b'], [1], null]) {
      expect(() => createStaticHandler(root, { extensions } as unknown as ServeStaticOptions)).toThrow(TypeError)
    }
    expect(() => createStaticHandler(root, { extensions: ['html', '.htm'] })).not.toThrow()
    expect(() => createStaticHandler(root, { extensions: [] })).not.toThrow()
  })
})

describe('serve-static - redirect: false', () => {
  it('serves the index of a subdirectory without the trailing slash', async () => {
    await mount({ redirect: false })
    const res = await get('docs')
    expect(res.status).toBe(200)
    expect(res.headers.get('location')).toBeNull()
    expect(await res.text()).toBe('<title>docs</title>')
    expect(await (await get('docs/')).text()).toBe('<title>docs</title>')
  })

  it('serves the index of the mount root without the trailing slash, from the entry of the root', async () => {
    await mount({ redirect: false })
    const res = await app!.fetch(new Request('http://localhost/s'))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<title>home</title>')
    expect(await (await get('')).text()).toBe('<title>home</title>')
    expect(source.calls.resolve).toEqual(['index.html'])
  })

  it('answers 404 once the index is deleted, or the notFound page', async () => {
    await mount({ redirect: false })
    expect((await get('docs')).status).toBe(200)
    unlinkSync(join(root, 'docs', 'index.html'))
    expect((await get('docs')).status).toBe(404)

    writeFileSync(join(root, 'docs', 'index.html'), '<title>docs</title>')
    await app!.destroy()
    await mount({ redirect: false, notFound: '404.html' })
    expect((await get('docs')).status).toBe(200)
    unlinkSync(join(root, 'docs', 'index.html'))
    const res = await get('docs')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('<title>missing</title>')
  })
})

describe('serve-static - notFound', () => {
  it('answers a missing file with the page and status 404', async () => {
    await mount({ notFound: '404.html' })
    const res = await get('nope')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('content-length')).toBe('22')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    for (const name of ['etag', 'last-modified', 'accept-ranges', 'content-range', 'vary', 'content-encoding']) {
      expect([name, res.headers.get(name)]).toEqual([name, null])
    }
    expect(await res.text()).toBe('<title>missing</title>')
  })

  it("keeps a middleware's Cache-Control", async () => {
    await mount({ notFound: '404.html', maxAge: 3600, immutable: true, cacheControl: () => 'public' }, noStore())
    const res = await get('nope')
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('ignores conditional headers and Range', async () => {
    await mount({ notFound: '404.html' })
    const page = await get('404.html')
    expect(page.status).toBe(200)
    const etag = page.headers.get('etag')!
    const lastModified = page.headers.get('last-modified')!

    for (const headers of [
      { 'If-None-Match': etag } as Record<string, string>,
      { 'If-None-Match': '*' },
      { 'If-Modified-Since': lastModified },
      { Range: 'bytes=0-3' },
      { Range: 'bytes=9999-' },
    ]) {
      const res = await get('nope', headers)
      expect([headers, res.status]).toEqual([headers, 404])
      expect(res.headers.get('content-range')).toBeNull()
      expect(await res.text()).toBe('<title>missing</title>')
    }
  })

  it('answers HEAD without a body', async () => {
    await mount({ notFound: '404.html' })
    const res = await get('nope', {}, 'HEAD')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-length')).toBe('22')
    expect(await res.text()).toBe('')
  })

  it('answers the dotfile guard, a .. path and a mount root without an index with it', async () => {
    writeFileSync(join(root, '.env'), 'SECRET=1')
    await mount({ notFound: '404.html' })
    for (const path of ['.env', 'docs/.git/HEAD', 'a%2F..%2F..%2Fx']) {
      const res = await get(path)
      expect([path, res.status]).toEqual([path, 404])
      expect(await res.text()).toBe('<title>missing</title>')
    }
    await app!.destroy()

    await mount({ notFound: '404.html', index: false })
    const res = await get('')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('<title>missing</title>')
  })

  it('leaves a 400 for a malformed path', async () => {
    await mount({ notFound: '404.html' })
    const res = await get('%E0%A4%A')
    expect(res.status).toBe(400)
  })

  it('answers the usual JSON 404 when the page is missing', async () => {
    await mount({ notFound: 'missing.html' })
    const res = await get('nope')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect((await res.json()).message).toBe('Cannot GET /s/nope')
  })

  it('answers the usual JSON 404 when the page vanishes before it is read', async () => {
    source = countingSource(root, 'other')
    source.beforeBody = (abs) => {
      if (abs.endsWith('404.html')) rmSync(abs, { force: true })
    }
    await mount({ notFound: '404.html' })
    const res = await get('nope')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBeNull()
  })

  it('sends no variant of the page', async () => {
    writeFileSync(join(root, '404.html.br'), 'br page')
    utimesSync(join(root, '404.html'), PAST, PAST)
    await mount({ notFound: '404.html', precompressed: true })
    const res = await get('nope', { 'Accept-Encoding': 'br' })
    expect(res.status).toBe(404)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('vary')).toBeNull()
    expect(await res.text()).toBe('<title>missing</title>')
  })

  it('comes after the fallback', async () => {
    await mount({ notFound: '404.html', fallback: 'index.html' })
    const navigation = await get('about', { Accept: 'text/html' })
    expect(navigation.status).toBe(200)
    expect(await navigation.text()).toBe('<title>home</title>')

    const asset = await get('missing.png', { Accept: 'text/html' })
    expect(asset.status).toBe(404)
    expect(await asset.text()).toBe('<title>missing</title>')
    await app!.destroy()

    await mount({ notFound: '404.html', fallback: 'gone.html' })
    const noFallback = await get('about', { Accept: 'text/html' })
    expect(noFallback.status).toBe(404)
    expect(await noFallback.text()).toBe('<title>missing</title>')
  })

  it('is checked for dotfiles at startup, like fallback', () => {
    expect(() => createStaticHandler(root, { notFound: '.hidden/404.html' })).toThrow(/notFound .*dotfile/)
    expect(() => createStaticHandler(root, { notFound: 'errors/.404.html' })).toThrow(/dotfile/)
    expect(() => createStaticHandler(root, { notFound: '.well-known/404.html' })).not.toThrow()
    expect(() => createStaticHandler(root, { notFound: '.hidden/404.html', dotfiles: true })).not.toThrow()
  })
})

describe('serve-static - cacheControl and immutable', () => {
  it('calls cacheControl() with the path of the file served, once per entry', async () => {
    mkdirSync(join(root, '_nuxt'))
    writeFileSync(join(root, '_nuxt', 'app.js'), 'app')
    writeFileSync(join(root, 'about.html'), 'about')
    symlinkSync(join(root, 'a.txt'), join(root, 'link.txt'))
    const paths: string[] = []
    await mount({
      extensions: ['html'],
      cacheControl: (path) => {
        paths.push(path)
        return `x-${path}`
      },
    })
    for (const [url, path] of [
      ['_nuxt/app.js', '_nuxt/app.js'],
      ['docs/', 'docs/index.html'],
      ['', 'index.html'],
      ['about', 'about.html'],
      ['link.txt', 'link.txt'],
    ]) {
      const res = await get(url!)
      expect([url, res.headers.get('cache-control')]).toEqual([url, `x-${path}`])
    }
    await get('_nuxt/app.js')
    expect(paths).toEqual(['_nuxt/app.js', 'docs/index.html', 'index.html', 'about.html', 'link.txt'])

    // A redirect entry never asks
    expect((await get('docs')).status).toBe(301)
    expect(paths).toHaveLength(5)
  })

  it("replaces a middleware's Cache-Control with its string, on a 200 and its 304", async () => {
    await mount({ maxAge: 3600, immutable: true, cacheControl: () => 'public, max-age=60' }, noStore())
    const file = await get('a.txt')
    expect(file.headers.get('cache-control')).toBe('public, max-age=60')
    const notModified = await get('a.txt', { 'If-None-Match': file.headers.get('etag')! })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('cache-control')).toBe('public, max-age=60')
    const part = await get('a.txt', { Range: 'bytes=0-1' })
    expect(part.status).toBe(206)
    expect(part.headers.get('cache-control')).toBe('public, max-age=60')
  })

  it("with null sets nothing and leaves a middleware's", async () => {
    await mount({ maxAge: 3600, cacheControl: () => null })
    const file = await get('a.txt')
    expect(file.headers.get('cache-control')).toBeNull()
    const notModified = await get('a.txt', { 'If-None-Match': file.headers.get('etag')! })
    expect(notModified.headers.get('cache-control')).toBeNull()
    await app!.destroy()

    await mount({ maxAge: 3600, cacheControl: () => null }, noStore())
    expect((await get('a.txt')).headers.get('cache-control')).toBe('no-store')
  })

  it('does not apply to the fallback, a 416, a 301 or the notFound page', async () => {
    await mount({ fallback: 'index.html', notFound: '404.html', cacheControl: () => 'public, max-age=60' })
    const fallback = await get('about', { Accept: 'text/html' })
    expect(await fallback.text()).toBe('<title>home</title>')
    expect(fallback.headers.get('cache-control')).toBe('no-cache')
    const unsatisfiable = await get('a.txt', { Range: 'bytes=100-' })
    expect(unsatisfiable.status).toBe(416)
    expect(unsatisfiable.headers.get('cache-control')).toBe('max-age=0')
    const redirect = await get('docs')
    expect(redirect.status).toBe(301)
    expect(redirect.headers.get('cache-control')).toBe('max-age=0')
    const page = await get('missing.png')
    expect(page.status).toBe(404)
    expect(page.headers.get('cache-control')).toBe('no-cache')
  })

  it("answers 500 with none of the file's headers when it throws", async () => {
    await mount({
      cacheControl: () => {
        throw new Error('cache-control')
      },
    })
    const res = await get('a.txt')
    expect(res.status).toBe(500)
    for (const name of ['etag', 'last-modified', 'accept-ranges', 'cache-control', 'content-range']) {
      expect([name, res.headers.get(name)]).toEqual([name, null])
    }
    expect(res.headers.get('content-type')).toBe('application/json')
  })

  it('keeps the entry when it throws during a background re-resolve', async () => {
    let fail = false
    await mount({
      cacheControl: () => {
        if (fail) throw new Error('cache-control')
        return 'public, max-age=60'
      },
    })
    expect((await get('a.txt')).headers.get('cache-control')).toBe('public, max-age=60')
    fail = true
    clock = 10_000
    expect((await get('a.txt')).status).toBe(200)
    await settle(source)
    const res = await get('a.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
  })

  it('refuses a cacheControl that is not a function', () => {
    expect(() => createStaticHandler(root, { cacheControl: 'no-cache' } as unknown as ServeStaticOptions)).toThrow(
      TypeError,
    )
  })

  it('adds immutable to maxAge, on a 200 and its 304', async () => {
    await mount({ maxAge: 3600, immutable: true })
    const file = await get('a.txt')
    expect(file.headers.get('cache-control')).toBe('public, max-age=3600, immutable')
    const notModified = await get('a.txt', { 'If-None-Match': file.headers.get('etag')! })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('cache-control')).toBe('public, max-age=3600, immutable')
  })

  it('does nothing with immutable when maxAge is 0', async () => {
    await mount({ immutable: true })
    expect((await get('a.txt')).headers.get('cache-control')).toBe('max-age=0')
  })
})

describe('serve-static - precompressed', () => {
  const IDENTITY = 'console.log("identity")'

  beforeEach(() => {
    writeFileSync(join(root, 'app.js'), IDENTITY)
    writeFileSync(join(root, 'app.js.br'), 'br')
    writeFileSync(join(root, 'app.js.zst'), 'zstd')
    writeFileSync(join(root, 'app.js.gz'), 'gzip')
    utimesSync(join(root, 'app.js'), PAST, PAST)
  })

  async function encodingOf(acceptEncoding: string | null): Promise<string | null> {
    const res = await get('app.js', acceptEncoding === null ? {} : { 'Accept-Encoding': acceptEncoding })
    expect(res.status).toBe(200)
    const encoding = res.headers.get('content-encoding')
    expect(await res.text()).toBe(encoding ?? IDENTITY)
    return encoding
  }

  it('chooses br, then zstd, then gzip, whatever the q of each', async () => {
    await mount({ precompressed: true })
    expect(await encodingOf('gzip, deflate, br, zstd')).toBe('br')
    expect(await encodingOf('gzip;q=1, br;q=0.1')).toBe('br')
    expect(await encodingOf('gzip, zstd')).toBe('zstd')
    expect(await encodingOf('GZIP')).toBe('gzip')
    expect(await encodingOf('deflate')).toBeNull()
  })

  it('sends the headers of the variant', async () => {
    await mount({ precompressed: true })
    const res = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(res.headers.get('content-length')).toBe('2')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(res.headers.get('last-modified')).not.toBe(PAST.toUTCString())
    expect(res.headers.get('accept-ranges')).toBeNull()
    expect(await res.text()).toBe('br')
  })

  it('leaves out a coding with q=0', async () => {
    await mount({ precompressed: true })
    expect(await encodingOf('br;q=0, gzip')).toBe('gzip')
    expect(await encodingOf('br; q=0.000, zstd;q=0, gzip')).toBe('gzip')
    expect(await encodingOf('br;q=0, zstd;q=0, gzip;q=0')).toBeNull()
  })

  it('reads * as every coding not listed', async () => {
    await mount({ precompressed: true })
    expect(await encodingOf('*')).toBe('br')
    expect(await encodingOf('br;q=0, *')).toBe('zstd')
    expect(await encodingOf('*;q=0')).toBeNull()
    expect(await encodingOf('gzip, *;q=0')).toBe('gzip')
  })

  it('sends the file itself without Accept-Encoding, with Vary', async () => {
    await mount({ precompressed: true })
    expect(await encodingOf(null)).toBeNull()
    expect(await encodingOf('')).toBeNull()
    const res = await get('app.js')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
  })

  it('adds Vary to a 304 and a 416', async () => {
    await mount({ precompressed: true })
    const file = await get('app.js')
    const notModified = await get('app.js', { 'If-None-Match': file.headers.get('etag')! })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('vary')).toBe('Accept-Encoding')
    const unsatisfiable = await get('app.js', { Range: 'bytes=999-', 'Accept-Encoding': 'br' })
    expect(unsatisfiable.status).toBe(416)
    expect(unsatisfiable.headers.get('vary')).toBe('Accept-Encoding')
    expect(unsatisfiable.headers.get('content-encoding')).toBeNull()
  })

  it("appends to cors()'s Vary: Origin", async () => {
    await mount({ precompressed: true }, cors({ origin: 'http://o.test' }))
    const headers = { Origin: 'http://o.test', 'Accept-Encoding': 'br' }
    const res = await get('app.js', headers)
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding')
    const notModified = await get('app.js', { ...headers, 'If-None-Match': res.headers.get('etag')! })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('vary')).toBe('Origin, Accept-Encoding')
  })

  it('leaves a Vary that already lists Accept-Encoding or *', async () => {
    let vary = 'accept-encoding'
    await mount({ precompressed: true }, async (ctx, next) => {
      ctx.res.header('Vary', vary)
      await next()
    })
    expect((await get('app.js')).headers.get('vary')).toBe('accept-encoding')
    vary = '*'
    expect((await get('app.js')).headers.get('vary')).toBe('*')
    vary = 'Origin,Accept-Encoding'
    expect((await get('app.js')).headers.get('vary')).toBe('Origin,Accept-Encoding')
  })

  it('cuts a range from the file itself', async () => {
    await mount({ precompressed: true })
    const res = await get('app.js', { Range: 'bytes=0-6', 'Accept-Encoding': 'br' })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.text()).toBe('console')
  })

  it('sends the file itself when the variant accepted is missing', async () => {
    unlinkSync(join(root, 'app.js.br'))
    unlinkSync(join(root, 'app.js.zst'))
    await mount({ precompressed: true })
    expect(await encodingOf('br, zstd')).toBeNull()
    expect(await encodingOf('br, gzip')).toBe('gzip')
  })

  it('sends no Vary for a file without variants', async () => {
    await mount({ precompressed: true })
    const res = await get('a.txt', { 'Accept-Encoding': 'br' })
    expect(res.headers.get('vary')).toBeNull()
    expect(res.headers.get('content-encoding')).toBeNull()
  })

  it('sends the file itself when the variant is older, on a miss and on a hit', async () => {
    utimesSync(join(root, 'app.js.br'), new Date(2019, 0, 1), new Date(2019, 0, 1))
    await mount({ precompressed: true })
    expect(await encodingOf('br')).toBeNull()
    expect(await encodingOf('br')).toBeNull()
    expect(await encodingOf('br, gzip')).toBeNull()

    // A newer variant is seen at once by the stat of the request
    utimesSync(join(root, 'app.js.br'), new Date(), new Date())
    expect(await encodingOf('br')).toBe('br')
    // And so is a newer file
    utimesSync(join(root, 'app.js'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    expect(await encodingOf('br')).toBeNull()
  })

  it('checks the variant with the same round of stats as the file', async () => {
    await mount({ precompressed: true })
    await encodingOf('br')
    expect(source.calls.check).toEqual([])
    await encodingOf('br')
    expect(source.calls.check).toHaveLength(2)
    expect(source.calls.check[0]!.endsWith('app.js')).toBe(true)
    expect(source.calls.check[1]!.endsWith('app.js.br')).toBe(true)
    // No variant accepted: one stat
    await encodingOf(null)
    expect(source.calls.check).toHaveLength(3)
  })

  it('sends the file itself when the variant is deleted after it was cached', async () => {
    await mount({ precompressed: true })
    expect(await encodingOf('br')).toBe('br')
    unlinkSync(join(root, 'app.js.br'))
    expect(await encodingOf('br')).toBeNull()
    const res = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
  })

  it('sends the file itself when the variant vanishes between its stat and the read', async () => {
    source = countingSource(root, 'other')
    let vanish = false
    source.beforeBody = (abs) => {
      if (vanish && abs.endsWith('.br')) rmSync(abs, { force: true })
    }
    await mount({ precompressed: true })
    expect(await encodingOf('br')).toBe('br')
    vanish = true
    const res = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(res.headers.get('content-length')).toBe(String(IDENTITY.length))
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.text()).toBe(IDENTITY)
    expect(source.calls.body.map((abs) => abs.split('/').at(-1))).toEqual(['app.js.br', 'app.js.br', 'app.js'])
  })

  it('gives each variant its own ETag and 304', async () => {
    await mount({ precompressed: true })
    const identity = await get('app.js')
    const br = await get('app.js', { 'Accept-Encoding': 'br' })
    const gzip = await get('app.js', { 'Accept-Encoding': 'gzip' })
    const identityTag = identity.headers.get('etag')!
    const brTag = br.headers.get('etag')!
    expect(new Set([identityTag, brTag, gzip.headers.get('etag')]).size).toBe(3)
    expect(brTag.endsWith('-br"')).toBe(true)

    const brNotModified = await get('app.js', { 'Accept-Encoding': 'br', 'If-None-Match': brTag })
    expect(brNotModified.status).toBe(304)
    expect(brNotModified.headers.get('etag')).toBe(brTag)
    expect(brNotModified.headers.get('vary')).toBe('Accept-Encoding')

    const identityNotModified = await get('app.js', { 'If-None-Match': identityTag })
    expect(identityNotModified.status).toBe(304)
    expect(identityNotModified.headers.get('etag')).toBe(identityTag)

    // The tag of another representation does not match
    const mismatch = await get('app.js', { 'Accept-Encoding': 'br', 'If-None-Match': identityTag })
    expect(mismatch.status).toBe(200)
    expect(await mismatch.text()).toBe('br')

    // A changed variant gets a new tag at once
    writeFileSync(join(root, 'app.js.br'), 'br, rebuilt')
    const rebuilt = await get('app.js', { 'Accept-Encoding': 'br', 'If-None-Match': brTag })
    expect(rebuilt.status).toBe(200)
    expect(rebuilt.headers.get('etag')).not.toBe(brTag)
    expect(await rebuilt.text()).toBe('br, rebuilt')
  })

  it('answers HEAD with the headers of its GET', async () => {
    await mount({ precompressed: true })
    const res = await get('app.js', { 'Accept-Encoding': 'br' }, 'HEAD')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('content-length')).toBe('2')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.text()).toBe('')
    expect(source.calls.body).toEqual([])
  })

  it('keeps a Content-Encoding a middleware set on the file itself, replaces it on a variant', async () => {
    await mount({ precompressed: true }, async (ctx, next) => {
      ctx.res.header('Content-Encoding', 'gzip')
      await next()
    })
    expect((await get('app.js')).headers.get('content-encoding')).toBe('gzip')
    const br = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(br.headers.get('content-encoding')).toBe('br')
    expect(await br.text()).toBe('br')
  })

  it('sends a variant of the fallback page', async () => {
    writeFileSync(join(root, 'index.html.br'), 'br home')
    utimesSync(join(root, 'index.html'), PAST, PAST)
    await mount({ precompressed: true, fallback: 'index.html' })
    const res = await get('about', { Accept: 'text/html', 'Accept-Encoding': 'br' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-cache')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(res.headers.get('accept-ranges')).toBeNull()
    expect(await res.text()).toBe('br home')
    const plain = await get('about', { Accept: 'text/html' })
    expect(await plain.text()).toBe('<title>home</title>')
    expect(plain.headers.get('vary')).toBe('Accept-Encoding')
  })

  it('does not use a variant that links outside root', async () => {
    writeFileSync(join(base, 'outside.br'), 'outside')
    unlinkSync(join(root, 'app.js.br'))
    symlinkSync(join(base, 'outside.br'), join(root, 'app.js.br'))
    await mount({ precompressed: true })
    expect(await encodingOf('br')).toBeNull()
  })

  it('works with cache: false', async () => {
    await mount({ precompressed: true, cache: false })
    expect(await encodingOf('br')).toBe('br')
    expect(await encodingOf(null)).toBeNull()
    utimesSync(join(root, 'app.js.br'), new Date(2019, 0, 1), new Date(2019, 0, 1))
    expect(await encodingOf('br')).toBeNull()
  })

  it('looks for no variant when off', async () => {
    await mount()
    expect(await encodingOf('br')).toBeNull()
    expect((await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('vary')).toBeNull()
    expect(source.calls.resolve).toEqual(['app.js'])
  })
})

describe('serve-static - background re-resolve of candidates and variants', () => {
  it('picks up a new directory next to a cached about.html', async () => {
    writeFileSync(join(root, 'about.html'), '<title>about</title>')
    await mount({ extensions: ['html'] })
    expect(await (await get('about')).text()).toBe('<title>about</title>')

    mkdirSync(join(root, 'about'))
    writeFileSync(join(root, 'about', 'index.html'), '<title>about dir</title>')
    clock = 10_000
    expect(await (await get('about')).text()).toBe('<title>about</title>')
    await settle(source)
    expect((await get('about')).status).toBe(301)
  })

  it('picks up a new variant', async () => {
    writeFileSync(join(root, 'app.js'), 'identity')
    utimesSync(join(root, 'app.js'), PAST, PAST)
    await mount({ precompressed: true })
    const first = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(first.headers.get('content-encoding')).toBeNull()
    expect(first.headers.get('vary')).toBeNull()

    writeFileSync(join(root, 'app.js.br'), 'br')
    clock = 10_000
    expect((await get('app.js', { 'Accept-Encoding': 'br' })).headers.get('content-encoding')).toBeNull()
    await settle(source)
    const res = await get('app.js', { 'Accept-Encoding': 'br' })
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.text()).toBe('br')
  })
})
