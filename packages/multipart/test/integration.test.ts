import { describe, expect, it } from 'bun:test'
import {
  BODY_READERS,
  BodyLimit,
  Controller,
  getMeta,
  METHOD_MW,
  Miia,
  Module,
  PayloadTooLargeException,
  Post,
  Use,
} from '@miiajs/core'
import type { BodyReader, Constructor, ZodLike, ZodLikeIssue } from '@miiajs/core'
import { Multipart } from '../src/index.js'
import type { MultipartContext } from '../src/index.js'
import { buildBody, chunkedRequest, serialize } from './helpers.js'

const decoder = new TextDecoder()

function bootstrap(...controllers: Constructor[]): Miia {
  @Module({ controllers })
  class TestModule {}

  return new Miia({ logger: false }).register(TestModule)
}

/** Posts a runtime-serialized form. Constructed Requests carry no Content-Length, so we set it. */
async function postForm(app: Miia, path: string, form: FormData): Promise<Response> {
  const { contentType, body } = await serialize(form)
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': contentType, 'content-length': String(body.byteLength) },
      body: body as Uint8Array<ArrayBuffer>,
    }),
  )
}

describe('@Multipart - ctx.parts', () => {
  it('streams fields and files to the handler', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/stream')
      @Multipart()
      async stream(ctx: MultipartContext) {
        const seen: string[] = []
        for await (const part of ctx.parts) {
          if (part.type === 'field') seen.push(`field:${part.name}=${part.value}`)
          else seen.push(`file:${part.name}:${part.filename}:${decoder.decode(await part.bytes())}`)
        }
        return { seen }
      }
    }

    const form = new FormData()
    form.append('title', 'hello')
    form.append('doc', new File(['payload'], 'a.txt', { type: 'text/plain' }))

    const res = await postForm(bootstrap(Ctrl), '/upload/stream', form)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ seen: ['field:title=hello', 'file:doc:a.txt:payload'] })
  })

  it('discards what the handler left unread', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/first')
      @Multipart()
      async first(ctx: MultipartContext) {
        for await (const part of ctx.parts) {
          if (part.type === 'field') return { first: part.value }
        }
        return { first: null }
      }

      @Post('/ignored')
      @Multipart()
      ignored() {
        return { ok: true }
      }
    }

    const app = bootstrap(Ctrl)
    const form = (): FormData => {
      const data = new FormData()
      data.append('title', 'hello')
      data.append('doc', new File(['payload'], 'a.txt', { type: 'text/plain' }))
      return data
    }

    const partial = await postForm(app, '/upload/first', form())
    expect(partial.status).toBe(200)
    expect(await partial.json()).toEqual({ first: 'hello' })

    const untouched = await postForm(app, '/upload/ignored', form())
    expect(untouched.status).toBe(200)
    expect(await untouched.json()).toEqual({ ok: true })
  })

  it('rejects a non-multipart/form-data body before the handler runs', async () => {
    let handlerRan = false

    @Controller('/upload')
    class Ctrl {
      @Post('/mixed')
      @Multipart()
      mixed() {
        handlerRan = true
        return { ok: true }
      }
    }

    const body = buildBody('bnd', [{ headers: ['content-disposition: form-data; name="a"'], body: 'x' }])
    const res = await bootstrap(Ctrl).fetch(
      new Request('http://localhost/upload/mixed', {
        method: 'POST',
        headers: { 'content-type': 'multipart/mixed; boundary=bnd', 'content-length': String(body.byteLength) },
        body: body as Uint8Array<ArrayBuffer>,
      }),
    )

    expect(res.status).toBe(400)
    expect(handlerRan).toBe(false)
  })
})

