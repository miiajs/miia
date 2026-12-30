# @miiajs/serve-static

## 0.10.1

## 0.10.0

### Minor Changes

- [`136d1b7`](https://github.com/miiajs/miia/commit/136d1b7d7723fd6f9d706b466d127761c168d967) Thanks [@matiushev](https://github.com/matiushev)! - The static handler caches what it resolves. The first request for a path runs `realpath()` and the symlink check once and keeps the file it found with its `ETag`, `Last-Modified`, size and `Content-Type`; every request still runs one `stat()` on that file, so a changed or deleted file is seen at once. A path that resolves to nothing is not cached, so a file added while the app runs is served at once, and concurrent first requests for a path share one lookup.

  - The new `cache` option takes `false` (resolve the path on every request) or `{ ttl, maxEntries, memoryFileSize, memoryBudget }`: a cached path is re-resolved in the background every `ttl` milliseconds (default `10000`; with `Infinity` a symlink changed inside `root` is never seen), up to `maxEntries` paths are kept (default `10000`, the oldest goes first), and the bytes of files up to `memoryFileSize` stay in memory (default `0`, off) within `memoryBudget` (default 32 MiB). A `ttl` of `0` or below throws a `TypeError` that points to `cache: false`.
  - The body goes out as `Bun.file()` on Bun, sliced for a `206`; on Node and Deno a file up to 512 KiB is read whole and a larger one or a range is streamed with `node:fs`. A file that is read whole and vanishes after the `stat` is a `404`, with none of its headers.

- [`ff96f3b`](https://github.com/miiajs/miia/commit/ff96f3b75d41d6d7790e6ab8278b9bc6ddaa7a1d) Thanks [@matiushev](https://github.com/matiushev)! - The static handler writes its answer to `ctx.res` instead of returning a `Response`, so `createStaticHandler()` now returns `(ctx: RequestContext) => Promise<void>`. Headers that middleware put on `ctx.res` - CORS, a request id, `Cache-Control`, cookies - now go out with the file, the `304`, the `416` and the trailing-slash redirect, where a returned `Response` left them out, and a header serve-static sets itself replaces one of the same name, except its default `Cache-Control`, which goes out only when none is set, and `Vary`, which it appends to. A session middleware's `Set-Cookie` is therefore on every file, a global `Cache-Control: no-store` applies to the files when `maxAge` is `0`, and a `Content-Encoding` set before `next()` labels the raw file as encoded.

- [`8a5a373`](https://github.com/miiajs/miia/commit/8a5a3730254fec88036202b7138628b621d2d150) Thanks [@matiushev](https://github.com/matiushev)! - Default answers follow RFC 9110 more closely:

  - `Cache-Control`: with `maxAge: 0` a file and its `304` get `max-age=0`, where they had none, and the SPA fallback gets `no-cache`; both go out only when no middleware set a `Cache-Control`, so a global `no-store` still applies. `maxAge` above `0` keeps replacing the header on a file and its `304`, and no longer applies to a `416` or the fallback: a `416` and the trailing-slash `301` get `max-age=0` unless a middleware set one, and a fallback `index.html` stays `no-cache` under a year-long `maxAge`.
  - The fallback ignores `Range` and `If-Range` and always goes out whole, without `Accept-Ranges`; `ETag`, `Last-Modified` and the `304` work as before.
  - `.js`, `.mjs` and `.cjs` go out as `text/javascript; charset=utf-8` (RFC 9239) instead of `application/javascript`, and the built-in table knows 33 more extensions, among them `.webmanifest`, `.md`, `.vtt`, `.jxl`, `.heic`, `.m4a`, `.flac`, `.mov`, `.m3u8`, `.mpd`, `.glb` and `.7z`. Every `text/*` type and any type with a `+json` or `+xml` suffix gets `; charset=utf-8`. The Swagger UI files of `@miiajs/swagger` now go out as `text/javascript`; `swagger-initializer.js` keeps `application/javascript`.
  - With `dotfiles: false`, `.well-known` as the first segment of the path is served (RFC 8615); a dotfile inside it and a `.well-known` deeper in the path are still a `404`, and a missing file there never gets the SPA fallback. `fallback: '.well-known/...'` no longer throws at startup.
  - The `Location` of the trailing-slash redirect is always a path with one leading slash plus the query (`/static/docs/?v=1`), never a full URL built from the request's `Host`; `http://host//docs` on a mount at the root redirects to `/docs/`, not to the protocol-relative `//docs/`.
  - A file URL with a trailing slash (`/static/app.js/`, `/static/app.js%2F`) is a `404`, where it served the file; a directory with one still serves its index.
  - `Range` is parsed as RFC 9110 §14.1.1 defines it: the unit `bytes` in any case, positions of digits only (`bytes=1a-2` or `bytes=+1-2` is ignored and the whole file goes out), `bytes=-0` and `bytes=0-` on an empty file answer `416`, a non-zero suffix on an empty file the whole, empty `200`.

- [`aaf1084`](https://github.com/miiajs/miia/commit/aaf1084385f84d0bbafffd2da9d00916fe4e52fe) Thanks [@matiushev](https://github.com/matiushev)! - Six new options:

  - `extensions: ['html']` serves `/about` from `about.html` when there is no file `about` and no directory `about/` with an index; only for a path with no extension and no trailing slash, so `/about/` never serves `about.html`. A name that is empty or holds `/`, `\` or another `.` throws a `TypeError` at startup.
  - `redirect: false` serves the index of a directory without the trailing slash, the mount root included, instead of the 301.
  - `notFound: '404.html'` answers every 404 of the handler - a missing file, the dotfile guard, a `..` path - with that file and status 404, after the SPA fallback; it goes out with `Cache-Control: no-cache` unless a middleware set one, and without `ETag`, `Last-Modified`, `304` or `Range`. It is checked against the dotfile guard at startup, like `fallback`.
  - `cacheControl: (path) => string | null` sets the `Cache-Control` of each file from its path inside the mount (`assets/app.js`, `docs/index.html`), in place of `maxAge`; `null` sends none. It is called once per cached entry and does not apply to a `416`, a redirect, the fallback or the 404 page.
  - `immutable: true` adds `immutable` to the `Cache-Control` of a `maxAge` above `0`.
  - `precompressed: true` sends a ready `.br`, `.zst` or `.gz` file next to the one requested when `Accept-Encoding` accepts its coding, in that order, with its own `ETag`, `Content-Length` and `Last-Modified`; every answer for such a file carries `Vary: Accept-Encoding`, appended to a `Vary` a middleware set. A request with a `Range` header, a variant that is missing or older than the file, and one that vanishes before it is read get the file itself.

### Patch Changes

- [`6f7587a`](https://github.com/miiajs/miia/commit/6f7587a3b16e6728b21930969b82c313d3d9feaa) Thanks [@matiushev](https://github.com/matiushev)! - A file stream was left open when writing the file's headers threw. A `getMimeType()` or `cacheControl()` value with a control character makes the header write throw once the file is open, and the request ends in a `500`; when the body was a `node:fs` stream - a file above 512 KiB or a range on Node and Deno, a large file under a `Range` the answer does not honour on Bun - nothing cancelled it, so it kept its file descriptor and enough such requests ran the process out of them (`EMFILE`). The stream is now cancelled before the error goes on.

## 0.9.0

### Patch Changes

- [`07bd7fd`](https://github.com/miiajs/miia/commit/07bd7fda677fab361dfb39771555b93ad07e8354) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - A 404 from the static handler reads like the router's own: `Cannot GET /static/missing.txt`. It used to carry the absolute request URL, including whatever `Host` header the client sent, and always said `GET`, also for `HEAD`.

- [`07bd7fd`](https://github.com/miiajs/miia/commit/07bd7fda677fab361dfb39771555b93ad07e8354) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Files whose names need percent-encoding in a URL are served. The router hands the wildcard over still encoded, so `GET /static/hello%20world.txt` looked for a file literally named `hello%20world.txt` and answered 404; the same for any non-ASCII name. The path is now decoded before the dotfile and traversal checks, which run on the decoded form. Malformed percent-encoding or an encoded NUL answers 400.

- [`07bd7fd`](https://github.com/miiajs/miia/commit/07bd7fda677fab361dfb39771555b93ad07e8354) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - `etag: false` turns conditional GET off, as documented. It used to stop sending `ETag` and `Last-Modified` but still answered 304 to a client's `If-None-Match` or `If-Modified-Since`; those headers are now ignored and the file is sent.

- [`b88e9cc`](https://github.com/miiajs/miia/commit/b88e9ccdb4662d7195c0ba7beff3fec17ba2436f) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - A request whose `Host` header makes no URL is served instead of answered with a 500. Bun hands such a request (`Host: x/y`) over with a relative `req.url`, and node-server in `mode: 'optimized'` keeps a `Host` like `x:99999` in it; `new URL(req.url)` threw on both when the handler built a 404 or a trailing-slash redirect. The path is now read from the url either way, and the redirect for such a request carries a path-only `Location` (`/static/docs/?v=1`).

- [`7ff792b`](https://github.com/miiajs/miia/commit/7ff792bb0d238fba145de7fac5332f504a938838) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - The path check that keeps a request inside `root` wants a separator after it, so a sibling directory whose name starts with the root's (`public2` next to `public`) is turned away before any filesystem call, as the docs say. Only the `realpath()` check stood behind it, and that one looks at where a path leads: with `dotfiles: true`, a `..` path into such a sibling was served when a symlink there led back into the root.

- [`07bd7fd`](https://github.com/miiajs/miia/commit/07bd7fda677fab361dfb39771555b93ad07e8354) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - The `index` file is served for subdirectories too, as "index file for directory requests" says: `GET /static/docs/` answers `docs/index.html`, and `GET /static/docs` redirects (301) to the slashed URL first, as the mount root does. Only the mount root had it - a subdirectory answered 404. A directory without an index file behaves as before (SPA fallback, else 404), and `index: false` turns both off.

## 0.8.0

### Patch Changes

- [`36d1f60`](https://github.com/miiajs/miia/commit/36d1f6056e2e19e7fec5d26c25ebc7a43693bdc9) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Lower the runtime floors to what the packages need.

  Node moves from `24.18.1` to `22.12.0`. Nothing in the packages needs Node 24. 22.12.0 is the first
  22.x release where `require(esm)` is on by default, so CommonJS code can `require()` these ESM-only
  packages, and it is the floor `papr@17` declares. The old floor tracked the 24.17.0 and 24.18.1
  security releases; `engines` cannot enforce a patch level, so that advice now lives in `SECURITY.md`.

  Deno moves from `2.6.1` to `2.0.0`, with two exceptions. Projects that `@miiajs/cli` runs on Deno
  need 2.4.0, the first release with the `--sloppy-imports` flag the CLI passes. `@miiajs/serve-static`
  needs 2.5.0: on 2.0 through 2.4 Deno's `Readable.toWeb` throws an uncaught error once a file has been
  sent and takes the process down.

  `@miiajs/uws-server` now declares Node.js 22, 24 and 26 only, with no Bun or Deno range:
  uWebSockets.js ships binaries for those three lines and never loaded anywhere else.
  `@miiajs/node-server` drops its Deno range: Deno apps listen through `Deno.serve` and never need the
  adapter, and it is not tested there.

  Bun stays at `1.4.0`.

  The documented TypeScript requirement moves from 5.7 to 6.0. The `ES2025` target that the docs and
  `miia new` use does not exist before TypeScript 6.0, so 5.7 through 5.9 never worked with that setup.

## 0.7.0

## 0.6.1

## 0.6.0

### Minor Changes

- [`fafb103`](https://github.com/miiajs/miia/commit/fafb1036bb5e7658fd7971d380e321c0e080798e) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Raise the Bun floor from `1.3.11` to `1.4.0`.

  Bun 1.4 makes `Bun.serve` pause a `ReadableStream` request body when the consumer stops draining it, so
  a stalled handler now holds the client back instead of letting the runtime buffer the upload. That is
  what the streaming contract in `@miiajs/multipart` describes, and on 1.3 it was only true of Deno and
  `@miiajs/node-server`.

  Two further behaviours were measured as fixed on 1.4.0 but are not part of Bun's published release
  notes, so treat them as observations rather than guarantees: `maxRequestBodySize` now also rejects a
  body sent without a `Content-Length`, and a connection survives a response written before the request
  body was drained - on 1.3 the next request on that connection came back as an empty `400`.

  The `Readable.fromWeb` workaround the multipart docs carried is gone with the floor: on 1.3.12 it never
  settled once the web stream errored, and on 1.4.0 it rejects like Node does.

- [`44f697d`](https://github.com/miiajs/miia/commit/44f697dd16deaf58c8af37269405ac961967c76f) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Raise the Node floor from `22.22.1` to `24.18.1`.

  The floor lands on that release rather than on `24.0.0` because 24.17.0 and 24.18.1 were both security
  releases, and what they fix is what a framework that is itself an HTTP server runs on: hostname
  normalization for TLS server identity checks, two high-severity http2 fixes covering header memory
  retention in session accounting and a deferred rst stream, response queue poisoning in `http.Agent`,
  and a refusal for requests that exceed the maximum header count. 24.18.1 also carries llhttp 9.4.3 and
  undici 7.29.0.

  The 24 line itself marks `require(esm)` and the module compile cache stable and raises the default
  `Buffer.poolSize` to 64 KiB.

  `@miiajs/uws-server` is unaffected by the move: uWebSockets.js 20.69.0 ships a `137` binary, so Node 24
  already loaded it.

  Types stay on `@types/node@^24.13.3`, which is where DefinitelyTyped ended the 24 line. The APIs added
  in 24.16 through 24.19 - `req.signal` on `IncomingMessage`, the `httpValidation` server option,
  `blob.textStream()` - are there at runtime but carry no type definitions yet.

## 0.5.0

### Minor Changes

- [`17f89f2`](https://github.com/miiajs/miia/commit/17f89f23b85be69cbc5d28f3bed34ce5a938efb3) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Add an app-level global prefix that mounts the whole app under a path segment without changing
  what it documents.

  **`new Miia({ globalPrefix: '/api' })`.** The prefix is prepended in `Router.add()`, so it applies
  to everything registered through the router - controller routes, `app.addRoute()`, and the wildcard
  route installed by `serveStatic()`. `'api'`, `'/api'`, and `'/api/'` are normalized to the same
  value; a prefix containing `*`, `:`, `?`, `#`, or whitespace throws a `TypeError`, because `*`
  would collapse the route table onto a single wildcard slot and `:` would inject a parameter segment
  into every path. Start-up route logs print the prefixed path, so `Mapped {/api/users, GET}` matches
  what the server actually serves.

  **The constructor option is the only form.** MiiaJS resolves routes eagerly at `register()` /
  `addRoute()` rather than at `listen()`, so a prefix assigned after a route exists would apply to
  later routes only. It throws instead, with a message pointing at the constructor option. There is no
  `Miia.setGlobalPrefix()` method: it would add no capability the constructor lacks, while carrying the
  name of Nest's method and the opposite ordering contract. The check lives in the `Router.globalPrefix`
  setter, so every path into it is guarded.

  **The prefix stays out of the OpenAPI spec.** It never reaches `RESOLVED_PREFIX`, so
  `@miiajs/swagger` keeps documenting `/users` while the app serves `/api/users` - the opposite of
  `@Module({ prefix })`, which is part of the resolved controller path and does appear in `paths`.
  Write the base URL including the prefix into `servers` yourself, otherwise "Try it out" in Swagger
  UI sends the request to the unprefixed path. Swagger's own endpoints now register with
  `skipGlobalPrefix: true` and stay at their configured `path` / `uiPath`.

  **Escape hatches.** The options object `app.addRoute()` takes carries a `skipGlobalPrefix` flag, so a
  route that must answer at a fixed URL - a health check, a platform probe - opts out with
  `app.addRoute('GET', '/health', handler, { skipGlobalPrefix: true })`. `Router.add()` takes the same
  options for routes registered from a provider's `onReady()` the way swagger does.

  `@miiajs/serve-static` grows a matching `skipGlobalPrefix` option, forwarded to the wildcard route it
  registers. Without it, `new Miia({ globalPrefix: '/api' })` plus `serveStatic(app, '/', './dist')`
  moves a root-mounted SPA to `/api/*`, where the browser never looks for it. The flag lives on a new
  exported `ServeStaticMountOptions` type, which `serveStatic()` takes; `createStaticHandler()` keeps
  taking `ServeStaticOptions`, which has no mount of its own to move.

  `@miiajs/testing` gets a `TestApp.setGlobalPrefix()` builder method - `TestApp` has one even though
  `Miia` does not, because a test app is assembled through a builder rather than constructed directly.
  Safe to call before `compile()`, since modules are registered there.

  Path resolution is unchanged for apps that do not set a prefix: without one, `Router.add()` stores
  exactly the path it stored before.

## 0.4.0

## 0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies:
  - @miiajs/core@0.2.0

## 0.1.1

### Patch Changes

- [`766e8a0`](https://github.com/miiajs/miia/commit/766e8a03510713f2a7948c9f4048ea1905b325ee) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Fix `workspace:*` leaking into published packages.

  The `0.1.0` release published `"@miiajs/core": "workspace:*"` (and other internal `@miiajs/*` deps) into the npm registry, causing `yarn add @miiajs/<pkg>` to fail with `Couldn't find any versions for @miiajs/core that matches workspace:*`. `changeset publish` invokes `npm publish` under the hood, and npm does not resolve the workspace protocol when the lockfile is `bun.lock`.

  Internal `@miiajs/*` dependencies are now declared as `peerDependencies` (`^0.1.0`, plain semver) plus `devDependencies` (`workspace:*` for local linking). This is the canonical pattern for framework plugins (NestJS-style):

  - Guarantees a single `@miiajs/core` instance in the consumer's `node_modules` (required for DI and decorator metadata to work).
  - Lets the consumer control the `@miiajs/core` version they install.
  - Eliminates `workspace:*` from the published `package.json` `dependencies`.

  Affected packages: `auth`, `config`, `drizzle`, `jwt`, `messaging`, `messaging-redis`, `mongoose`, `papr`, `serve-static`, `swagger`.

- Updated dependencies [[`766e8a0`](https://github.com/miiajs/miia/commit/766e8a03510713f2a7948c9f4048ea1905b325ee)]:
  - @miiajs/core@0.1.1

## 0.1.0

### Patch Changes

- Updated dependencies [[`bf9132d`](https://github.com/miiajs/miia/commit/bf9132d16ee802cf1880a61ffd6fa018ee4d9e89)]:
  - @miiajs/core@0.1.0
