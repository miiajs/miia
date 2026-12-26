---
'@miiajs/core': minor
---

A body without a `Content-Length` (chunked) is now counted against the matched route's own limit on every runtime. It was counted against the app-wide ceiling - `maxBodySize` or the largest `@BodyLimit` - everywhere but `@miiajs/node-server`, and through `app.fetch` without `listen()`, `TestApp` included, against nothing at all: 64 MiB sent to a route limited to 1 MiB got a `200`. Core narrows the `_bodyLimit` slot of a request whose body a server adapter owns, and wraps the body of the runtime's own `Request` - Bun, Deno, `app.fetch` - in a counter. For such a body `ctx.req` is a copy of the request the server passed: on Bun `server.requestIP(ctx.req)` and `server.timeout(ctx.req)` do not work with it, while `ctx.ip` and `ctx.conn` still do. A body read straight from `ctx.req` that core counts rejects with the `PayloadTooLargeException` itself. A body a global middleware reads before routing is still held to the ceiling only.
