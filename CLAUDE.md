# MiiaJS

Lightweight, decorator-driven HTTP framework for TypeScript. Inspired by Angular/NestJS architectural ideas - decorator-driven DI, controllers, modules - Koa's onion-model middleware, and Hono's multi-runtime, lightweight philosophy. Built from scratch on modern standards.

## Philosophy

- **Web Standards first** - Request/Response API, no Express/Fastify lock-in
- **TC39 native decorators** - no reflect-metadata, no experimental flags
- **ESM-only** - ES2025 target, `nodenext` module resolution, `verbatimModuleSyntax`
- **Runtime-agnostic** - Bun, Deno natively; Node.js via node-server (uWebSockets via the experimental uws-server)
- **Runtime defects: work around only when it pays** - a defect of Deno, Bun, uWS or Node is worked around only when it would otherwise crash the process, leak memory or hang, or when the workaround is cheap (a few lines, nothing on the hot path); the rest is documented and reported upstream. Defects of our own adapters are fixed
- **Minimal abstractions** - Koa-style middleware replaces interceptors/pipes/filters. One concept, full power
- **Module boundaries over one container** - per-app container; `imports` / `exports` / `global` checked at startup, nothing global by default
- **Lightweight schemas** - use Drizzle/Papr/Mongoose schemas directly, no decorator-based ORM layer

## Monorepo structure

```
packages/
  core/          - DI, decorators, router, middleware, exceptions, response, cors, logger
  config/        - ConfigModule, ConfigService, validated env via Zod
  serve-static/  - Static file serving (Range, ETag, charset, SPA fallback, dotfile guard, path cache, clean URLs, precompressed files, 404 page)
  node-server/   - Node.js HTTP server
  uws-server/    - uWebSockets.js HTTP server; experimental, versioned on its own outside the changesets fixed group
  auth/          - AuthProvider interface, AuthGuard, token extractors
  jwt/           - JwtModule + JwtService (sign/verify via jose)
  rate-limit/    - Fixed-window rate limiting: rateLimit middleware, RateLimitGuard, @RateLimit/@SkipRateLimit, pluggable stores
  multipart/     - Streaming multipart/form-data: @Multipart, ctx.parts, ctx.form(), form validation via route body schema
  drizzle/       - Drizzle ORM integration (postgres/mysql/sqlite)
  papr/          - MongoDB integration via Papr
  mongoose/      - MongoDB integration via Mongoose
  swagger/       - OpenAPI 3.1 spec generation, Swagger UI serving
  messaging/         - Decorator-driven message bus (event-bus pattern), typed event contracts (defineEvent), retry, DLQ, idempotency, named buses, W3C tracing
  messaging-redis/   - Redis Streams transport for messaging (consumer groups, PEL-backed retry)
  testing/       - TestApp harness for integration tests
  cli/           - CLI: new, add, generate, dev, build, start, check; project templates in cli/templates/
  create-miia/   - bun create miia / npm create miia: runs miia new
examples/
  drizzle-app/   - CRUD with Drizzle + PostgreSQL
  papr-app/      - CRUD with Papr + MongoDB
  mongoose-app/  - CRUD with Mongoose + MongoDB
  full-app/      - Full stack example using auth, drizzle, jwt, swagger, serve-static, multipart
  messaging-app/ - Event-driven orders flow with @miiajs/messaging + Redis Streams transport
  uws-app/       - Minimal CRUD on @miiajs/uws-server (Node-only)
apps/
  website/       - Documentation site (Nuxt 4)
```

