---
'@miiajs/node-server': patch
---

A request with a body costs about as much as in 0.9 again. Since 0.10.0 each request prepared its own functions for an abort of `ctx.req.signal`, whether or not anything read the signal, and a POST route with an `async` handler served about 7% fewer requests per second. `ctx.req.signal` works as before.
