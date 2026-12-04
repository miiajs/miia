---
'@miiajs/node-server': patch
---

In `mode: 'native'` a chunked request body was capped at the ceiling Miia passes to the adapter rather than at the matched route's own limit, and not at all under `maxBodySize: false`. The `Request` now carries the `_bodyLimit` slot the default mode has, read on every chunk, which `@miiajs/core` narrows to the route's limit, under `maxBodySize: false` too.