describe('@Multipart - the two readers are exclusive', () => {
  const body = () =>
    buildBody('bnd', [
      { headers: ['content-disposition: form-data; name="title"'], body: 'hello' },
      {
        headers: ['content-disposition: form-data; name="f"; filename="a.txt"', 'content-type: text/plain'],
        body: 'payload',
      },
    ])

  const post = (Ctrl: any, path: string) => {
    const b = body()
    return bootstrap(Ctrl).fetch(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=bnd', 'content-length': String(b.byteLength) },
        body: b as Uint8Array<ArrayBuffer>,
      }),
    )
  }

  it('rejects ctx.form() after the handler walked ctx.parts', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/both')
      @Multipart()
      async both(ctx: MultipartContext) {
        for await (const _part of ctx.parts) {
          // drain
        }
        // Used to answer { files: {}, fields: {} } - an empty form that looks parsed.
        return await ctx.form()
      }
    }

    const res = await post(Ctrl, '/upload/both')
    expect(res.status).toBe(500)
  })

  it('rejects ctx.parts after the handler called ctx.form()', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/both')
      @Multipart()
      async both(ctx: MultipartContext) {
        await ctx.form()
        const names: string[] = []
        for await (const part of ctx.parts) names.push(part.name)
        return { names }
      }
    }

    const res = await post(Ctrl, '/upload/both')
    expect(res.status).toBe(500)
  })

  it('still caches ctx.form() across repeated calls', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/twice')
      @Multipart()
      async twice(ctx: MultipartContext) {
        const a = await ctx.form()
        const b = await ctx.form()
        return { same: a === b, fields: (a as any).fields }
      }
    }

    const res = await post(Ctrl, '/upload/twice')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ same: true, fields: { title: 'hello' } })
  })

  it('lets a body schema hand its data to the handler without tripping the guard', async () => {
    const schema = {
      safeParse: (value: any) => ({ success: true as const, data: { ...value, checked: true } }),
    }

    @Controller('/upload')
    class Ctrl {
      @Post('/validated', { body: schema })
      @Multipart()
      async validated(ctx: MultipartContext) {
        return await ctx.form<any>()
      }
    }

    const res = await post(Ctrl, '/upload/validated')
    expect(res.status).toBe(200)
    expect((await res.json()).checked).toBe(true)
  })
})

describe('@Multipart - ctx.form()', () => {
  it('buffers files and fields, last value wins per field name', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/form')
      @Multipart()
      async form(ctx: MultipartContext) {
        const first = ctx.form()
        const second = ctx.form()
        const result = await first
        return {
          cached: first === second,
          fields: result.fields,
          docs: await Promise.all(result.files.doc.map(async (file) => ({ name: file.name, text: await file.text() }))),
        }
      }
    }

    const form = new FormData()
    form.append('title', 'first')
    form.append('title', 'second')
    form.append('doc', new File(['one'], 'a.txt', { type: 'text/plain' }))
    form.append('doc', new File(['two'], 'b.txt', { type: 'text/plain' }))

    const res = await postForm(bootstrap(Ctrl), '/upload/form', form)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      cached: true,
      fields: { title: 'second' },
      docs: [
        { name: 'a.txt', text: 'one' },
        { name: 'b.txt', text: 'two' },
      ],
    })
  })

  it('leaves an empty file input out of files while ctx.parts still sees it', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/form')
      @Multipart()
      async form(ctx: MultipartContext) {
        const { files, fields } = await ctx.form()
        return { fileNames: Object.keys(files), fields }
      }

      @Post('/stream')
      @Multipart()
      async stream(ctx: MultipartContext) {
        const seen: Array<{ name: string; filename?: string; size: number }> = []
        for await (const part of ctx.parts) {
          if (part.type === 'file')
            seen.push({ name: part.name, filename: part.filename, size: (await part.bytes()).length })
        }
        return { seen }
      }
    }

    const app = bootstrap(Ctrl)
    const emptyInput = (): FormData => {
      const form = new FormData()
      form.append('title', 'x')
      form.append('avatar', new File([], '', { type: 'application/octet-stream' }))
      return form
    }

    const buffered = await postForm(app, '/upload/form', emptyInput())
    expect(buffered.status).toBe(200)
    expect(await buffered.json()).toEqual({ fileNames: [], fields: { title: 'x' } })

    const streamed = await postForm(app, '/upload/stream', emptyInput())
    expect(streamed.status).toBe(200)
    expect(await streamed.json()).toEqual({ seen: [{ name: 'avatar', filename: '', size: 0 }] })
  })
})

