---
'@miiajs/node-server': patch
'@miiajs/uws-server': patch
---

Under the adapters `Response.json()` behaves as on Node, Bun and Deno. It replaced the `Content-Type` the caller passed with `application/json`, so `Response.json(data, { headers: { 'content-type': 'application/vnd.api+json' } })` went out as `application/json`; a `Content-Type` in the headers is now kept, and `application/json` is set only when there is none. `Response.json(undefined)`, and any other value `JSON.stringify()` turns into nothing (a function, a symbol), answered `200` with an empty body; it now throws a `TypeError`, so a handler that does this gets a `500` as on the other runtimes. `body` of a response with a null body is `null` without building a real `Response` behind it.
