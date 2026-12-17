---
'@miiajs/serve-static': minor
---

Default answers follow RFC 9110 more closely:

- `Cache-Control`: with `maxAge: 0` a file and its `304` get `max-age=0`, where they had none, and the SPA fallback gets `no-cache`; both go out only when no middleware set a `Cache-Control`, so a global `no-store` still applies. `maxAge` above `0` keeps replacing the header on a file and its `304`, and no longer applies to a `416` or the fallback: a `416` and the trailing-slash `301` get `max-age=0` unless a middleware set one, and a fallback `index.html` stays `no-cache` under a year-long `maxAge`.
- The fallback ignores `Range` and `If-Range` and always goes out whole, without `Accept-Ranges`; `ETag`, `Last-Modified` and the `304` work as before.
- `.js`, `.mjs` and `.cjs` go out as `text/javascript; charset=utf-8` (RFC 9239) instead of `application/javascript`, and the built-in table knows 33 more extensions, among them `.webmanifest`, `.md`, `.vtt`, `.jxl`, `.heic`, `.m4a`, `.flac`, `.mov`, `.m3u8`, `.mpd`, `.glb` and `.7z`. Every `text/*` type and any type with a `+json` or `+xml` suffix gets `; charset=utf-8`. The Swagger UI files of `@miiajs/swagger` now go out as `text/javascript`; `swagger-initializer.js` keeps `application/javascript`.
- With `dotfiles: false`, `.well-known` as the first segment of the path is served (RFC 8615); a dotfile inside it and a `.well-known` deeper in the path are still a `404`, and a missing file there never gets the SPA fallback. `fallback: '.well-known/...'` no longer throws at startup.
- The `Location` of the trailing-slash redirect is always a path with one leading slash plus the query (`/static/docs/?v=1`), never a full URL built from the request's `Host`; `http://host//docs` on a mount at the root redirects to `/docs/`, not to the protocol-relative `//docs/`.
- A file URL with a trailing slash (`/static/app.js/`, `/static/app.js%2F`) is a `404`, where it served the file; a directory with one still serves its index.
- `Range` is parsed as RFC 9110 §14.1.1 defines it: the unit `bytes` in any case, positions of digits only (`bytes=1a-2` or `bytes=+1-2` is ignored and the whole file goes out), `bytes=-0` and `bytes=0-` on an empty file answer `416`, a non-zero suffix on an empty file the whole, empty `200`.