describe('@Multipart - body budget', () => {
  it('derives the route body limit from maxFileSize * maxFiles + fieldsBudget', async () => {
    let handlerRan = false

    @Controller('/upload')
    class Ctrl {
      @Post('/derived')
      @Multipart({ maxFileSize: 1024, maxFiles: 1, fieldsBudget: 1024 })
      async derived(ctx: MultipartContext) {
        handlerRan = true
        const { fields } = await ctx.form()
        return { fields }
      }
    }

    const app = bootstrap(Ctrl)

    const small = new FormData()
    small.append('title', 'ok')
    const accepted = await postForm(app, '/upload/derived', small)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ fields: { title: 'ok' } })

    handlerRan = false
    const big = new FormData()
    big.append('doc', new File(['x'.repeat(4000)], 'a.txt', { type: 'text/plain' }))
    const rejected = await postForm(app, '/upload/derived', big)
    expect(rejected.status).toBe(413)
    expect((await rejected.json()).message).toContain('2048 byte limit')
    expect(handlerRan).toBe(false)
  })

  it('falls back to the route @BodyLimit as the multipart budget', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/budget')
      @BodyLimit(400)
      @Multipart()
      async budget(ctx: MultipartContext) {
        const seen: string[] = []
        for await (const part of ctx.parts) {
          if (part.type === 'field') seen.push(`${part.name}=${part.value}`)
          else seen.push(`${part.name}:${(await part.bytes()).length}`)
        }
        return { seen }
      }
    }

    const app = bootstrap(Ctrl)
    const contentType = 'multipart/form-data; boundary=bnd'
    const field = (value: string) => ({ headers: ['content-disposition: form-data; name="title"'], body: value })

    // Chunked bodies carry no Content-Length, so the router's check cannot fire. Core counts the body against the
    // route's limit before the parser sees it, so the parser's maxTotalSize, the same number, is never reached.
    const under = await app.fetch(chunkedRequest(contentType, [buildBody('bnd', [field('small')])], '/upload/budget'))
    expect(under.status).toBe(200)
    expect(await under.json()).toEqual({ seen: ['title=small'] })

    const over = await app.fetch(
      chunkedRequest(contentType, [buildBody('bnd', [field('x'.repeat(2000))])], '/upload/budget'),
    )
    expect(over.status).toBe(413)
    const json = await over.json()
    expect(json.message).toBe('Request body exceeded 400 byte limit')
    expect(json.details).toBeUndefined()
  })

  it('parses an in-process FormData request, which carries no Content-Length', async () => {
    @Controller('/upload')
    class Ctrl {
      @Post('/parts')
      @Multipart()
      async parts(ctx: MultipartContext) {
        const seen: string[] = []
        for await (const part of ctx.parts) {
          if (part.type === 'field') seen.push(`${part.name}=${part.value}`)
          else seen.push(`${part.name}:${decoder.decode(await part.bytes())}`)
        }
        return { seen, counted: '_bodyLimit' in ctx.req }
      }

      @Post('/form')
      @Multipart()
      async form(ctx: MultipartContext) {
        const { fields, files } = await ctx.form()
        return { fields, files: Object.keys(files), counted: '_bodyLimit' in ctx.req }
      }
    }

    const form = (): FormData => {
      const data = new FormData()
      data.append('title', 'hello')
      data.append('doc', new File(['payload'], 'a.txt', { type: 'text/plain' }))
      return data
    }
    // The headers stay unread here: Bun drops the implicit Content-Type of such a request when it is rebuilt with
    // another body before they were read
    const post = (path: string) =>
      bootstrap(Ctrl).fetch(new Request(`http://localhost${path}`, { method: 'POST', body: form() }))

    const parts = await post('/upload/parts')
    expect(parts.status).toBe(200)
    expect(await parts.json()).toEqual({ seen: ['title=hello', 'doc:payload'], counted: true })

    const buffered = await post('/upload/form')
    expect(buffered.status).toBe(200)
    expect(await buffered.json()).toEqual({ fields: { title: 'hello' }, files: ['doc'], counted: true })
  })
})

