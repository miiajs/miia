---
'@miiajs/serve-static': minor
---

The static handler writes its answer to `ctx.res` instead of returning a `Response`, so `createStaticHandler()` now returns `(ctx: RequestContext) => Promise<void>`. Headers that middleware put on `ctx.res` - CORS, a request id, `Cache-Control`, cookies - now go out with the file, the `304`, the `416` and the trailing-slash redirect, where a returned `Response` left them out, and a header serve-static sets itself replaces one of the same name, except its default `Cache-Control`, which goes out only when none is set, and `Vary`, which it appends to. A session middleware's `Set-Cookie` is therefore on every file, a global `Cache-Control: no-store` applies to the files when `maxAge` is `0`, and a `Content-Encoding` set before `next()` labels the raw file as encoded.
