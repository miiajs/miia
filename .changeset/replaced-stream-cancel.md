---
'@miiajs/core': patch
---

A stream that never went out was left running in four more places: one set on `ctx.res` and then replaced by `json()`, `text()` or `html()` - the usual case being a middleware that catches an error and answers with `ctx.res.status(...).json(...)` after the handler had started a stream; one set on `ctx.res` while the handler returned a `Response` of its own; the body of a returned `Response` when a global or route middleware threw after `await next()`, which left a file stream from `serveStatic()` holding its file descriptor; and on Deno, the body of a returned `Response` whose headers cannot be written. Each of these streams is now cancelled, so its producer stops. A stream on `ctx.res` that is the body of the returned `Response` itself, as in `return ctx.res.build()`, still goes out, and `ctx.res.stream()` does not cancel a stream it replaces, since the new one may read from it.