describe("@Multipart - an adapter's body cap", () => {
  @Controller('/upload')
  class Ctrl {
    @Post('/parts')
    @Multipart()
    async parts(ctx: MultipartContext) {
      for await (const part of ctx.parts) {
        if (part.type === 'file') await part.bytes()
      }
      return { ok: true }
    }

    @Post('/form')
    @Multipart()
    async form(ctx: MultipartContext) {
      await ctx.form()
      return { ok: true }
    }
  }

  /** What node-server/uws-server hand over for a chunked body past their cap. */
  function cappedRequest(path: string): Request {
    const head = buildBody('bnd', [
      { headers: ['content-disposition: form-data; name="doc"; filename="a.txt"'], body: 'x'.repeat(500) },
    ]).subarray(0, 300)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(head)
        controller.error(
          Object.assign(new Error('Request body exceeded 100 byte limit'), { name: 'PayloadTooLargeError' }),
        )
      },
    })
    const req = new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=bnd' },
      body: new Uint8Array(0),
    })
    Object.defineProperty(req, 'body', { value: body })
    // The adapters' requests carry the slot core narrows, so core leaves their body to them
    return Object.assign(req, { _bodyLimit: 100 })
  }

  for (const path of ['/upload/parts', '/upload/form']) {
    it(`reaches a catching middleware as PayloadTooLargeException (${path})`, async () => {
      let observed: unknown
      const app = bootstrap(Ctrl)
      app.use(async (_ctx, next) => {
        try {
          await next()
        } catch (error) {
          observed = error
          throw error
        }
      })

      const res = await app.fetch(cappedRequest(path))
      expect(res.status).toBe(413)
      expect(observed).toBeInstanceOf(PayloadTooLargeException)
      expect((observed as PayloadTooLargeException).message).toBe('Request body exceeded 100 byte limit')
    })
  }
})

describe('@Multipart - allowedTypes', () => {
  let seenFiles: string[] = []

  @Controller('/upload')
  class Ctrl {
    @Post('/stream')
    @Multipart({ allowedTypes: ['image/*'] })
    async stream(ctx: MultipartContext) {
      for await (const part of ctx.parts) {
        if (part.type === 'file') seenFiles.push(part.mediaType)
      }
      return { seen: seenFiles }
    }

    @Post('/form')
    @Multipart({ allowedTypes: ['image/*'] })
    async form(ctx: MultipartContext) {
      const { files } = await ctx.form()
      seenFiles = Object.values(files).flatMap((group) => group.map((entry) => entry.type))
      return { seen: seenFiles }
    }
  }

  function upload(mediaType: string, filename: string): FormData {
    const form = new FormData()
    form.append('title', 'invoice')
    form.append('doc', new File(['payload'], filename, { type: mediaType }))
    return form
  }

  it('rejects a file outside the list with 415 on both paths', async () => {
    const app = bootstrap(Ctrl)

    for (const path of ['/upload/stream', '/upload/form']) {
      seenFiles = []
      const res = await postForm(app, path, upload('application/pdf', 'a.pdf'))
      expect(res.status).toBe(415)
      expect(await res.json()).toMatchObject({
        statusCode: 415,
        details: { mediaType: 'application/pdf', allowed: ['image/*'] },
      })
      expect(seenFiles).toEqual([])
    }
  })

  it('passes a listed file through on both paths', async () => {
    const app = bootstrap(Ctrl)

    for (const path of ['/upload/stream', '/upload/form']) {
      seenFiles = []
      const res = await postForm(app, path, upload('image/png', 'a.png'))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ seen: ['image/png'] })
    }
  })

  it('throws TypeError on an empty list when the class is defined', () => {
    const define = () => {
      class Empty {
        @Multipart({ allowedTypes: [] })
        upload() {}
      }
      return Empty
    }
    expect(define).toThrow(TypeError)
    expect(define).toThrow(
      '@Multipart allowedTypes is empty, so every file part would be refused with 415. Leave it out to allow any type, or set maxFiles: 0 to accept no files.',
    )
  })

  it('throws TypeError on an entry that is not a media type', () => {
    const define = () => {
      class Bare {
        @Multipart({ allowedTypes: ['image/png', 'jpeg'] })
        upload() {}
      }
      return Bare
    }
    expect(define).toThrow(TypeError)
    expect(define).toThrow(
      "@Multipart allowedTypes entry 'jpeg' is not a media type. List an exact type like 'image/png' or a wildcard like 'image/*'.",
    )
  })

  it('throws TypeError on an entry with an empty type or subtype', () => {
    for (const entry of ['image/', '/png', ' / ', 'image / png']) {
      const define = () => {
        class Half {
          @Multipart({ allowedTypes: [entry] })
          upload() {}
        }
        return Half
      }
      expect(define).toThrow(
        `@Multipart allowedTypes entry '${entry}' is not a media type. List an exact type like 'image/png' or a wildcard like 'image/*'.`,
      )
    }
  })

  it('takes an entry with whitespace around it, as the list is read', () => {
    class Padded {
      @Multipart({ allowedTypes: [' image/png ', 'Image/*'] })
      upload() {}
    }
    expect(Padded).toBeDefined()
  })
})

