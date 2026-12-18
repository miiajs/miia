---
'@miiajs/serve-static': minor
---

The static handler caches what it resolves. The first request for a path runs `realpath()` and the symlink check once and keeps the file it found with its `ETag`, `Last-Modified`, size and `Content-Type`; every request still runs one `stat()` on that file, so a changed or deleted file is seen at once. A path that resolves to nothing is not cached, so a file added while the app runs is served at once, and concurrent first requests for a path share one lookup.

- The new `cache` option takes `false` (resolve the path on every request) or `{ ttl, maxEntries, memoryFileSize, memoryBudget }`: a cached path is re-resolved in the background every `ttl` milliseconds (default `10000`; with `Infinity` a symlink changed inside `root` is never seen), up to `maxEntries` paths are kept (default `10000`, the oldest goes first), and the bytes of files up to `memoryFileSize` stay in memory (default `0`, off) within `memoryBudget` (default 32 MiB). A `ttl` of `0` or below throws a `TypeError` that points to `cache: false`.
- The body goes out as `Bun.file()` on Bun, sliced for a `206`; on Node and Deno a file up to 512 KiB is read whole and a larger one or a range is streamed with `node:fs`. A file that is read whole and vanishes after the `stat` is a `404`, with none of its headers.
