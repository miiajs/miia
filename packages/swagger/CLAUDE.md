# @miiajs/swagger - implementation notes

## Module and service

`SwaggerModule.configure(options)` returns a configured module - add it to your root `@Module({ imports: [...] })`. Internally, `SwaggerService` injects `DiscoveryService` + `Router` and registers the `/docs/json` + `/docs/*` endpoints from its `onReady()` hook; it iterates controllers through `DiscoveryService.getClassesWithMeta(RESOLVED_PREFIX)` without touching `ModuleLoader` internals.

## Decorators and inference

Decorators: `@ApiTag`, `@ApiOperation`, `@ApiResponse`, `@ApiParam`, `@ApiQuery`, `@ApiSecurity`, `@ApiHeader`, `@ApiExclude`.

`SpecBuilder` auto-infers path params from route patterns, query params from the route's `query` schema, and the request body from `@ApiBody` (doc-only, own `API_BODY_SCHEMAS` key, wins in any decorator order) or else the route's `body` schema. Body content type: `@ApiBody`'s `contentType` option -> the route's `BODY_READERS` entry (`multipart/form-data` under `@Multipart`) -> `application/json`.

## Response rules

- **422** is added only when the route declares a real `body`/`query`/`params` schema. `@ApiBody` alone adds none - it documents, it does not validate - so a route whose own code answers 422 declares `@ApiResponse(422)`.
- **Guard responses** come from `GUARD_RESPONSES` on the guard class - global + class + method guards, minus anything `@SkipGuard`/`@SkipRateLimit` removed. No blanket 403; an unmarked guard adds nothing. An explicit `@ApiResponse` of the same status wins.
- **Default success response** (`@Status(code)`, else 200) is suppressed by any explicit `@ApiResponse` with a 2xx or 3xx status. Description comes from the status table; `content` is attached only for 2xx except 204/205, so redirects and 204 have no phantom JSON body.

## Schema conversion

Schema conversion prefers the schema's own `toJSONSchema()` (zod 4) / `toJsonSchema()` export, duck-typed - no zod dependency; zod 3 and raw JSON Schema fall back to the manual walker. Bodies/params use `io: 'input'`, responses `io: 'output'`; `format` is merged from the output side so `z.string().trim().pipe(z.email())` keeps `format: email`. `$defs`, `.meta({ id })` schemas, and recursive schemas are lifted into `components.schemas` with refs rewritten (name clashes get `_Input`/`_Output`, then `_2`).

## What the spec holds

Every global guard is in the spec - it is serialized once in `onReady`, and `app.useGuard()` after `app.init()` throws. Not in the spec: the perimeter `rateLimit()` middleware (middleware has no readable metadata), and the app-level `globalPrefix` (applied in `Router.add()`, never in `RESOLVED_PREFIX`) - paths stay clean, so the base URL including the prefix must be written into `servers` by hand or Swagger UI "Try it out" 404s.

## Routes

Spec served at `{path}` (default `/docs/json`), UI at `{uiPath}/` (default `/docs/`). Only `swagger-initializer.js` is overridden.

`swagger-ui-dist` is an optional peer, resolved by `swaggerUiDistPath()` in `onReady()` and only when the UI is served. With `ui: false` nothing looks for it, so the app runs without the package; a `bun build --compile` binary, which does not hold the UI's files and looks for the package from its working directory, then starts anywhere. With the UI on and no package the start fails with `[Miia] SwaggerModule serves the UI from swagger-ui-dist - install it, or pass ui: false`, the resolver's error as `cause`. The CLI's add-on serves the UI, so its manifest lists `swagger-ui-dist`; `template-versions.test.ts` checks it, as optional peers are skipped by the required-peer test there.

Swagger routes register themselves with `{ skipGlobalGuards: true, skipGlobalPrefix: true }` so the UI stays reachable even when the app has a global `AuthGuard` via `app.useGuard()`, and stays at its configured `path`/`uiPath` under a `globalPrefix`. Global middleware from `app.use()` (CORS, logging, request-id) still applies to swagger endpoints - only guards are opted out.
