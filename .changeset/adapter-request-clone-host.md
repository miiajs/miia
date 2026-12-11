---
'@miiajs/node-server': minor
'@miiajs/uws-server': minor
---

`req.clone()` after a buffered body was read (a `Content-Length` up to `bufferThreshold`) returns a request that holds the body again instead of throwing a `TypeError`; after a streamed body was read it still throws. A request whose `Host` header makes no URL (`x:99999`, `[::1`) and that needs a real `Request` - a streamed body, `formData()`, `blob()`, `clone()` - ends in a `500`, where that `Request` used to be built on `http://localhost`. `req.url` and a buffered body under such a `Host` work as before.
