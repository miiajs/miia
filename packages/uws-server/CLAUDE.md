# @miiajs/uws-server - implementation notes

## Optimized mode (default)

- Lazy Request proxy (`Object.create`, hot-path getters for method/url)
- Lightweight Headers proxy (linear scan over pairs, no `new Headers()`)
- Body buffering for small POST bodies (Content-Length ≤ `bufferThreshold`, default 100KB): `Promise<Uint8Array>` decoded straight into `text()` (core's `ctx.json()` reads through it; the adapter's own `json()` shortcut serves only direct `ctx.req.json()` calls), bypasses ReadableStream + `new Request()`. Large/chunked bodies fall back to streaming - on uws-server that stream pauses the socket once it queues past `bodyHighWaterMark` (`serve()` option, default 256KB) and resumes as the handler drains. Ending the response there also **errors** an unread request body, so a body read that was started and never awaited (an unawaited `ctx.json()`) rejects instead of resolving.
- LightResponse cache (status/body/headers tuple, no real Response created for simple responses); `Symbol.hasInstance` on `LightResponse` makes `instanceof Response` true for a real `Response` too (`fetch()`, `clone()`), which has no tuple and goes out through the uncached path, as in native mode
- Sync listener: a `Response` that `fetch` returns synchronously is written without a Promise - core returns one for a 404 or a matched route with no global middleware, no route pipeline (guards, middleware, schemas) and a synchronous handler

## Native mode

Native mode (`mode: 'native'`) builds a real `Request` per request: the URL from the request target and a `Host` that is `host[:port]` / `[IPv6]:port` (`PLAIN_HOST`; anything else gives `localhost`, an empty one the listen address), so the Host can never move the path the way `Host: x/admin` would. A request `new Request()` refuses is answered by the adapter without reaching the app - `TRACE`/`TRACK`/`CONNECT` (forbidden by fetch, handed to the app by Bun, Deno and optimized mode) get 501, anything else (a method that is not a token) 400.

## `close()`

uws-server's `close()` closes the listen socket, waits for the requests in flight (counted per request; an aborted one drops out, and a stream body its handler returns afterwards is cancelled unread - `sendResponse()` checks the cache tuple first, so a cached body gets no real `Response` built for it; no timeout, so an endless stream holds it) until their responses are handed to uWS - a body in memory in one `res.end()`, a streamed one in pieces of at most 64 KB (`STREAM_PIECE`) that wait for a writable event - and then closes every connection left (`app.close()`), which drops what a slow client has not taken of uWS's buffer yet, a large body in memory included (uWS reports no drain after `end()`; counting it would mean `tryEnd()` for every body).

## Early 413

uws-server's early 413 (declared Content-Length over the ceiling) is answered synchronously in the request handler with `Connection: close` and nothing else - no `onData`, so uWS discards the body itself, no close by the adapter (the client closes as told, otherwise uWS's idle timeout, ~10 s), not counted in flight; a client whose request says `Connection: close` (`node:http` with `agent: false`) writing 64 MB can lose it to a reset; a keep-alive `node:http` client, one waiting for `100 Continue` and `fetch` on Node, Bun and Deno get it every time (uWS v20.72.0).

## Writing the response

`LightResponse` in both adapters takes the status a real `Response` takes - 200..599, else `RangeError` - and uws-server's uncached path answers a status that is not an integer from 100 to 999 (the 0 of a real `Response.error()`) with its `sendError()` 500, cancelling the body, so uws-server never writes an unchecked status line (node-server's `writeHead()` throws there), and like a real `Response` on Node and Deno it throws `TypeError` for a body (`''` included) under 204, 205 or 304. uws-server writes no body bytes for HEAD, 204 or 304 whatever the `Response` holds (`bodiless()`: a cached body reports its length to HEAD, a stream is cancelled unread), and no `Date` of the `Response` (`writeHeaders()` skips it like `Transfer-Encoding`: uWS writes its own on every response, and a second line is what a `fetch()` client reads as one invalid date); node-server leaves that to `node:http`, which drops every write to a HEAD response, and `sendFullResponse()` cancels a HEAD body unread right after `writeHead()` instead of reading it into nothing (an endless source never got its head out); with core in front the body is already null there, so only standalone `serve({ fetch })` reaches it.

A declared `Content-Length` counts only as digits (`/^\d{1,15}$/`), as on node-server, and `streamFixed()` counts a streamed body against it: zero-length chunks are skipped, the chunk that completes the body is held until the read returns `done`, and a chunk past the length or a `done` short of it closes the connection. node-server leaves the count to node:http (`strictContentLength`) and holds no chunk.

## Body limit

How core narrows the `_bodyLimit` slot per route, and how this adapter applies it: Body size limits in `packages/core/CLAUDE.md`.
