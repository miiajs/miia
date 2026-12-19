---
'@miiajs/serve-static': minor
---

Six new options:

- `extensions: ['html']` serves `/about` from `about.html` when there is no file `about` and no directory `about/` with an index; only for a path with no extension and no trailing slash, so `/about/` never serves `about.html`. A name that is empty or holds `/`, `\` or another `.` throws a `TypeError` at startup.
- `redirect: false` serves the index of a directory without the trailing slash, the mount root included, instead of the 301.
- `notFound: '404.html'` answers every 404 of the handler - a missing file, the dotfile guard, a `..` path - with that file and status 404, after the SPA fallback; it goes out with `Cache-Control: no-cache` unless a middleware set one, and without `ETag`, `Last-Modified`, `304` or `Range`. It is checked against the dotfile guard at startup, like `fallback`.
- `cacheControl: (path) => string | null` sets the `Cache-Control` of each file from its path inside the mount (`assets/app.js`, `docs/index.html`), in place of `maxAge`; `null` sends none. It is called once per cached entry and does not apply to a `416`, a redirect, the fallback or the 404 page.
- `immutable: true` adds `immutable` to the `Cache-Control` of a `maxAge` above `0`.
- `precompressed: true` sends a ready `.br`, `.zst` or `.gz` file next to the one requested when `Accept-Encoding` accepts its coding, in that order, with its own `ETag`, `Content-Length` and `Last-Modified`; every answer for such a file carries `Vary: Accept-Encoding`, appended to a `Vary` a middleware set. A request with a `Range` header, a variant that is missing or older than the file, and one that vanishes before it is read get the file itself.
