---
'@miiajs/node-server': patch
'@miiajs/uws-server': patch
---

In optimized mode a handler that returned `fetch(...)` or a cloned `Response` under `@miiajs/core` was answered with `200` and `{}`: the adapter's `Response` class did not count the platform's own responses as its instances, so core serialized them as plain objects. Such a response now goes out as it is, with its status, headers and body, `instanceof Response` holds for the platform's own responses, and the upstream of a passed-on `fetch()` is cancelled on `HEAD` and when the client disconnects. `@miiajs/uws-server` answers a `500` for a status it cannot write (`Response.error()`) instead of putting it in the status line.
