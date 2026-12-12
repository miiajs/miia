---
'@miiajs/node-server': patch
---

A chunked body whose stream was built before the route was matched - a global middleware that touched `ctx.req.body` or called `ctx.req.clone()` - was held only to the ceiling Miia passes to the adapter, and under `maxBodySize: false` to nothing, so it passed a smaller `@BodyLimit`. Such a body is now held to the route's own limit, which `@miiajs/core` sets once the route is matched.
