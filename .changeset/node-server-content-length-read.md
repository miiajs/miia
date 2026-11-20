---
'@miiajs/node-server': patch
---

Optimized mode reads `Content-Length` only for a request that can carry a body. GET and HEAD no longer touch `req.headers` in the adapter, which on Node 26 and later, where that object is built on first access, means it is not built for a handler that never reads a header.
