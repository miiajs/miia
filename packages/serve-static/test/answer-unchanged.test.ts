import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cors, Miia } from '@miiajs/core'
import type { Middleware } from '@miiajs/core'
import { serveStatic } from '../src/index.js'

// Answers of serve-static the replaced-answer rules must leave exactly as they were: status, every header and the
// body. The snapshots were recorded with packages/core/src checked out from 5135af2 (`git show 5135af2:<file>` for
// app/app.ts, response.ts, middleware.ts and validation.ts, rebuilt, then `bun test --update-snapshots` on this file).
// The files get fixed times, so their ETag and Last-Modified are the same on every run.

const MTIME = new Date(Date.UTC(2020, 0, 1))

let base: string
let root: string

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'miia-static-unchanged-'))
  root = join(base, 'public')
  mkdirSync(root)
  mkdirSync(join(root, 'docs'))
  const files: [string, string][] = [
    ['app.js', 'console.log("identity")'],
    ['index.html', '<title>home</title>'],
    ['404.html', '<title>missing</title>'],
    [join('docs', 'index.html'), '<title>docs</title>'],
  ]
  for (const [name, content] of files) {
    writeFileSync(join(root, name), content)
    utimesSync(join(root, name), MTIME, MTIME)
  }
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

interface Answer {
  status: number
  headers: [string, string][]
  body: string
}

const session: Middleware = async (ctx, next) => {
  ctx.res.cookie('sid', 'abc', { httpOnly: true })
  await next()
}

async function answer(middleware: Middleware[], path: string, headers: Record<string, string> = {}): Promise<Answer> {
  const app = new Miia({ logger: false })
  if (middleware.length > 0) app.use(...middleware)
  serveStatic(app, '/s', root, { maxAge: 3600, fallback: 'index.html', notFound: '404.html' })
  await app.init()
  const res = await app.fetch(new Request(`http://localhost/s/${path}`, { headers }))
  const out = { status: res.status, headers: [...res.headers], body: await res.text() }
  await app.destroy()
  return out
}

const REQUESTS: [label: string, path: string, headers: Record<string, string>][] = [
  ['200', 'app.js', {}],
  ['206', 'app.js', { Range: 'bytes=0-6' }],
  ['304', 'app.js', { 'If-None-Match': 'W/"17-16f5e66e800"' }],
  ['416', 'app.js', { Range: 'bytes=999-' }],
  ['the trailing-slash redirect', 'docs', {}],
  ['the fallback page', 'about', { Accept: 'text/html' }],
  ['the notFound page', 'missing.js', {}],
]

describe('serve-static answers the rules leave as they were', () => {
  it('the 304 asks with the ETag the 200 sends', async () => {
    const etag = (await answer([], 'app.js')).headers.find(([name]) => name === 'etag')?.[1]
    expect(etag).toBe(REQUESTS[2]![2]['If-None-Match']!)
  })

  for (const [label, path, headers] of REQUESTS) {
    it(`${label}, no middleware`, async () => {
      expect(await answer([], path, headers)).toMatchSnapshot()
    })

    it(`${label}, cors() and a session cookie in front`, async () => {
      const front = [cors({ origin: 'http://o.test', credentials: true }), session]
      expect(await answer(front, path, { ...headers, Origin: 'http://o.test' })).toMatchSnapshot()
    })
  }
})
