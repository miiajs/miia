---
'@miiajs/uws-server': patch
---

uWebSockets.js is updated from v20.70.0 to v20.72.0. It now answers a request whose `Host` header holds a path, a query or a fragment with its own `400`, in both modes, where such a request reached the app before (routed by its request target, never by the `Host`).