describe('@Multipart on an override', () => {
  class Base {
    @Multipart({ allowedTypes: ['image/*'], maxFileSize: 1000 })
    @Post('/up')
    async upload(ctx: MultipartContext) {
      const { files } = await ctx.form()
      return { files: Object.keys(files) }
    }
  }

  function upload(type: string, size: number): FormData {
    const form = new FormData()
    form.append('f', new File([new Uint8Array(size)], 'f', { type }))
    return form
  }

  it("replaces the parent's: its stricter limits apply", async () => {
    @Controller('/child')
    class Child extends Base {
      @Multipart({ allowedTypes: ['image/png'], maxFileSize: 10 })
      override async upload(ctx: MultipartContext) {
        return super.upload(ctx)
      }
    }

    const app = bootstrap(Child)
    expect((await postForm(app, '/child/up', upload('image/jpeg', 5))).status).toBe(415)
    expect((await postForm(app, '/child/up', upload('image/png', 500))).status).toBe(413)
    expect((await postForm(app, '/child/up', upload('image/png', 5))).status).toBe(200)
  })

  it("replaces the parent's when the override declares its own route too", async () => {
    @Controller('/child')
    class Child extends Base {
      @Multipart({ allowedTypes: ['image/png'] })
      @Post('/up')
      override async upload(ctx: MultipartContext) {
        return super.upload(ctx)
      }
    }

    expect((await postForm(bootstrap(Child), '/child/up', upload('image/jpeg', 5))).status).toBe(415)
  })

  it("keeps its place among the parent's middleware and leaves the parent as it was", async () => {
    const seen: string[] = []
    class Parent {
      @Use(async (ctx, next) => {
        seen.push(`parts:${'parts' in ctx}`)
        await next()
      })
      @Multipart({ allowedTypes: ['image/*'] })
      @Post('/up')
      async upload(ctx: MultipartContext) {
        await ctx.form()
        return { ok: true }
      }
    }

    @Controller('/child')
    class Child extends Parent {
      @Multipart({ allowedTypes: ['image/png'] })
      override upload(ctx: MultipartContext) {
        return super.upload(ctx)
      }
    }

    @Controller('/parent')
    class Own extends Parent {}

    const app = bootstrap(Child, Own)
    expect((await postForm(app, '/child/up', upload('image/png', 5))).status).toBe(200)
    // The parent's @Use, applied after its @Multipart, still runs inside it
    expect(seen).toEqual(['parts:true'])
    expect(getMeta<Map<string, unknown[]>>(Child, METHOD_MW)?.get('upload')).toHaveLength(2)
    expect((await postForm(app, '/child/up', upload('image/jpeg', 5))).status).toBe(415)
    expect((await postForm(app, '/parent/up', upload('image/jpeg', 5))).status).toBe(200)
    expect(getMeta<Map<string, unknown[]>>(Parent, METHOD_MW)?.get('upload')).toHaveLength(2)
  })
})

