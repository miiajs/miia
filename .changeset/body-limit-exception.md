---
'@miiajs/core': minor
---

A chunked body that `@miiajs/node-server` or `@miiajs/uws-server` stops past its cap made `ctx.text()` and `ctx.json()` reject with the adapter's own `Error` named `PayloadTooLargeError`, so a middleware catching around `await next()` saw a plain `Error` rather than an `HttpException`, and an error handler that answers anything else with a `500` answered an oversized body with one. `ctx.text()` and `ctx.json()`, and with them a route `body` schema, now reject with a `PayloadTooLargeException` (`413`), as they already did for Bun's body-limit error. A body read straight from `ctx.req` still rejects with the error the server or the runtime raised; `isBodyLimitError()`, now exported, recognises it - an `Error` named `PayloadTooLargeError` or Bun's body-limit error.
