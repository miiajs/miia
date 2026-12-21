---
'@miiajs/core': patch
---

On `@miiajs/node-server` and `@miiajs/uws-server` a header or a cookie written to `ctx.res` after the response was built still reached it. Their `LightResponse` keeps the `Headers` it is given where the platform `Response` copies them, so after `return ctx.res.build()` a middleware's `ctx.res.header()` or `cookie()` after `await next()` went out with the response, and an `onDestroy()` of a request-scoped provider that wrote to `ctx.res` through `REQUEST_CONTEXT` reached the answers core builds from `ctx.res` - a returned value, `HEAD`, `204` and `304`, an error - while through `app.fetch`, on Bun and on Deno neither did. `build()` now gives an adapter's class a copy of the headers, and a request with a request scope gets its headers copied before its `onDestroy()` runs, so nothing written after the response is built reaches it on any runtime.
