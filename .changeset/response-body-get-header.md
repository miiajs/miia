---
'@miiajs/core': minor
---

`ctx.res.body(data)` sends a binary body, a `Uint8Array` or a `Blob`, as it is. A `Blob`'s type becomes the `Content-Type` unless one is set already, so a `HEAD` request gets it too; a `Uint8Array` gets none. Like `json()`, it cancels a stream it replaces, and written after `await next()` it replaces a `Response` the handler returned. On `@miiajs/node-server` and `@miiajs/uws-server` a `Uint8Array` takes the cached write of `LightResponse`, while a `Blob` goes out through a real `Response`, chunked unless a `Content-Length` header is set.

`ctx.res.getHeader(name)` returns a header set on `ctx.res` so far, by a middleware or the handler, or `null`; it changes nothing, so a returned value keeps the fast path. Several `Set-Cookie` headers come back as one line joined with `, `, as `Headers.get()` gives them.
