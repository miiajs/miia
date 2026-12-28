---
'@miiajs/node-server': patch
---

On Bun 1.4 a response stream that failed before its first chunk went out as a `200` with an empty body, which a client or a cache in between takes for a complete answer. The connection is now closed without an answer, as on Node and Bun 1.5, so the client gets a connection error. The error is logged, as before.
