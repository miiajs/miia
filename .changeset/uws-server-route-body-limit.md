---
'@miiajs/uws-server': patch
---

A chunked request body was capped at the ceiling Miia passes to the adapter, the largest of the app's body limits, so a route with a lower `@BodyLimit` took a body up to the ceiling. The request now carries a `_bodyLimit` slot, read on every chunk, which `@miiajs/core` narrows to the matched route's own limit; the bytes that arrived before count too. The slot is there under `maxBodySize: false` as well, so a route's own `@BodyLimit` holds when the app sets no ceiling.
