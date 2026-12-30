# @miiajs/rate-limit

## 0.10.1

## 0.10.0

## 0.9.0

### Minor Changes

- [`f16fbc1`](https://github.com/miiajs/miia/commit/f16fbc1e2f12ee5bc5ae28857d61ccbb2199358b) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - `configure()` takes `{ global: true }` in its second argument (`{ name?, global? }` for drizzle, papr, mongoose and messaging) and declares its `exports`, which decide what other modules see of it:

  - `ConfigModule`, `JwtModule` and `SwaggerModule` export `ConfigService`, `JwtService` and `SwaggerService`; `RateLimitModule` exports the options its guards read
  - `DrizzleModule`, `PaprModule` and `MongooseModule` export the db / connection token, papr and mongoose also the internals their `register()` models resolve; `MessagingModule` exports its bus
  - papr and mongoose `register()` exports its models, and its module is named `PaprModule.register([users])` / `MongooseModule.register([User])` in errors and the start-up log

  Breaking: messaging checks the `bus` of every `@On` against the `MessageBus` instances of the app instead of the container. A bus token overridden with a plain object no longer counts as a bus, so an `@On` that targets it fails at startup - replace the bus through its configuration, or override the token with a factory that builds a `MessageBus` (or a subclass) under the same name.

- [`c0b1422`](https://github.com/miiajs/miia/commit/c0b1422b885574d3d604f5cfbe3c72e997967895) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Option tokens are typed `createToken()` objects and stay inside their packages. "No provider" errors name the module to import: `JwtService is provided by JwtModule.configure()`, likewise for `ConfigService` and `SwaggerService`, and for the JWT and Swagger options when the service is provided without its module. Breaking:

  - `JWT_OPTIONS`, `RATE_LIMIT_OPTIONS` and `SWAGGER_OPTIONS` are no longer exported - configure the packages through `JwtModule.configure()`, `RateLimitModule.configure()` and `SwaggerModule.configure()`
  - `ConfigService` is no longer registered under the string `'ConfigService'` - resolve it by the class

### Patch Changes

- [`cef184d`](https://github.com/miiajs/miia/commit/cef184d90c66cfd4a7332f28a8921d1dd13a4f9c) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Guards and `Resolver` are checked against module boundaries. A guard declared in a module's `providers` is a provider: a controller in another module uses it once that module exports it and the controller's module imports it, and one passed to `app.useGuard()` must be visible from the root. A guard no module declares - a class put straight into `@UseGuard()` or `app.useGuard()`, `AuthGuard(...)`, `@RateLimit()` - is built once, and what it injects is checked from the module of every controller that uses it, and from the root when it is global. The violations join the start-up report:

  ```text
  AuthGuard(JwtAuth) (guard of UsersController in UsersModule) injects JwtAuth (AuthModule):
    - add JwtAuth to AuthModule `exports`
    - add AuthModule to UsersModule `imports`
  ```

  `inject(Resolver)` returns a resolver bound to the module of the provider that injects it (a factory's `resolve(Resolver)` too, with the host of a `configure()` result); `app.get(Resolver)`, `TestApp.resolve(Resolver)`, `app.provide()` providers and guards no module declares get the one bound to the root. An override of `Resolver` stays one fake for every module. The auth and rate-limit guard classes are named for these messages: `AuthGuard(JwtAuth, ApiKeyAuth)`, `RateLimitGuard`, `RateLimitGuard({...})` and `@RateLimit({...})` - the policy is never printed. Breaking:

  - `Resolver.has()` is `false` for a token the module of the resolver cannot see, and `resolve()` / `resolveOptional()` of one is a boundary violation - in the start-up report during startup, thrown at once after it (`Resolver of PluginsModule resolved ReportsService (ReportsModule), which PluginsModule cannot see:`); `resolveOptional()` returns `null` only for a token nothing registers
  - `Resolver` throws for a request-scoped token even while `ctx.resolve()` builds a request-scoped provider - inject it there instead
  - a guard no module declares fails startup when a module whose controllers use it, or the root for a global one, cannot see what it injects - typically an auth provider: make the module that declares it `global` and export it
  - a guard from the `providers` of one module used by a controller of another fails startup unless it is exported and imported, and so does a guard in `app.useGuard()` that only a module's `providers` declare, until a module passed to `app.register()` exports it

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

- [`ffb749d`](https://github.com/miiajs/miia/commit/ffb749d51d6908f8e44bf69263716d6924a694ce) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Fix five accuracy problems in the OpenAPI document generated by `@miiajs/swagger`.

  **Guards declare their own rejection codes.** Every route with any guard used to get a blanket
  `403 Forbidden`, even when the guard rejects with 401 or 429. A guard class now states its
  statuses through the new `GUARD_RESPONSES` symbol from `@miiajs/core`
  (`static [GUARD_RESPONSES] = [401]`, or `[{ status: 403, description: '...' }]`, typed as
  `GuardResponseDeclaration`), and a guard without the marker adds no responses at all.
  `AuthGuard` from `@miiajs/auth` declares 401 and the `@miiajs/rate-limit` guards declare 429,
  so both work without any user action. `@SkipGuard(...)` and `@SkipRateLimit()` drop the guard's
  responses along with the guard, and the builder now also sees global guards from
  `app.useGuard()` (via the new `Router.globalGuards`), which it previously ignored entirely.

  **Default success response.** The implicit 201-for-POST / 200-otherwise response was only
  suppressed by an explicit `@ApiResponse` of the _same_ status, so a `POST` documented with
  `@ApiResponse(200)` emitted both 200 and 201. Any explicit 2xx or 3xx response now replaces
  the default.

  **Default response body.** The default always drew a `application/json` body and described
  every status as `OK`. The description now comes from the status table (204 -> `No Content`)
  and `content` is attached only for 2xx statuses other than 204 and 205, so `@Status(204)`
  routes and redirects no longer carry a phantom JSON body.

  **Schema conversion.** When a schema can export JSON Schema itself (`toJSONSchema()` in zod 4,
  `toJsonSchema()` elsewhere), that output is used instead of the package's own walk. `.pipe()`
  and `.transform()` no longer collapse to `{ type: 'object' }`, `z.literal()` works on zod 4,
  and nullable becomes `anyOf` instead of `type: [...]`. A string carrying a `format` is documented
  by that format alone, without the regex Zod ships next to it, because Swagger UI generates its
  example from `pattern` and would render an unreadable one; a `pattern` written by hand with
  `.regex()` has no `format` beside it and is kept. Request
  bodies and parameters are converted from the input side of the schema, responses from the
  output side, with `format` carried over from the output side so
  `z.string().trim().toLowerCase().pipe(z.email())` stays `{ type: 'string', format: 'email' }`.
  Detection is duck-typed - zod is not a dependency of the package - and zod 3 plus raw JSON
  Schema objects keep going through the existing converter.

  **`$defs` and recursive schemas.** Schemas tagged with `.meta({ id })` and self-referencing
  schemas produced dangling `#/$defs/...` and `#` pointers. They are now lifted into
  `components.schemas` with the references rewritten; colliding names are suffixed with
  `_Input` / `_Output`.

  Existing users will see their generated spec change: 403 entries disappear from routes whose
  guards do not declare one, guard-driven 401/429 entries appear where they belong, duplicate
  success responses collapse to a single entry, 204 and redirect responses lose their JSON body,
  and schemas converted through the native exporter are described more precisely than before.
  Two things stay outside the document by design: a guard registered with `app.useGuard()` after
  `app.init()` (the spec is serialized once in `onReady`) and the perimeter `rateLimit()`
  middleware, which carries no metadata to read - only the guard layer is documented.

## 0.4.0

## 0.3.0

### Minor Changes

- [`cdb17d8`](https://github.com/miiajs/miia/commit/cdb17d8fe4612fdf0f803ff197bf6cdc7cfe5675) Thanks [@RuslanMatiushev](https://github.com/RuslanMatiushev)! - Add `@miiajs/rate-limit`: fixed-window rate limiting with a guard flow and a perimeter middleware.

  The primary path is the guard flow: `RateLimitModule.configure({ limit, window })` plus
  `app.useGuard(RateLimitGuard)` for app-wide enforcement, with `@RateLimit(policy)` and
  `@SkipRateLimit()` for per-route control. `@RateLimit` uses replacement semantics, the same
  precedence as `@BodyLimit` (method > class > global) - a decorated route keeps its own bucket
  and does not consume the global quota; `@SkipRateLimit()` disables limiting on its scope. The
  `rateLimit()` middleware is the perimeter form: standalone (no DI) and the only layer that
  covers unmatched routes (404s). Both wrap the same `RateLimiter` core (Upstash-style
  `limit(key)` result object), share a pluggable `RateLimitStore` contract whose `increment()`
  counts the hit and decides blocking atomically (ready for a future Redis Lua store), ship an
  in-memory `MemoryStore`, support `blockDuration` bans, and emit draft-6 `RateLimit-*` headers
  (`legacy` / `false` modes available) with `Retry-After` on 429.

  `blockDuration` also supports optional geometric backoff: `blockBackoff` grows the ban per repeat
  offence (`blockDuration`, `blockDuration × blockBackoff`, ...) up to `maxBlockDuration`, with strikes
  that reset after a `strikeReset` grace period measured from the end of the block. It is opt-in
  (`blockBackoff` defaults to `1`); values above `1` require `maxBlockDuration` to bound escalation.

  To support client keying, `@miiajs/core` gains `ctx.conn` (`ConnInfo` - lazy transport-level
  connection info) and `ctx.ip`, plus a `trustProxy: boolean | string | string[]` app option
  (leftmost `X-Forwarded-For`, a vendor header like `cf-connecting-ip`, or a priority list).
  `@miiajs/node-server` and `@miiajs/uws-server` populate the client address in both optimized
  and native modes. Core also adds `TooManyRequestsException` (429) and a `ip` option on
  `TestApp.request()` for faking the client address in tests.