describe('@Multipart - decorator order', () => {
  const idSchema: ZodLike = {
    safeParse(data: unknown) {
      const params = data as Record<string, string>
      if (!/^\d+$/.test(params.id)) {
        return { success: false as const, error: { issues: [{ message: 'id must be numeric', path: ['id'] }] } }
      }
      return { success: true as const, data: { ...params, id: Number(params.id) } }
    },
  }

  @Controller('/orders')
  class Ctrl {
    @Post('/:id/above', { params: idSchema })
    @Multipart()
    above(ctx: MultipartContext) {
      return read(ctx)
    }

    @Multipart()
    @Post('/:id/below', { params: idSchema })
    below(ctx: MultipartContext) {
      return read(ctx)
    }
  }

  async function read(ctx: MultipartContext) {
    const { fields, files } = await ctx.form()
    return { id: ctx.params.id, title: fields.title, doc: await files.doc[0].text() }
  }

  function attachment(): FormData {
    const form = new FormData()
    form.append('title', 'invoice')
    form.append('doc', new File(['payload'], 'a.txt', { type: 'text/plain' }))
    return form
  }

  it('parses the same way whichever decorator is applied first', async () => {
    const app = bootstrap(Ctrl)
    const expected = { id: 42, title: 'invoice', doc: 'payload' }

    const above = await postForm(app, '/orders/42/above', attachment())
    expect(above.status).toBe(200)
    expect(await above.json()).toEqual(expected)

    const below = await postForm(app, '/orders/42/below', attachment())
    expect(below.status).toBe(200)
    expect(await below.json()).toEqual(expected)
  })

  it('still rejects invalid params in both orders', async () => {
    const app = bootstrap(Ctrl)

    expect((await postForm(app, '/orders/abc/above', attachment())).status).toBe(422)
    expect((await postForm(app, '/orders/abc/below', attachment())).status).toBe(422)
  })
})

