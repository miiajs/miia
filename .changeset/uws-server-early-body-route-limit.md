---
'@miiajs/uws-server': patch
---

A chunked body that arrived whole before the route was matched - behind a global middleware that awaits something first - is held to the route's limit. It was counted only against the ceiling: the bytes were already in the stream when `@miiajs/core` lowered the limit, so up to `bodyHighWaterMark` of them passed a smaller `@BodyLimit`.
