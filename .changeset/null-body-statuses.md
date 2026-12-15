---
'@miiajs/core': patch
'@miiajs/node-server': patch
'@miiajs/uws-server': patch
---

A response with status 204, 205 or 304 now goes out without a body on every runtime. A handler could ask for one - `ctx.res.status(204).json(...)`, `@Status(204)` on a handler that returns a value, or `new Response('x', { status: 204 })` - and what happened depended on the runtime: `@miiajs/uws-server` wrote the body with a `Content-Length`, which a client or proxy reads as the start of the next response on the keep-alive connection; `@miiajs/node-server` sent a `Content-Length` and no body; on Deno the `Response` constructor threw and the request got a `500`; Bun accepted it and dropped the body, so an app tested on Bun showed nothing wrong. Now a returned value is not serialized under these statuses, a body set on `ctx.res` is dropped together with its `Content-Type` (a stream is cancelled), and the other headers stay. `LightResponse` of both adapters throws a `TypeError` for a body under 204, 205 or 304, as a real `Response` does on Node and Deno, so a handler that builds one is answered with a `500`; the platform's own `Response` a handler builds does the same on Node, and does not throw under `@miiajs/node-server` on Bun. `@miiajs/uws-server` also writes no body for a `HEAD` request, which it did when used without `@miiajs/core`, and cancels a streamed body there instead of reading it.
