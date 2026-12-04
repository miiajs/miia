---
'@miiajs/multipart': patch
---

A chunked upload over the body budget is now stopped in front of the parser - by the server adapter, Bun or `@miiajs/core`, at the route's limit, which is the budget - so its `413` carries their message and no `details`. `{ limit: 'bodyLimit' }` came from the parser counting the body itself, which `createPartStream()` used on its own still does.
