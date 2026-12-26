---
'@miiajs/core': minor
---

A request that declared a `Content-Length` over the app's largest body limit was refused before the app saw it: on Bun by `Bun.serve`, with an empty `413` or a reset connection, on `@miiajs/node-server` and `@miiajs/uws-server` by the adapter. No middleware ran, so the answer had no CORS headers and a browser reported `TypeError: Failed to fetch` in place of the `413`. The app now answers an oversized body itself on every runtime, with a `PayloadTooLargeException` thrown inside the global middleware, so the `413` has the JSON body and the headers of any other error.

What changes with it: global middleware sees oversized requests too, one to a path that no route matches gets a `404`, and on Bun `maxBodySize: false` is no limit, where `Bun.serve` kept its own of 128 MB. `bodyLimit: false` in `app.addRoute()` is no limit either: under `listen()` such a route was still held to the largest limit in the app. A body that a global middleware reads before the route is matched is held to that largest limit through `app.fetch` as well, where nothing held it. On Bun a chunked body under a `Host` that makes no URL is answered with a `400`.

`ListenInfo` has a `fetchBodyLimit`, the limit `fetch` itself holds a body to: a server adapter whose `maxBodySize` is not below it passes an oversized request on instead of refusing it. `applyBodyCeiling()` is no longer exported, since `app.fetch` counts the body by itself.
