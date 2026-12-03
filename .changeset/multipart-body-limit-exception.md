---
'@miiajs/multipart': patch
---

A chunked upload that `@miiajs/node-server`, `@miiajs/uws-server` or Bun stops past its cap made `ctx.parts` and `ctx.form()` reject with the server's own body-limit `Error`, so a middleware catching around `await next()` saw a plain `Error` rather than an `HttpException`. They now reject with a `PayloadTooLargeException` (`413`) without `details`; the parser's own limits keep theirs.
