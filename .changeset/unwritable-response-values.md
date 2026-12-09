---
'@miiajs/core': patch
'@miiajs/node-server': patch
'@miiajs/uws-server': patch
---

A response the server cannot write no longer ends the process. `Headers` accepts control characters (below `0x20` but tab, and `0x7f`) that `node:http` and Deno refuse to write: on `@miiajs/node-server` the write threw after the handler had finished and nothing caught it, and Deno panics on such a value. `ctx.res.header()`, `redirect()` and `cookie()` now throw a `TypeError` for it where the value is set, so the request is answered with a `500`; on Deno the headers of a returned `Response` are checked too. `@miiajs/node-server` closes the connection without an answer when a response cannot be written (a header value `node:http` refuses, the status `0` of `Response.error()`, a result of the `fetch` handler that is not a `Response`) instead of leaving an unhandled rejection, and a response stream that fails closes the connection instead of ending the body as if it were complete - in native mode as well, and the error now reaches the logger. `LightResponse` in both adapters takes the status a real `Response` takes, an integer from 200 to 599, so `@miiajs/uws-server` no longer writes whatever `ctx.res.status()` was given into the status line. An `HttpException` with a status outside that range, or with 204, 205 or 304, which have no body to carry the error, is answered with the standard `500`.