Benchmarks live in a separate repo: [github.com/miiajs/benchmarks](https://github.com/miiajs/benchmarks).

Implementation detail of a package lives in `packages/<name>/CLAUDE.md` (core, node-server, uws-server, cli, config, rate-limit, multipart, swagger, messaging), loaded when working in that package; this file keeps what holds across packages.

## Tooling

- **Package manager:** Bun (`bun install`, `bun add`)
- **Test runner:** Bun (`bun test`), tests import from `bun:test`
- **Build:** `tsc --build` with composite project references (`tsconfig.build.json`)
- **Formatter:** Biome - single quotes, trailing commas, semicolons as needed (`biome.json`)
- **Git hooks:** Lefthook - pre-commit auto-formats staged files with Biome and lints staged `apps/website` files with ESLint (`lefthook.yml`)
- **Root scripts:** `build`, `build:watch`, `clean`, `test`, `test:uws`, `test:node-server`, `typecheck` (+ `typecheck:tests` / `:examples` / `:templates`), `format`, `format:check`, `cli:e2e`, `changeset:status`, `release`

## Key patterns

### DI: per-app container with inject()

Each `Miia` instance owns its own `Container` - internal to core, not exported (core tests import it from `../src/di-container.js`). Use `inject(Token)` in a field initializer to resolve dependencies from the active container during class instantiation. Modules draw boundaries over that one container (see Module system below): what a provider may inject depends on its module's `imports` and the `exports` of those.

Tokens are classes (abstract ones included) or typed objects from `createToken<T>(name, { kind?, hint? })` - the value type flows from the token into `inject()` / `app.get()` / `ctx.resolve()` / `TestApp.override()`, `provider(token, factory, { scope?, deps?, shared? })` checks a factory provider against it, and `hint` (also `@Injectable({ hint })`) tells a "No provider" error which module provides the token and, when another token with the same label and hint is registered, says to register this one too if both are intended (defined twice on purpose), otherwise to deduplicate the package. `name` is the name the token was given (`''` for an unnamed connection or bus), `kind` what it is; messages show `kind(name)` - `MongooseModel(User)`, `drizzleDb()` - or the name alone without a kind, through the exported `formatToken()`, which reads `kind` only from token objects (a class prints its own name).

Three scopes: `singleton` (default), `transient` (new instance per resolve), `request` (one instance per HTTP request, kept on the request context and reached with `ctx.resolve(Token)`). Only another request-scoped provider may `inject()` a request-scoped one: a singleton that does fails at startup, a transient when constructed. `app.get()` throws for a request-scoped token, and `Resolver` always does, even inside a request. The built-in request-scoped `REQUEST_CONTEXT` is the context itself (`inject()` in a request-scoped class, `resolve()` in its factory) - `provide()` / `override()` of it and a module that declares it in `providers` throw (any other built-in a module declares keeps the built-in). `ctx.resolve()` of a request-scoped token after its request finished throws (`... was resolved after its request finished`), so a streaming response must resolve in the handler. Controllers and guards are built once and must be singletons.

Lifecycle hooks via duck-typing (no interface required), four of them: `onInit(): Promise<void>` called during `container.initAll()`, `onReady()` during `container.bootstrapAll()`, `onShutdown()` and then `onDestroy()` during `container.destroyAll()`. `onInit()` / `onReady()` run in dependency order - a singleton after the singletons it resolved while being constructed and those in its factory provider's `deps` (for a dependency the factory reaches lazily, e.g. through a lazy proxy), otherwise registration order - once per instance. Shutdown runs in reverse dependency order and in two phases: `onShutdown()` on every singleton (stop taking new work, wait for work in flight, stay usable), then `onDestroy()` on every singleton (release resources); a failing hook does not stop the rest. Transients get no hooks; request-scoped instances get only `onDestroy()`, at the end of their request (newest first, each error logged under `RequestScope`), and `app.destroy()` waits for those of requests that finished before it started, before `onShutdown()`. A `destroy()` called while one is running gets the same promise (`destroying`, cleared when it settles, so a later call runs again).

Request-scope mechanics and what the container keeps after start-up: `packages/core/CLAUDE.md`.

### Decorators: Symbol.metadata

`@Injectable`, `@Controller`, `@Module` store metadata via TC39 `Symbol.metadata` (polyfilled in `@miiajs/core`). No WeakMaps, no pending drain.

Metadata helpers: `getMeta()`, `setMeta()`, `pushMeta()`, `addToMapMeta()`, `setInMapMeta()`. A subclass's metadata inherits its parent's through the prototype chain, so the write helpers copy an inherited array/`Map` before writing (a subclass never changes its parent's metadata); a decorator writing `context.metadata[key]` by hand must do the same (`Object.hasOwn`, copy, write).

External packages use decorator creators for custom decorators:
- `createClassDecorator()` - class-level (e.g. `@ApiTag`)
- `createMethodDecorator()` - method-level (e.g. `@ApiOperation`)
- `createFieldDecorator()` - field-level
- `createDecorator()` - dual class/method (e.g. `@SkipGuard`, `@ApiSecurity`)

### Module system: @Module and dynamic modules

`@Module({ imports, controllers, providers, exports, global, prefix })` groups related functionality. Modules can import other modules recursively; a cycle in the module graph is fine for the loader, but circular imports between files hit the TDZ, so the edge of such a cycle is written `forwardRef(() => X)` on both sides (in `imports` and `exports`; the loader calls it once and expects a module class or a `configure()` result). An `undefined` in `imports` / `exports` throws `[Miia] X imports undefined (index N)` with that advice. `prefix` composes with controller prefixes via `joinPaths()`.

`app.register()` only collects modules: the graph is processed once, on the first `init()` / `app.get()` / `fetch()`, so the order of `register()` calls does not matter. After that point `register()` / `provide()` throw; `use()` / `useGuard()` / `addRoute()` throw once `init()` has started. A graph that failed to process rethrows its first error on every later `init()` / `app.get()`.

**Boundaries.** A token is visible from a module that declares it, imports a module that exports it (re-exports followed - `exports` may list imported modules), or when a `global: true` module exports it; built-ins and `app.provide()` tokens are visible to all. Requesters are checked from their module: every `inject()` / `injectOptional()` during construction, a factory's `resolve` (bound to its entry for life - a late call from a lazy proxy is checked from that entry too) and `deps` tokens. No module (`app.provide()`, a global guard no module declares) means the virtual root, which imports what `register()` got; a configured module's factories also see what its host sees. `injectOptional()` of a registered but invisible token is a violation, not `null`. During startup (`init()`: graph + `constructAll()`; `app.get()` before `init()`) violations go into one report (`[Miia] N module boundary violations:`, `Docs: /docs/core-concepts/modules#boundaries`) thrown before the first `onInit()`, or appended to whatever error ends startup (`Also found N ... so far`); either one leaves the app dead (every later `init()` / `get()` / `fetch()` rethrows it). After startup a violation throws at once. Not checked: `app.get()`, `TestApp.resolve()`, `ctx.resolve()` themselves (what they build is) and Discovery.

**Guards and `Resolver` across boundaries.** A guard in `providers` is a provider: the module of a controller that uses it must see the guard class (`UsersController (UsersModule) uses PostsGuard (PostsModule):`), and one in `app.useGuard()` must be visible from the root (`exports` of a module passed to `register()`). A guard no module declares (`AuthGuard(...)`, `@RateLimit`, a bare class in `@UseGuard` / `useGuard()`) is one instance: what it injects is checked from the module of every controller that uses it - `AuthGuard(JwtAuth) (guard of UsersController in UsersModule) injects JwtAuth (AuthModule):` - and from the root for `useGuard()`; a guard from `app.provide()` is visible to all. `inject(Resolver)` (and a factory's `resolve(Resolver)`) returns a resolver bound to the requester's module: `has()` is registered and visible, `resolve()` / `resolveOptional()` of a registered token the module cannot see is a violation, unregistered -> `null` for `resolveOptional()`. Requesters without a module, guards no module declares and `app.get(Resolver)` / `TestApp.resolve(Resolver)` get the built-in one, bound to the root. An override of `Resolver` replaces the built-in entry and is one fake for every module. Not covered: what a guard no module declares reaches through another such guard, and a guard built with `new` outside the container.

Dynamic module pattern for runtime configuration:
```ts
DrizzleModule.configure((resolve) => {
  const config = resolve(ConfigService)
  return { dialect: 'postgres', connection: { url: config.getOrThrow('DATABASE_URL') } }
})
```
`configure()` returns a `ConfiguredModule` - a module class with extra providers, `exports` (without them it exports nothing) and `global`, merged with the class's own `@Module`. Packages take `{ global: true }` in the second argument of `configure()`; a feature module reaches a non-global unnamed configuration with a bare `imports: [XModule]`. `register()` adds schemas/models to an existing module's registry.

A configured module's identity is the pair (class, `name`), labelled `X (name 'n')` in errors and in the start-up `dependencies initialized` log: a bare `imports: [XModule]` anywhere resolves to the unnamed configured one regardless of order, and two configurations of one pair throw `[Miia] X is configured twice (A, B)`. One `configure()` result has one host - the module whose `imports` hold it, or `register()`: the same object imported by two modules throws `[Miia] The same configured module X is imported by A and B` (import it once and re-export it, or make it global). A class configured under several names shares its own `@Module` parts: its `providers` are one container entry owned by every name, and every check of what it injects runs from each of them; its `controllers` are mounted once (two prefixes throw) and their guards are checked from every name; a `configure()` result in its `imports` has one host, the first name; the providers of each `configure()` result stay per name (a duplicate still throws). The DB packages set `name` on their named variants (`DrizzleModule.configure(opts, { name: 'analytics' })` is `{ module: DrizzleModule, name: 'analytics' }`), so a second configuration of that name throws too and `overrideModule()` can replace it; papr/mongoose `register()` still returns a new anonymous module per call. `provider(token, factory, { shared: key })` lets several modules declare one token with the same key and share one entry: the first declaration builds it, the rest join as owners, so each may export it and checks run from each; a different key throws `[Miia] X is shared by A (k1) and B (k2) - ...`, and a marked declaration next to an unmarked one is still `provided by both`.

Mechanics of the guard checks, `Resolver` views, configured modules and shared providers: `packages/core/CLAUDE.md`.

### Routing: trie-based router

`Router` uses a trie structure. Static paths: O(1) lookup. Dynamic paths with `:param` or `*wildcard`: trie traversal, static > param > wildcard at each segment; when the chosen branch dead-ends the lookup backs up to the next option (`matchTrie()` walks the best branch once, `search()` runs only after a miss below a node with a lower-priority option and visits each node at most once), so a SPA wildcard at `/` answers unknown `/api/...` GETs unless a `GET /api/*` catch-all with `skipGlobalGuards: true` throws `NotFoundException` (recipe in the serve-static docs). Param names live on the route entry, not the shared param node: `/u/:id` and `/u/:userId/posts` each read their own. A `:param` value is percent-decoded once after matching (`routeParams()`: only when it holds a `%`; one that does not decode stays raw, like a cookie), so `%2F` lands inside the value and never splits a segment; `ctx.params['*']` stays encoded (serve-static decodes it itself), and static segments match by their encoded form only. HEAD falls back to GET - lookup order static HEAD, static GET, HEAD trie, GET trie (both tries back up); no 405. A route registered twice - same method and trie position, param names ignored (`/u/:id` vs `/u/:userId`) - throws instead of replacing the first.

HTTP method decorators: `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options` - all take `(path?, options?)` or `(options)`, where `options` holds the route's request schemas `{ body, query, params }` (see Validation below). GET/HEAD/OPTIONS options have no `body` key (`RouteOptionsWithoutBody`); POST/PUT/PATCH/DELETE take `RouteOptions`.

`@Status(code)` sets default HTTP status for successful responses.

**Subclass controllers.** A subclass serves its parent's routes. Route decorators on an overriding method replace that handler's inherited `ROUTES` entries and `body`/`query`/`params` schemas, decided at decoration time (the parent's metadata untouched); an override without them inherits both. Guards and middleware still add up, `@Status`/`@BodyLimit`/`BODY_READERS` inherit until the override sets its own (`@Multipart` on the override also swaps the inherited multipart middleware in its place, so the parent's options stop applying), and `@SkipGuard` on the override drops an inherited guard. Swagger's `API_BODY_SCHEMAS` is inherited, so an override that changes its `body` schema repeats `@ApiBody` or the spec keeps the parent's. Mechanics: `packages/core/CLAUDE.md`.

**Global prefix.** `new Miia({ globalPrefix: '/api' })` - the only form - prepends a segment to every route registered through the router: controllers, `app.addRoute()`, `serveStatic()`. `'api'` / `'/api'` / `'/api/'` are equivalent; `*`, `:`, `?`, `#`, whitespace throw `TypeError`. It must be set **before** any route is registered (controller routes resolve when the module graph is processed - first `init()`/`app.get()`/`fetch()` - and `addRoute()` routes on the call, never at `listen()`) - a later assignment throws. There is deliberately no `Miia.setGlobalPrefix()` method: the constructor has no ordering to get wrong, and the name would collide with Nest's, which is read at listen instead. (`TestApp` does have `setGlobalPrefix()` - the builder records it and `compile()` passes it to the `Miia` constructor.) The ordering check lives in the `Router.globalPrefix` setter, so every path into it is guarded. Applied in `Router.add()` only, so it never reaches `RESOLVED_PREFIX` and stays out of the OpenAPI spec (unlike `@Module({ prefix })`). Opt out per route with `app.addRoute(..., { skipGlobalPrefix: true })` - the fourth argument is an `AddRouteOptions` object (`middlewares`, `bodyLimit`, `skipGlobalGuards`, `skipGlobalPrefix`), the same options `router.add()` takes for routes registered from a provider's `onReady` the way `@miiajs/swagger` does. `serveStatic()` forwards `skipGlobalPrefix` from its own options. Start-up route logs (`Mapped {/path, METHOD} route`, context `Router`) are written by `Router.add()` once the route is accepted, so they list every route at the path it is served at, prefix included: controllers, `addRoute()`, `serveStatic()` and routes added from `onReady`.

### Middleware: Koa onion model

Single `compose()` function wraps middleware array into a pipeline. Two registration points with different scopes:

- **`app.use(...middlewares)` - pre-route global.** Composed once by `compilePipelines()`, which runs only in `init()` (`use()` after `init()` throws), into `compiledGlobalPipeline` and wraps the entire dispatch, including `router.match`. Runs on **every** request, including 404s - errors (like `NotFoundException`) bubble up through the onion, so middleware can observe them via `try { await next() } catch`. This is how CORS, request loggers, and request-id middleware see unmatched routes.
- **`@Use(...middlewares)` - route-bound.** Applies at class (all routes) or method level. Composed into per-route pipelines that run inside the inner `next()` of the global pipeline.

```ts
type Middleware = (ctx: RequestContext, next: () => Promise<void>) => void | Promise<void>
```

Semantics to remember:
- **`ctx.params` is `{}` inside global middleware before `await next()`** (router hasn't matched yet). After `await next()`, it's populated with matched route params (or stays `{}` on 404).
- **Early termination:** global middleware that does not call `next()` short-circuits dispatch - `router.match` never runs, handler never runs. The response is built from `ctx.res` (same semantics as a handler returning nothing).
- **Error observation:** a middleware wrapping `await next()` in `try/catch` sees `NotFoundException` from router, errors from per-route middleware, and errors from the handler - uniform Koa contract. A returned value that does not serialize (a bigint, a cycle, a throwing `toJSON()`) is one of them: under any pipeline it is serialized as the handler returns it (see Response below), so `next()` rejects with the error and the code after `await next()` does not run.
- **Writing after `await next()`:** a body or a redirect written to `ctx.res` there replaces a `Response` the handler returned (see Response below), so a catching middleware's `ctx.res.status(503).json(...)` is what goes out; a status, header or cookie alone does not. A middleware that writes without awaiting `next()` writes before an async handler has returned, and the returned `Response` wins. A returned plain value is already serialized there: changing the object after `await next()` does not change the body. A `json()` / `text()` / `html()` there drops the headers that described the handler's bytes, a `body()` / `stream()` only their framing, a `redirect()` all of them; an error thrown there, or a status >= 300 (not 304) the middleware changes to, does not keep the route's permissive cache policy (see Response below).
- **`compose()` is koa-compose without async functions:** the pipeline always returns a promise - a middleware that throws synchronously rejects it, a second `next()` rejects with `next() called multiple times` - and it resolves to whatever the first middleware returned.
- **404:** without global middleware nothing can observe it, so an unmatched route gets the 404 JSON straight away, no `NotFoundException` built. Under global middleware the inner `next()` rejects with one (rejected, not thrown - a throw would only be caught by `compose()` again), its stack cut to the first line on V8 (Node, Deno), where collecting it would walk every async frame of the onion; on Bun it is built as usual.

### Guards: @UseGuard and CanActivate

`@UseGuard(...guards)` applies at class or method level. `app.useGuard(...guards)` registers app-level global guards. Guards implement `CanActivate`:

```ts
interface CanActivate {
  canActivate(ctx: RequestContext): boolean | Promise<boolean>
}
```

Returns `false` → `ForbiddenException` (403). Execution order: class guards → class middleware → method guards → method middleware → route schema validation → handler. Global guards (from `app.useGuard()`) run first of all, but only on **matched** routes - they are not invoked on 404s.

`@SkipGuard(GuardClass)` excludes a guard from a route's pipeline at compile time. It works for **class/method-level guards AND global guards** - if the user registers `app.useGuard(AuthGuard(JwtAuth))` and a method has `@SkipGuard(AuthGuard)`, that method bypasses the global guard entirely. Factory-built guards (e.g. `AuthGuard(JwtAuth)`) carry the `GUARD_FACTORY` symbol, so skipping by the factory skips every guard it built.

`GUARD_RESPONSES` (symbol from core) is a **static** on the guard class listing the statuses it rejects with: `static [GUARD_RESPONSES] = [401]`, or `[{ status: 403, description: '...' }]` (type `GuardResponseDeclaration`). Documentation-only - `@miiajs/swagger` reads it to emit guard responses per route; zero runtime effect. A guard without the marker contributes nothing to the spec. `AuthGuard` (`@miiajs/auth`) declares 401, rate-limit guards declare 429. `Router.globalGuards` exposes the guard classes captured at `compileAll()` so the spec builder sees `app.useGuard()` registrations too.

### Rate limiting: @miiajs/rate-limit

Fixed-window rate limiting in two layers: the guard flow (`RateLimitModule.configure(opts, { global: true })` + `app.useGuard(RateLimitGuard)`, `@RateLimit(policy)`, `@SkipRateLimit()`), the recommended path for business rate policies, and the perimeter middleware `app.use(rateLimit({ limit, window }))`, the only form that covers 404s/unmatched scans. On exceed both layers throw `TooManyRequestsException` (429) with `details.retryAfter`.
- **Replacement, like `@BodyLimit`:** the most specific policy wins - `@RateLimit` on a method replaces the class-level policy and the global guard for that route; on a class it replaces the global guard for all routes of the controller.
- **Skip beats specificity:** `@SkipRateLimit()` disables rate limiting entirely on its scope, a `@RateLimit` on the same method included. Use `@SkipRateLimit()`, not `@SkipGuard(RateLimitGuard)`.
- Do NOT combine a global `rateLimit()` middleware with the decorators - the two layers know nothing about each other.
- Without `RateLimitModule.configure(opts, { global: true })`, `app.useGuard(RateLimitGuard)` fails at startup by design.

Buckets, stacking, headers, stores, `blockDuration`: `packages/rate-limit/CLAUDE.md`.

### Messaging: event contracts

`@miiajs/messaging`: `defineEvent(topic, schema?)` returns a frozen `{ topic, schema }`, the only thing `MessageBus.publish(event, payload, options?)` and `@On(event, options?)` take (a string throws `TypeError`). `EventPayload<typeof E>` is what the handler gets, `EventInput<typeof E>` what `publish()` takes.
- **Validated on consume, per handler:** `safeParse()` runs before the handler and before any `@Idempotent` claim. `publish()` runs no schema - types only.
- **`reject`:** a failure, or a `safeParse()` that throws, returns `HandlerResult` `{ status: 'reject', error }`; both transports dead-letter it at once, no retry. Custom transports must handle `reject`.
- **JSON-form schemas:** `z.coerce.date()`, not `z.date()`. Schemas must be synchronous.
- **`publish(..., { ttl })`** (ms) decides delivery: the bus skips an expired message before each run of the handler, on every transport. **`redisStreamsTransport({ retention: { processed, deadLetters } })`** decides storage: ms or `'forever'`, by default an entry is removed once every group has processed it and dead letters stay.

`dlqEvent()`, `meta.lastError`, the transports' side: `packages/messaging/CLAUDE.md`.

### Validation: route schemas `{ body, query, params }`

Schemas go into the HTTP method decorator: `@Post('/', { body: CreateUser, query: Paging })`, `@Get({ query: Paging })` (no path = controller root), `@Patch(':id', { params, body })`. Any `ZodLike` (Zod or anything with `safeParse()`). The decorator writes them into `BODY_SCHEMAS` / `QUERY_SCHEMAS` / `PARAMS_SCHEMAS`, and `RouterExplorer` builds one validation middleware per route from them. Transforms replace `ctx.params` / `ctx.query` / the `ctx.json()` cache, so `await ctx.json<T>()` returns validated data. Failure -> `UnprocessableException` (422) with the issues in `details`: `'Params validation failed'`, `'Query validation failed'`, `'Body validation failed'`.

Semantics to remember:
- **Runs last, fixed order:** after global guards, class guards, class middleware, method guards and method middleware - right before the handler - and always params -> query -> body. A guard rejection (401/403) never reaches the schemas. A method-level `@Use` sees raw values before `await next()` and validated ones after.
- **No schemas, no middleware:** a route without schemas gets no validation middleware and keeps its fast path.
- **Decoration-time `TypeError`:** a `body` on GET/HEAD/OPTIONS (the types already forbid it; plain JS gets the throw); a GET/HEAD/OPTIONS route and a `body` schema on the same handler, in either decorator order; two different schemas for one key on one handler. Schemas belong to the handler, so stacked routes (`@Get('a') @Get('b')`) share them - a route without options shares them too, and the same schema twice is fine.
- **Body readers:** `BODY_READERS` (`Map<handlerName, BodyReader>`, exported with the `BodyReader` type) decides how `body` is read. `BodyReader = { contentType, read(ctx), commit(ctx, data) }`: `read` returns the value the schema validates, `commit` stores the validated data where the handler's own accessor finds it, `contentType` is what the spec shows. Without an entry the built-in JSON reader is used; `@Multipart` registers a form reader. Mechanics: `packages/core/CLAUDE.md`.
- **The slots are live:** whatever writes `BODY_SCHEMAS` / `QUERY_SCHEMAS` / `PARAMS_SCHEMAS` turns on runtime validation, a custom decorator included. That is why `@ApiBody` writes its own swagger key instead.

### Request body access: ctx.json(), ctx.text()

```ts
async create(ctx: RequestContext) {
  const data = await ctx.json<CreateUserDto>()
  return this.userService.create(data)
}
```

- `ctx.json<T>()` - parses the request body as JSON and caches the result per request (Promise cache). Second call returns the same object identity.
- `ctx.text()` - parses the request body as text, cached per request.

**One read, two views.** `ctx.json()` reads through `ctx.text()` and parses the cached text, so the two share one read of the body and combine in any order on every runtime. An empty body (or none, e.g. a GET) makes `ctx.json()` resolve `undefined`; a non-empty body that does not parse rejects with `BadRequestException` (400) on every route, with or without a schema. After a `body` schema runs, `ctx.json()` returns the validated data while `ctx.text()` still returns the raw text.

**Escape hatch.** For streaming, multipart, or binary payloads, use `ctx.req.body` (ReadableStream), `ctx.req.formData()`, or `ctx.req.arrayBuffer()` directly. These are available **only before** the first `ctx.json()` / `ctx.text()` call - once the body is consumed through the helpers, the escape hatch will throw.

### Multipart uploads: @miiajs/multipart

`@Multipart(options?)` opens a `multipart/form-data` route and attaches `ctx.parts` (streaming, async iterator of `FilePart | FieldPart`) and `ctx.form<T>()` (buffered, cached per request), typed by the exported `MultipartContext`. A `body` schema on the route decorator validates a **flat** object through the form `BodyReader` that `@Multipart` registers. Limit errors and an adapter's or Bun's body-limit error (`isBodyLimitError()`) map to 413, malformed bodies to 400.
- **One part at a time:** advancing the iterator **errors** the previous part's stream; collecting parts into an array and reading them later does not work.
- **The body is consumed once:** `@Multipart` is incompatible with `ctx.json()` / `ctx.text()` on the same route, and `ctx.parts` and `ctx.form()` exclude each other.
- **Body budget:** `@Multipart` and `@BodyLimit` on the same method fight over one slot - do not combine them. Whatever the route ends up with also raises `Router.adapterBodyCeiling` for the **whole app**.
- **`allowedTypes`** gates **file** parts by media type (415); the header is client-supplied, so this is early refusal, not a content check.

Budget resolution, decorator order, spec, parser: `packages/multipart/CLAUDE.md`.

### Connection info: ctx.conn, ctx.ip, trustProxy

`ctx.conn: ConnInfo` (`{ remoteAddress?, remotePort?, family? }`) is the transport-level connection info - lazy, cached per request, always the honest socket address. Sources: adapter-injected `_conn` on the Request (node-server/uws-server/TestApp) or the runtime's second fetch argument (Bun `server.requestIP()`, Deno `info.remoteAddr`); empty object when unknown (e.g. serverless). A request core re-wraps to count its body gets a `_conn` getter that resolves the original (see Body size limits). `ctx.ip` is the client IP: with `new Miia({ trustProxy })` it resolves from trusted proxy headers, otherwise equals `conn.remoteAddress`. `trustProxy` forms: `true` = leftmost `x-forwarded-for` (spoofable if the proxy appends rather than overwrites - prefer your edge's vendor header), `'cf-connecting-ip'` = single trusted header, array = priority order. `TestApp.request(method, path, { ip })` fakes the IP in tests. uws-server gives `remoteAddress` as uWS's text, IPv6 expanded (`0000:...:0001`, not `::1`); a lazy `_conn` getter on the request proxy builds it.

### Response: ResponseBuilder

Fluent API available on `ctx.res`:
```ts
ctx.res.status(201).header('X-Custom', 'value').json({ created: true })
```

Methods: `status()`, `header()`, `json()`, `text()`, `html()`, `redirect()`, `stream()`, `body()`, `cookie()`, `deleteCookie()`, `build()`, `getStatus()`, `getHeader()`.

Handlers can also return plain values (auto-serialized to JSON, `null` included: it goes out as `null`), `Response` instances, or nothing (`undefined`: empty body, status from `ctx.res`: 200 unless `@Status()` or `ctx.res.status()` changed it; use `@Status(204)` for No Content).

`respond()` in `app.ts` is the one place a result becomes the response:
- **A body set through `ctx.res.*` wins** (`json()`, `text()`, `html()`, `stream()`, `body()`): the returned value is ignored, and `redirect()` is the whole response: a value returned after it is not sent while the status is a 3xx (`redirect()` then `status(200)` sends it). With no body set, a value goes out as inline JSON while `ctx.res` is untouched (the fast path), otherwise through `ctx.res.json()` under the `Content-Type` the handler set.
- **A returned `Response`** goes out as it is, `ctx.res` ignored.
- **A body or a redirect written after the handler returned replaces whatever it returned**, a returned `Response` included; `status()` / `header()` / `cookie()` alone do not.
- **Headers of a replaced answer:** after the handler returned, `json()` / `text()` / `html()` drop what described the old bytes (`Content-Length`, `Content-Encoding`, `Transfer-Encoding`, `Content-Range`, `ETag`, `Last-Modified`, the digests) unless the status is 204 / 205 / 304, so such a header goes after them; `body()` / `stream()` drop only `Content-Length` / `Transfer-Encoding`, a `redirect()` every one of them and `Content-Type`. An error there also drops `Content-Type` and `Content-Disposition`.
- **The route's cache policy:** `Cache-Control`, `CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Netlify-CDN-Cache-Control`, `Surrogate-Control` and `Expires` that the route (its middleware before and after `next()`, guards, schemas, handler) wrote does not stay on any error once the route ran - one it throws itself included - on every answer but a 304 after the route threw (a catching middleware's 200 fallback included), and under a status >= 300 other than 304 that a middleware changes to after the handler returned, a bare `status()` included (setting the handler's own status again is no change). A permissive value the route wrote goes, the value from before the route comes back only when it is restrictive, so the answer is never more cacheable than the route said; a restrictive value (a bare `no-store`, `no-cache` or `private`; a zero `max-age` / `s-maxage` with no positive `max-age`, `s-maxage`, `stale-while-revalidate` or `stale-if-error` in the same value; an `Expires` that is not a future date in any form `Date.parse` reads) and one written after the route settled stay; a 2xx, a 304 or a transform that keeps the handler's status keeps the policy after a route that did not throw. To cache an error on purpose, answer it through `ctx.res`: `return ctx.res.status(404).header('Cache-Control', 'public, max-age=60').json(...)`.
- **Serialized inside the onion when there is one:** a value that does not serialize (a bigint, a cycle, a function) rejects `next()` as a handler that threw would, so a middleware can catch it.
- **HEAD and 204 / 205 / 304 have no body** on every runtime; HEAD gets the status and headers a GET would.
- **Header values:** `header()` / `redirect()` / `cookie()` throw `TypeError` for a C0 control character but tab, or DEL, so the request ends in the app's own 500.

Mechanics: `packages/core/CLAUDE.md` and the JSDoc of `respond()`.

### Cookies: ctx.cookies + ResponseBuilder.cookie()

Read incoming cookies and write response cookies. `ctx.cookies` is a lazy jar; writes delegate to `ResponseBuilder`. `serializeCookie`/`parseCookieHeader`/`CookieJar`/`CookieOptions` are public.

```ts
ctx.res.cookie(name, value, options?)          // append Set-Cookie
ctx.res.deleteCookie(name, { path?, domain? }) // epoch Expires + Max-Age=0
ctx.cookies.get(name) / getAll() / has(name)   // read incoming Cookie header
ctx.cookies.set(name, value, options?) / delete(name, opts?) // delegate to res
```

Semantics to remember:
- **Defaults:** `path: '/'` defaults at `ResponseBuilder.cookie()` (NOT in `serializeCookie`); `maxAge` is in **seconds** (unlike Express ms).
- **Writes:** `cookie()`/`set()` set `_modified` and `append` (multiple `Set-Cookie` headers survive the fast path, even on error responses).
- **Secure/SameSite:** `sameSite: 'none'` auto-enables `Secure`; `secure: false` + `'none'` throws `TypeError`, as does `partitioned` without a resolved `Secure`.
- **Raw Response:** a returned native `Response` goes out instead of `ctx.res` - set cookies on it manually. Only a body or a redirect a middleware writes to `ctx.res` after the handler returned replaces it, and then the cookies on `ctx.res` go out.
- **Reads:** a write is NOT visible in the same request's `get()` (jar reflects only the incoming header). Parsing: only space and tab are trimmed around a name and a value (`\xA0__Host-id` is not `__Host-id`), auto-`decodeURIComponent` (raw fallback), first-wins on duplicates, null-proto cache for `get()`/`has()`, `getAll()` returns a plain-object snapshot.
- **Validation:** `TypeError` on invalid RFC 6265 name, header-injection chars in `path`/`domain`, non-finite `maxAge`, invalid `expires`, `sameSite`/`priority` outside their lists (lowercase literals only, checked with `typeof` and `Object.hasOwn`). `priority` is non-standard (Chromium); `partitioned` is CHIPS.

### Exceptions: HttpException hierarchy

Base `HttpException(statusCode, message, details?)` with `.toJSON()` (`{ statusCode, error, message, details? }`); in the error response a bigint in `details` goes out as a string, and details that still do not serialize (a cycle, a `toJSON()` that throws) are left out with a warning. `error` comes from the exported `statusText(code)`: the phrase of every code the IANA registry assigns (RFC 9110's, but `Payload Too Large` for 413 and `Unprocessable Entity` for 422), `'Error'` for anything else - 306, 418, an unassigned code, a non-number (the table is prototype-less). Derived classes:
- `BadRequestException` (400), `UnauthorizedException` (401), `ForbiddenException` (403)
- `NotFoundException` (404), `ConflictException` (409), `PayloadTooLargeException` (413)
- `UnsupportedMediaTypeException` (415), `UnprocessableException` (422), `TooManyRequestsException` (429)
- `InternalServerException` (500)

Unhandled errors in handlers are caught, logged, and returned as 500. The log message is `Unhandled error in GET /users/:id` - the route's pattern, never the path or the query, `(no route)` when none matched - and the trace is the stack with those of up to five causes, each with its `code` (`errorTrace()`). An `Error` whose `name` is `'PayloadTooLargeError'` (thrown by node-server/uws-server body streams, which do not depend on core) or Bun's body-limit `Error` is mapped to `PayloadTooLargeException` (413); who maps it where: `packages/core/CLAUDE.md`. `isBodyLimitError()` (exported) recognises both. An `HttpException` whose status is not an integer in 200..599, or is 204, 205 or 304 (no body to carry the error), is handled as an unexpected error too: logged, answered with the standard 500. `handleError()` first cancels a stream set on `ctx.res`, before the logger (which can throw) and the early return for a `ctx.res` without headers (`stream()` sets none); an error that a middleware catches never gets there, and its answer through `ctx.res.json()` / `text()` / `html()` cancels the stream instead. The error response keeps the headers middleware set and what the route set for the error (`WWW-Authenticate`, `Retry-After`, `RateLimit-*`, `Allow`, `Location`, cookies, a 416's `Content-Range`, a 412's validators) and drops `Content-Type`, `Content-Length`, `Content-Encoding`, `Transfer-Encoding`. Once the route ran it also drops `Content-Disposition`, the digests and, but on a 412, `ETag` / `Last-Modified`, after the handler returned `Content-Range` and the validators whatever the status, and the route's cache policy goes back (see Response); an error before the route (a global middleware, an unmatched 404, a 413) drops only the first four. A middleware that catches the error and answers it gets the same drops and restore wherever it is mounted: a global one for any error of the route, one on the route (`@Use`) for an error of the handler, a guard or a schema it wraps; its `body()` / `stream()` answer after a route that threw also loses the `Content-Type` the route set, the one from before the route coming back (one written after the throw stays). An error a route middleware throws itself, caught on the route, is the route's own answer: throw it from a guard, or let it reach a global catching middleware.

### CORS: built-in middleware

`cors(options?)` middleware in `@miiajs/core`. Options: `origin` (string/array/function), `methods`, `allowedHeaders`, `exposedHeaders`, `credentials`, `maxAge`. A preflight is an `OPTIONS` with both `Origin` and `Access-Control-Request-Method` (Fetch spec) and is answered with 204 before the router; any other `OPTIONS` goes on to its route (`@Options`, else 404) with the simple-request CORS headers. Any `origin` but `'*'` adds `Origin` to `Vary` on every response - refused or missing `Origin` included, so a CDN never hands a refusal to an allowed origin - appended to a `Vary` already set, never over it. With several `cors()` on one request, one that allows the origin without `credentials` removes an `Access-Control-Allow-Credentials` set before it, one that refuses changes nothing, and `Access-Control-Expose-Headers` is left alone.

### Auth: AuthProvider + AuthGuard

`@miiajs/auth` ships primitives only. An `AuthProvider` is a plain `@Injectable()` class with `authenticate(ctx)` that returns the authenticated subject or throws an `HttpException`. `AuthGuard(Provider, ...more)` resolves the provider classes from the container when the guard is constructed and tries them in order: the first that resolves wins and its result goes to `ctx.user`. An `HttpException` moves on to the next provider (OR semantics), any other error is rethrown as a bug, and when all fail the last error is rethrown. For AND semantics stack guards: `@UseGuard(AuthGuard(JwtAuth), Roles('admin'))`. The guard declares `[GUARD_RESPONSES] = [401]` and is named `AuthGuard(JwtAuth, ...)` after its providers. No module declares it, so the providers must be visible from the module of every controller that uses it - usually a `global: true` `AuthModule` with `imports: [UsersModule]` and `exports: [JwtAuth]`. `ctx.user` is not on `RequestContext` - apps add it with a `declare module '@miiajs/core'` augmentation.

Also exported: token extractors `fromHeader(header = 'authorization', scheme = 'Bearer')`, `fromCookie(name)`, `fromQuery(param)` (each returns a `TokenExtractor`, `(ctx) => string | null`; `fromCookie()` is `ctx.cookies.get(name)`, so the value is decoded, and an empty one is `null`) and `timingSafeEqual(a, b)`.

**JWT** is a separate package, `@miiajs/jwt`: `JwtModule.configure()` with `secret` or `privateKey`/`publicKey`, `JwtService.sign()` / `verify()` via `jose`. A JWT provider is a few lines of app code (`fromHeader()` + `verify()`), not something the package ships.

**Local** (username/password) and **OAuth2** are recipes in the docs (`02.auth/3.local.md`, `02.auth/4.oauth2.md`), not packages - by design, auth flows stay app code.

### Config: @miiajs/config

`ConfigModule.configure(optionsOrFactory, { global? })` (options `{ schema?, env? }`) exports `ConfigService` and `CONFIG_SOURCE`. The values are a snapshot taken at startup and frozen: a later change to `process.env` or to the passed `env` is not seen; writing to a frozen value throws `TypeError`.
- **Feature configs:** `defineConfig(name, schema)` returns a frozen `ConfigToken<T>`; `ConfigModule.register(config)` declares it with `provider(config, factory, { shared: 'config' })`, so every module that registers it shares one instance and the schema runs once.
- **`CONFIG_SOURCE`:** the `register()` factory reads it - that is why `configure()` exports it: the factory reaches it through its host or a global root config. A root config that is registered but not visible from the module importing `register()` is a boundary violation.

Private tokens, the frozen copy, the validation error: `packages/config/CLAUDE.md`.

### Database: configure/register pattern

All DB packages (`drizzle`, `papr`, `mongoose`) follow the same pattern:
- `Module.configure(optionsOrFactory, { name?, global? })` - connection setup with retry logic; returns `{ module: XModule, name, global, exports }`. Exports the db / connection token; papr/mongoose also export their internal service and registry tokens, which the `register()` model factories reach through the module that imports the `register()` result
- `Module.register(models, { name? })` - register models in feature modules (papr/mongoose only; drizzle is schema-first, all tables go into `configure({ schema })`); exports the models, and its anonymous module is named `PaprModule.register([users])` / `MongooseModule.register([User])` in messages. Each model is a shared provider keyed by connection (`the default connection`, `connection 'analytics'` - a connection named `'default'` is not the unnamed one), so several modules may register the same model and get one instance (each of them must see `PaprModule` / `MongooseModule` itself); one token on two connections throws at startup (`... is shared by ... (the default connection) and ... (connection 'analytics')`)
- Models / databases become DI tokens via `defineModel(...)` (papr/mongoose) or `drizzleDb<TDb>(name?)` (drizzle). Use standard `inject(User)` / `inject(paprDb())` / `inject(mongooseConnection())` / `inject(db)`. All of them are `Token` objects (`createToken`), not classes: `drizzleDb()` / `paprDb()` / `mongooseConnection()` are memoized by connection name (`''` is the default), `defineModel` returns a fresh frozen token per call carrying `name` (the collection / model name papr and mongoose get, so `ref: User.name` works), `kind` (`PaprModel` / `MongooseModel`) and `schema`. The internal service and registry tokens are private (`src/tokens.ts`, not exported from the index)
- Optional `{ name }` for multi-connection support
- Drizzle `dialect: 'sqlite'` runs on `bun:sqlite` on Bun and `better-sqlite3` elsewhere; `connection.driver` overrides, and Deno is refused unless the driver is explicit (`better-sqlite3` segfaults there)
- Lifecycle: `onInit()` connects with retry, `onDestroy()` closes connection; the db / connection token declares `deps` on the service, so a provider injecting it gets its hooks inside that window
- The injected db / connection / model is a lazy proxy built on core's `createLazyProxy()`: it resolves on first use, and the container probing lifecycle hooks does not resolve it

### Swagger: OpenAPI 3.1 + Swagger UI

`SwaggerModule.configure(options)` returns a configured module - add it to your root `@Module({ imports: [...] })`. Spec at `{path}` (default `/docs/json`), UI at `{uiPath}/` (default `/docs/`), registered with `{ skipGlobalGuards: true, skipGlobalPrefix: true }`. Decorators: `@ApiTag`, `@ApiOperation`, `@ApiResponse`, `@ApiParam`, `@ApiQuery`, `@ApiSecurity`, `@ApiHeader`, `@ApiExclude`, and `@ApiBody` (doc-only, own `API_BODY_SCHEMAS` key).
- **422** is added only when the route declares a real `body`/`query`/`params` schema; `@ApiBody` alone adds none.
- **Guard responses** come from `GUARD_RESPONSES` on the guard class - global + class + method guards, minus anything `@SkipGuard`/`@SkipRateLimit` removed. No blanket 403.
- **Body content type:** `@ApiBody`'s `contentType` option -> the route's `BODY_READERS` entry -> `application/json`.
- **No `globalPrefix` in the spec:** the base URL including the prefix must be written into `servers` by hand.

Inference, schema conversion, what the spec leaves out: `packages/swagger/CLAUDE.md`.

### Server: app.listen() with runtime auto-detection

`app.listen(port, hostname?, adapter?)` initializes DI, compiles routes, and starts the server. Auto-detects `Bun.serve()` / `Deno.serve()`; for Node.js/uWebSockets pass adapter: `app.listen(3000, serve)`. Deno closes a keep-alive connection when the response goes out before the request body has fully arrived, and does not say so - a client's or proxy's pool sends its next request into the closed socket; known, not worked around. Deno builds `req.url` from the `Host` header without checking it (`Host: x/admin` turns `GET /public` into `/admin/public`), so a Deno app belongs behind a proxy that checks or rewrites `Host`. `destroy()` closes the server, waiting at most `new Miia({ shutdownTimeout })` (default 5 000 ms, `false` waits as long as closing takes; past it a warning, and the hooks run with the connections still open - an event stream holds every runtime's close; on Bun core also closes what `stop()` would wait for with no response going out - a connection answered before its body was read, half-sent headers - once no request has been pending for 500 ms), then runs `onShutdown()` and `onDestroy()` on every singleton in reverse dependency order; a failing hook does not stop the rest. `new Miia({ server: { idleTimeout } })` (type `ServerOptions`, ms or `false` for no limit) is how long a connection may stay silent, no byte either way, before the server closes it, under a working handler too: Bun takes up to 255 000, a longer one makes `listen()` reject, and gets 255 s when it is not set (its own default is 10 s); node-server sets `http.Server.timeout`, no limit when not set; Deno and uws-server have no such setting and log a warning for a number. An adapter gets it as `ListenInfo.idleTimeout`. node-server's socket behaviour is tested on Node (`bun run test:node-server`, `*.node.test.ts`), not under Bun's node:http. For serverless, use `app.fetch` directly with lazy init. What each adapter's `close()` waits for, its early 413 and a request body left unread: `packages/node-server/CLAUDE.md`, `packages/uws-server/CLAUDE.md`.

**Response class.** `ListenInfo.setResponseClass?(C)` (type `ResponseClass`, exported from core: `new (body?, init?) => Response` whose instances have the platform's `Response.prototype` in their chain and whose `body` may be built lazily and throw) is how an adapter hands core the class its writer sends fastest; node-server and uws-server call it with their `LightResponse` once they listen. The class is bound to the `fetch` of its `listen()`, not to the app: the adapter branch of `listen()` passes `(req, env) => this.dispatch(req, env, responseClass)` and a setter for that local, while `app.fetch` is `dispatch(req, env, Response)` and the Bun / Deno branches pass it, so `TestApp`, workers and a second `listen()` never see an adapter's class and nothing is reset on `destroy()` or a failed start. `dispatch()` hands the class to `Context`, whose `ResponseBuilder` keeps it (`_responseClass`, `@internal`; `new ResponseBuilder()` defaults to `Response`), so every response core builds - inline JSON, `build()`, the 404 without global middleware, `handleError()`, HEAD, `withoutBody()` - is of that class; a `Response` the handler builds itself goes out as it is. `app.listen(port, serve)` (or a wrapper that spreads `info`) is the only way the class reaches core.

**node-server / uws-server request and response objects:** a lazy Request proxy and Headers proxy, small bodies (Content-Length ≤ `bufferThreshold`, default 100KB) buffered without a `ReadableStream` or `new Request()`, and `LightResponse`, exported from both, which keeps a string, null or Uint8Array body as a status/body/headers tuple instead of a real `Response`. Neither adapter touches `globalThis.Response`, so a `Response` the app builds itself, like what `fetch()` and `clone()` return, goes out through the uncached path; `LightResponse` answers its own properties from the cache and delegates every other member of the platform `Response` to a real one it builds on first use. Both declare `@miiajs/core` as an optional peer (`>=0.9.0 <1.0.0`).

**Writing the response** (framing, HEAD / 204 / 304, a write that fails) is per adapter: `packages/node-server/CLAUDE.md`, `packages/uws-server/CLAUDE.md`.

**Body size limits.** `new Miia({ maxBodySize })` (default 1MB, `false` disables) + per-route `@BodyLimit(bytes)` (method > class > app option). `bodyLimit: false` in `addRoute()` is no limit. Core answers every oversized body itself, on every runtime: a declared Content-Length is checked after route matching -> `PayloadTooLargeException` (413), so the 413 passes the global middleware and has its headers (`cors()`), and an unmatched path is a 404 whatever the length. A chunked body is counted as it is read, against the **route's** limit on every runtime. The adapters own a `_bodyLimit` slot on the request (`null` = uncapped): core narrows it (`Math.min`), or lifts it to `Infinity` for `bodyLimit: false`, the adapter enforces it as the body is read, and its stream errors with an `Error` named `'PayloadTooLargeError'` (adapters do not depend on core); the adapters also put `_conn` on the request. The runtime's own `Request` has no slot and is wrapped in a counting one with a `_conn` getter that resolves the original, so `ctx.req` can be another object than the server's request. A global middleware that reads the body before routing is held only to the ceiling: `Router.adapterBodyCeiling`, `max(maxBodySize, all @BodyLimit values)`. `listen()` gives it to an adapter twice, as `maxBodySize`, the adapter's own cap, and as `fetchBodyLimit`, what `fetch` itself holds a body to: the adapter answers a declared length over its cap (the early 413, before any middleware) only when `maxBodySize` is below `fetchBodyLimit` or that one is not set - a wrapper that lowers it, a standalone `serve()`. `isBodyLimitError()` recognises the adapters' errors and Bun's, which only an adapter of one's own over `Bun.serve` can raise. Enforcement is consumption-time: a chunked body nobody reads is not counted, and what arrives after the response is dropped - by Bun and uws-server with no bound, by node-server for 500 ms / 64 MB. Mechanics: `packages/core/CLAUDE.md`.

### Static file serving

`@miiajs/serve-static` exports two functions:
- `serveStatic(app, prefix, root, options?)` - registers wildcard GET route on app
- `createStaticHandler(root, options?)` - returns handler for manual registration

Features: MIME detection (69 extensions, customizable), directory traversal protection, `Cache-Control`, index file with trailing slash redirect, a cache of resolved paths (`realpath` once per entry, one async `stat` per request, misses not cached; `cache: false` resolves every request), and on request `extensions` (clean URLs), `redirect: false`, a `notFound` page, `cacheControl(path)` / `immutable` and `precompressed` (`.br` / `.zst` / `.gz` next to the file, chosen by `Accept-Encoding`, its `stat` run alongside the file's). `createStaticHandler()` is the internal `createHandler(source)` over a file-system `StaticSource`; the body is `Bun.file` on Bun, and on Node and Deno `readFile` up to 512 KiB, a `node:fs` stream above that or for a range. The handler writes through `ctx.res` (`status()`, `header()`, `body()`, `stream()`, `redirect()`; `createStaticHandler()` returns `Promise<void>`) and sets the status on every answer, so headers middleware put on `ctx.res` (CORS, `Set-Cookie`, a global `Cache-Control`, a `Content-Encoding` set before `next()`) go out with the file, the 304, the 416 and the redirect, its own headers replace those of the same name - except the default `Cache-Control` (`max-age=0`, `no-cache` on the fallback and the `notFound` page), which goes out only when none is there, and `Vary`, which it appends to - and a status set before the handler does not carry over; the file is opened only for a 200 / 206 with a body. An error, or a status >= 300 other than 304 a middleware sets after `next()`, goes out without the file's permissive `Cache-Control` (the pages' `no-cache` stays); a late `json()` or `redirect()` also without its coding, length, range and validators, a late `body()` / `stream()` without its length only, so the `Content-Encoding` of a variant stays (core's rules, see Response). swagger writes its spec and `swagger-initializer.js` through `ctx.res` the same way. A `req.url` that is not a URL on its own - Bun's relative url for an invalid `Host` (`x/y`), node-server's and uws-server's `Host` that makes no URL (`x:99999`) - is read as a path on localhost (`parseUrl()`). Every trailing-slash redirect carries a path-only `Location` with one leading slash (`http://h//docs` -> `/docs/`), so it is never protocol-relative.

The mount sits under the app's `globalPrefix` like any other route; `skipGlobalPrefix: true` pins it to `prefix` instead - the SPA-at-`/` in front of a prefixed API case. That flag lives on `ServeStaticMountOptions` (what `serveStatic()` takes, extends `ServeStaticOptions`), not on `ServeStaticOptions` itself, which `createStaticHandler()` takes and which owns no mount.

### Testing: TestApp + bun test

`TestApp` from `@miiajs/testing`:
```ts
const app = await TestApp.create(AppModule).override(drizzleDb(), mockDb).compile()
const res = await app.request('GET', '/users')
await app.close()
```

Methods: `provide()`, `override()`, `use()`, `useGuard()`, `setGlobalPrefix()` (the builder form `Miia` deliberately lacks), `compile()`, `request()`, `resolve()`, `close()`. The builder methods only collect; `compile()` builds the `Miia` from all of it (prefix, providers, middleware, guards, modules with the override descriptors, `init()`). A builder call after `compile()` (a second `compile()` included) throws, and so do `request()`/`resolve()`/`close()` before it. `compile()` builds the app with `logger: false`, which silences `Logger` process-wide until `close()`; a `compile()` that throws destroys its app before rethrowing, so the logger comes back then too.

`override()` builds a descriptor (`overrideProvider()` / `overrideModule()` from core) that goes through `register()` next to the modules and replaces one entry while the graph loads - not a `provide()`-first race. Targets: a provider a loaded module declares (`providers` or a `configure()`'s providers), a `provide()` token, the built-ins `DiscoveryService` and `Resolver` (an overridden `Router` would reach only DI consumers - the app dispatches through its own), not `REQUEST_CONTEXT` (every request seeds its own - `override(RequestContext)` throws); a configured module with `override(XModule, XModule.configure(test))`, matched by the pair (class, name) - a `ConfiguredModule` of another class (the anonymous module of a papr/mongoose `register()`, or a user module) throws. A token nothing provides throws `[Miia] override(X): no loaded module provides X`; overriding a module the graph does not configure throws too - a feature that imports it bare is tested as `TestApp.create(FeatureModule, X.configure(test))`. These checks (and the `global` one of a module override) travel in the descriptor (`OVERRIDE_CHECK`, called by the loader with what it found), so an app that never overrides does not ship them. Guards and controllers are overridable only when declared in `providers` / `controllers`. Descriptors are allowed only at the top level of `register()`. A plain-object override has no class, so `DiscoveryService` does not see it (an `@On` handler is not subscribed, a controller drops out of the swagger spec); a named subclass without its own decorators (`class FakeHandler extends Handler {}`) keeps it discoverable.

Tests use `bun test` with explicit imports: `import { describe, it, expect } from 'bun:test'`. Exceptions: uws-server's tests and node-server's `*.node.test.ts` run on Node with `node:test` + `node:assert` (`bun run test:uws`, `bun run test:node-server`; the root `test` script skips them).

### CLI: @miiajs/cli

Commands: `miia new`, `miia add`, `miia generate` (alias `miia g`), `miia dev`, `miia build`, `miia start`, `miia check`. `create-miia` (`packages/create-miia`) is a one-line bin over `run(['new', ...argv])` exported by the CLI (`--version` alone passes through); it sits in the changesets `fixed` group with `@miiajs/*` (all but `@miiajs/uws-server`, which is experimental and has its own version and `uws-server@{version}` tag) and depends on `typescript`, because Yarn does not install the CLI's peer.

Project templates live in `packages/cli/templates/` and ship in the package. What reaches other packages:
- `bun run typecheck` checks the templates (`typecheck:templates`), so an API change in any package that breaks a template fails there before `cli:e2e`.
- The templates folder is a workspace (`miia-cli-templates`) that also links optional peers such as `mysql2` into other packages, so an optional-peer import takes `@ts-ignore`, not `@ts-expect-error`.
- `template-versions.test.ts` checks every template manifest against the peer ranges and required peers of the `@miiajs/*` packages and against the templates workspace.
- The repo's `bun test` skips `packages/cli/templates/**` (`bunfig.toml`, plus a second `--path-ignore-patterns` in the `test` script, since the flag replaces the bunfig list).

`bun run cli:e2e` (`packages/cli/e2e/`) packs every package, generates projects against the tarballs, installs, tests and starts them on Bun, Node and Deno; it needs network and is a release step in `RELEASING.md`. CLI internals (errors, runtime detection, dev/start, templates, codemods, add-ons, generate, generated tests, e2e): `packages/cli/CLAUDE.md`.

### Logger

`ConsoleLogger` with colored output, timestamps, PID, context tags, delta times. Configurable via `LoggerConfig`: `level` (ERROR/WARN/LOG/DEBUG), `json` mode, `appName`, `colors` (default on, off when `NO_COLOR` is set and non-empty - read from `Deno.noColor` on Deno, so no `--allow-env`; an explicit `colors` wins). Custom loggers implement `LoggerService` interface; the fourth argument of its `error(message, trace?, context?, error?)` is the thrown value itself, which may hold user data and which `ConsoleLogger` ignores. Disable with `new Miia({ logger: false })`. The `logger` option installs the process-wide logger behind the static `Logger` facade (one per process, not per app) for the app's lifetime: `destroy()` puts back the one it replaced unless another has been installed since.

## Code conventions

- All imports use `.js` extension (ESM requirement with `verbatimModuleSyntax`)
- `sideEffects: false` in all packages, except core, whose list names `./dist/polyfill.js`: a bundler drops a bare `import './polyfill.js'` from a package that says it has none, and then no decorator metadata can be read (`test/bundling.test.ts`, the `workers` scenario of `cli:e2e`)
- Barrel files (`index.ts`) in each subdirectory
- `Symbol.metadata` for all decorator metadata (polyfilled via `@miiajs/core`)
- Tests in `packages/*/test/*.test.ts`, import from `bun:test` (uws-server and node-server `*.node.test.ts`: `node:test`)
- Biome formatting: single quotes, trailing commas, semicolons as needed, 120 char line width
- `workspace:*` for internal package dependencies
- All packages target ES2025, `module: nodenext`

## Development workflow

```sh
bun install                    # install all dependencies
bun run build                  # build all packages (tsc --build)
bun test                       # run all tests
bun run typecheck              # type-check without emitting: packages, their tests (typecheck:tests), examples, CLI templates
bun run format                 # format all files with Biome
bun run format:check           # check formatting without writing
bun run cli:e2e                # generate, install, test and start projects (network, a few minutes)
```

Run example apps:
```sh
cd examples/drizzle-app
bun run dev                    # miia dev --runtime bun
```