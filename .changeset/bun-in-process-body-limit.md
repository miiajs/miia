---
'@miiajs/core': patch
---

On Bun a chunked body passed to `app.fetch` directly while the app's own server is listening is counted against the route's limit too. Core left a route whose limit equals the cap given to `Bun.serve` to Bun, which holds only the requests its server hands over.
