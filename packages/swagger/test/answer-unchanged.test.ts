import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RequestContext } from '@miiajs/core'
import { Controller, Get, Module } from '@miiajs/core'
import { TestApp } from '@miiajs/testing'
import { SwaggerModule } from '../src/index.js'

// The spec and the UI files as they went out before the replaced-answer rules: status, every header and the body.
// The snapshots were recorded with packages/core/src checked out from 5135af2 (`git show 5135af2:<file>` for
// app/app.ts, response.ts, middleware.ts and validation.ts, rebuilt, then `bun test --update-snapshots` on this file).
// A UI file's ETag, Last-Modified and Content-Length come from the installed swagger-ui-dist, so they are checked
// against the file itself and recorded as placeholders, and so is its body.

@Controller('/users')
class UserController {
  @Get('/')
  list(_ctx: RequestContext) {
    return []
  }
}

@Module({
  imports: [SwaggerModule.configure({ title: 'Test API', version: '1.0.0' })],
  controllers: [UserController],
})
class AppModule {}

const DIST = dirname(fileURLToPath(import.meta.resolve('swagger-ui-dist/package.json')))

async function answer(path: string, file?: string): Promise<unknown> {
  const app = await TestApp.create(AppModule).compile()
  const res = await app.request('GET', path)
  const body = await res.text()
  let headers = [...res.headers]
  let recorded: string = body
  if (file !== undefined) {
    const bytes = readFileSync(join(DIST, file), 'utf8')
    expect(body).toBe(bytes)
    expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength(bytes)))
    headers = headers.map(([name, value]) =>
      name === 'etag' || name === 'last-modified' || name === 'content-length'
        ? [name, `<${name} of ${file}>`]
        : [name, value],
    )
    recorded = `<${file}>`
  }
  await app.close()
  return { status: res.status, headers, body: recorded }
}

describe('swagger answers the rules leave as they were', () => {
  it('the spec', async () => {
    expect(await answer('/docs/json')).toMatchSnapshot()
  })

  it('swagger-initializer.js', async () => {
    expect(await answer('/docs/swagger-initializer.js')).toMatchSnapshot()
  })

  it('the UI index and stylesheet', async () => {
    expect(await answer('/docs/', 'index.html')).toMatchSnapshot()
    expect(await answer('/docs/swagger-ui.css', 'swagger-ui.css')).toMatchSnapshot()
  })
})
