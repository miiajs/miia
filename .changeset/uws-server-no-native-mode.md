---
'@miiajs/uws-server': minor
---

The `mode` option of `serve()` is gone, and native mode with it: `serve()` always works as it did by default, with the lazy `Request` proxy and the adapter's own `Response`, for which `instanceof Response` holds as it does for what `fetch()` and `clone()` return. `mode: 'native'` is no longer accepted - TypeScript code that passes it does not compile, and in plain JavaScript the option is ignored. A `TRACE`, `TRACK` or `CONNECT` request, which native mode answered with `501`, reaches the app, as on Bun and Deno, and so does a method that is not a token, which native mode answered with `400`. `req.url` keeps the `Host` header as it came, as on Bun and Deno; routing goes by the request target either way.
