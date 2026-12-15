---
'@miiajs/core': patch
---

A stream that never went out was left running in three more places: one set on `ctx.res` and then replaced by `json()`, `text()` or `html()` - the usual case being a middleware that catches an error and answers with `ctx.res.status(...).json(...)` after the handler had started a stream; the body of a returned `Response` when a global or route middleware threw after `await next()`, which left a file stream in such a `Response` holding its file descriptor; and on Deno, the body of a returned `Response` whose headers cannot be written. Each of these streams is now cancelled, so its producer stops. `ctx.res.stream()` does not cancel a stream it replaces, since the new one may read from it.