describe('route body schema', () => {
  interface Upload {
    title: string
    doc: File
  }

  const uploadSchema: ZodLike = {
    safeParse(data: unknown) {
      const form = data as Record<string, unknown>
      const issues: ZodLikeIssue[] = []
      if (typeof form.title !== 'string') issues.push({ message: 'title must be a string', path: ['title'] })
      if (!(form.doc instanceof File)) issues.push({ message: 'doc must be a file', path: ['doc'] })
      if (issues.length > 0) return { success: false as const, error: { issues } }
      return { success: true as const, data: { title: (form.title as string).toUpperCase(), doc: form.doc as File } }
    },
  }

  const docsSchema: ZodLike = {
    safeParse(data: unknown) {
      const { docs } = data as Record<string, unknown>
      if (!Array.isArray(docs) || docs.some((entry) => !(entry instanceof File))) {
        return { success: false as const, error: { issues: [{ message: 'docs must be files', path: ['docs'] }] } }
      }
      return { success: true as const, data: { docs: docs as File[] } }
    },
  }

  @Controller('/upload')
  class Ctrl {
    @Post('/above', { body: uploadSchema })
    @Multipart()
    above(ctx: MultipartContext) {
      return describeUpload(ctx)
    }

    @Multipart()
    @Post('/below', { body: uploadSchema })
    below(ctx: MultipartContext) {
      return describeUpload(ctx)
    }

    @Post('/docs', { body: docsSchema })
    @Multipart()
    async docs(ctx: MultipartContext) {
      const { docs } = await ctx.form<{ docs: File[] }>()
      return { count: docs.length, names: docs.map((file) => file.name) }
    }
  }

  async function describeUpload(ctx: MultipartContext) {
    const { title, doc } = await ctx.form<Upload>()
    return { title, doc: { name: doc.name, text: await doc.text() } }
  }

  function attachment(): FormData {
    const form = new FormData()
    form.append('title', 'invoice')
    form.append('doc', new File(['payload'], 'a.txt', { type: 'text/plain' }))
    return form
  }

  function titleOnly(): FormData {
    const form = new FormData()
    form.append('title', 'invoice')
    return form
  }

  it('validates fields and files as one flat object', async () => {
    const res = await postForm(bootstrap(Ctrl), '/upload/below', attachment())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ title: 'INVOICE', doc: { name: 'a.txt', text: 'payload' } })
  })

  it('answers 422 with the schema issues', async () => {
    const res = await postForm(bootstrap(Ctrl), '/upload/below', titleOnly())
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({
      statusCode: 422,
      error: 'Unprocessable Entity',
      message: 'Body validation failed',
      details: [{ message: 'doc must be a file', path: ['doc'] }],
    })
  })

  it('groups a repeated file name into an array', async () => {
    const form = new FormData()
    form.append('docs', new File(['one'], 'a.txt', { type: 'text/plain' }))
    form.append('docs', new File(['two'], 'b.txt', { type: 'text/plain' }))

    const res = await postForm(bootstrap(Ctrl), '/upload/docs', form)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ count: 2, names: ['a.txt', 'b.txt'] })
  })

  it('behaves the same above and below @Multipart', async () => {
    const app = bootstrap(Ctrl)
    const expected = { title: 'INVOICE', doc: { name: 'a.txt', text: 'payload' } }

    const above = await postForm(app, '/upload/above', attachment())
    expect(above.status).toBe(200)
    expect(await above.json()).toEqual(expected)

    const below = await postForm(app, '/upload/below', attachment())
    expect(below.status).toBe(200)
    expect(await below.json()).toEqual(expected)

    expect((await postForm(app, '/upload/above', titleOnly())).status).toBe(422)
    expect((await postForm(app, '/upload/below', titleOnly())).status).toBe(422)
  })

  it('rejects ctx.parts once the schema has read the form', async () => {
    let captured: unknown

    @Controller('/upload')
    class Parts {
      @Post('/parts', { body: uploadSchema })
      @Multipart()
      async parts(ctx: MultipartContext) {
        try {
          for await (const _part of ctx.parts) {
            // drain
          }
        } catch (error) {
          captured = error
        }
        return { ok: true }
      }
    }

    const res = await postForm(bootstrap(Parts), '/upload/parts', attachment())
    expect(res.status).toBe(200)
    expect(captured).toBeInstanceOf(TypeError)
    expect((captured as Error).message).toBe(
      'ctx.parts cannot run after ctx.form() - the body is consumed once, in one of the two ways',
    )
  })

  it('applies the multipart limits before the schema sees the form', async () => {
    let parsed = 0
    const counting: ZodLike = {
      safeParse(data: unknown) {
        parsed++
        return { success: true as const, data }
      },
    }

    @Controller('/upload')
    class Limited {
      @Post('/size', { body: counting })
      @Multipart({ maxFileSize: 16 })
      size() {
        return { ok: true }
      }

      @Post('/type', { body: counting })
      @Multipart({ allowedTypes: ['image/*'] })
      type() {
        return { ok: true }
      }
    }

    const app = bootstrap(Limited)

    const oversized = new FormData()
    oversized.append('doc', new File(['x'.repeat(64)], 'a.txt', { type: 'text/plain' }))
    const tooLarge = await postForm(app, '/upload/size', oversized)
    expect(tooLarge.status).toBe(413)
    expect((await tooLarge.json()).details).toEqual({ limit: 'maxFileSize' })

    const unsupported = await postForm(app, '/upload/type', attachment())
    expect(unsupported.status).toBe(415)
    expect(parsed).toBe(0)

    const image = new FormData()
    image.append('doc', new File(['payload'], 'a.png', { type: 'image/png' }))
    expect((await postForm(app, '/upload/type', image)).status).toBe(200)
    expect(parsed).toBe(1)
  })

  it('reads JSON without @Multipart, so a form answers 400 before the schema runs', async () => {
    let calls = 0
    const objectSchema: ZodLike = {
      safeParse(data: unknown) {
        calls++
        if (typeof data !== 'object' || data === null) {
          return { success: false as const, error: { issues: [{ message: 'expected an object', path: [] }] } }
        }
        return { success: true as const, data }
      },
    }

    @Controller('/upload')
    class Bare {
      @Post('/bare', { body: objectSchema })
      bare() {
        return { ok: true }
      }
    }

    const res = await postForm(bootstrap(Bare), '/upload/bare', attachment())
    expect(res.status).toBe(400)
    expect((await res.json()).message).toBe('Malformed JSON body')
    expect(calls).toBe(0)
  })
})

describe('decorator metadata', () => {
  const fakeContext = (name: string) =>
    ({
      kind: 'method',
      name,
      static: false,
      private: false,
      metadata: undefined,
    }) as unknown as ClassMethodDecoratorContext

  it('names the missing polyfill instead of failing inside a metadata write', () => {
    expect(() => Multipart({})(() => {}, fakeContext('upload'))).toThrow(/@Multipart cannot read decorator metadata/)
  })

  it('registers the form reader for the handler', () => {
    class Ctrl {
      @Multipart()
      upload() {}
    }

    const readers = getMeta<Map<string, BodyReader>>(Ctrl, BODY_READERS)
    expect(readers?.get('upload')?.contentType).toBe('multipart/form-data')
  })
})
