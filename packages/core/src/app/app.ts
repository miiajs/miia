import { DEFAULT_BODY_LIMIT, hasUncountedBody, isBodyLimitError, limitedRequest } from '../body-limit.js'
import { CLOSED, Container, REQUEST_CONTEXT, requestContextReplaced, type ShutdownFailure } from '../di-container.js'
import { DiscoveryService } from '../discovery/index.js'
import { type AddRouteOptions, type GlobalGuardBinding, type MatchResult, Router } from '../router.js'
import { compose, guardToMiddleware, type Pipeline } from '../middleware.js'
import {
  BODY_HEADERS_TO_STRIP,
  cancelBody,
  ERROR_BODY_HEADERS,
  headersOf,
  headerValue,
  isNullBodyStatus,
  jsonText,
  ResponseBuilder,
  THROWN_BODY_HEADERS,
} from '../response.js'
import {
  BadRequestException,
  errorBody,
  HttpException,
  InternalServerException,
  NotFoundException,
  PayloadTooLargeException,
} from '../exceptions.js'
import type { LoggerConfig, LoggerService } from '../logger.js'
import { ConsoleLogger, Logger, errorTrace } from '../logger.js'
import { CookieJar } from '../cookies.js'
import { getMeta, INJECTABLE } from '../decorators/index.js'
import type { InjectableMeta } from '../decorators/index.js'
import { ModuleLoader } from './module-loader.js'
import { isBoundaryReport } from './boundary-report.js'
import type { OverrideDescriptor } from './overrides.js'
import type {
  AbstractConstructor,
  AnyToken,
  CanActivate,
  ConfiguredModule,
  ConnInfo,
  Constructor,
  Guard,
  HttpMethod,
  ListenAdapter,
  Middleware,
  ProviderDefinition,
  RequestContext,
  ResponseClass,
  ServerHandle,
  Token,
} from '../types.js'

// ─── Options ─────────────────────────────────────────────────────

export interface MiiaOptions {
  logger?: LoggerService | LoggerConfig | false
  /**
   * Signal handlers that await `destroy()` and exit (1 if it throws), registered on the first `listen()`.
   * - `true` (default) - `['SIGTERM', 'SIGINT', 'SIGHUP']`, SIGHUP skipped on Windows
   * - `false` or `[]` - none; call `destroy()` yourself
   * - `NodeJS.Signals[]` - these signals only
   * The first of them starts the shutdown, later ones are ignored until the process exits. Closing the server waits
   * at most `shutdownTimeout`.
   * Details: /docs/core-concepts/app-lifecycle
   */
  shutdownHooks?: boolean | NodeJS.Signals[]
  /**
   * How long `destroy()` waits for the server to close, in milliseconds: closing waits for the responses still going
   * out, and an open event stream or a long download holds it. Past the timeout a warning is logged and the shutdown
   * goes on to `onShutdown()` and `onDestroy()` with those connections open; under the signal handlers
   * `process.exit()` then closes them. A number above 0, `Infinity` or `false` (wait as long as closing takes).
   * Details: /docs/core-concepts/app-lifecycle
   *
   * @default 5_000
   */
  shutdownTimeout?: number | false
  /** Settings of the server `listen()` starts. Not every server has each of them, see `ServerOptions`. */
  server?: ServerOptions
  /**
   * Maximum request body size in bytes for non-GET/HEAD requests. Per-route
   * `@BodyLimit()` overrides this (method > class > this option). `false`
   * disables the default limit and the ceiling below.
   *
   * Declared Content-Length is checked in core after route matching against
   * the per-route limit, so the 413 passes the global middleware and has its
   * headers (CORS). A chunked body is counted as it arrives against the
   * matched route's limit: core hands it to the adapter that owns the stream,
   * or wraps the body of a runtime's own Request in a counter. A global
   * middleware that reads the body before routing is held to the ceiling,
   * `max(maxBodySize, all @BodyLimit values)`, the same way.
   *
   * @default 1_048_576 (1 MiB)
   */
  maxBodySize?: number | false
  /**
   * Trust proxy headers when resolving `ctx.ip`. Enable only when behind a
   * trusted reverse proxy.
   *
   * - `true` - use the leftmost entry of `x-forwarded-for`. WARNING: the
   *   leftmost element is forgeable if the proxy appends to XFF rather than
   *   overwriting it - prefer your edge's vendor header instead.
   * - `string` / `string[]` - trusted header(s) in priority order, e.g.
   *   `'cf-connecting-ip'` or `['cf-connecting-ip', 'x-real-ip']`.
   *
   * `ctx.conn.remoteAddress` is always the honest socket IP regardless of this.
   *
   * @default false
   */
  trustProxy?: boolean | string | string[]
  /**
   * Path prefix prepended to every route the app registers - controllers,
   * `app.addRoute()`, and `serveStatic()` alike. `'api'`, `'/api'` and `'/api/'`
   * are equivalent; a route registered as `/users` is then served at `/api/users`.
   *
   * The prefix is applied inside the router and never reaches `RESOLVED_PREFIX`,
   * so `@miiajs/swagger` does not see it: the spec keeps the clean paths
   * (`/users`), and swagger's own endpoints stay at their configured `path`/
   * `uiPath`. Put the prefix into `servers` manually if the spec must carry it.
   *
   * Controller routes are resolved when the module graph is processed (first
   * `init()`, `app.get()` or `fetch()`), `addRoute()` routes on the call, and
   * both bake the prefix into the route table. Passing it here applies it to
   * every route the app will ever register.
   */
  globalPrefix?: string
}

export interface ServerOptions {
  /**
   * How long a connection may stay silent - no byte either way - before the server closes it, in milliseconds, also
   * while a handler works: an event stream has to send something more often than that. A number above 0, `Infinity` or
   * `false` (no limit).
   * - Bun: up to 255_000, a longer one makes `listen()` reject; whole seconds, rounded up, and Bun 1.4 may cut 4
   *   seconds early, so not under 10_000. Not set: 255_000
   * - `@miiajs/node-server`: any. Not set: no limit
   * - Deno and `@miiajs/uws-server` have no such setting: a number logs a warning and changes nothing
   * Details: /docs/core-concepts/app-lifecycle
   */
  idleTimeout?: number | false
}

const JSON_RESPONSE_INIT = Object.freeze({
  status: 200,
  headers: Object.freeze({ 'Content-Type': 'application/json' }),
})
// Lower case, as Headers would give it: node-server sends a plain object's names as they are
const ERROR_HEADERS = Object.freeze({ 'content-type': 'application/json' })
const NOT_FOUND_INIT = Object.freeze({ status: 404, headers: ERROR_HEADERS })
const DONE = Promise.resolve()
const DEFAULT_SHUTDOWN_TIMEOUT = 5_000
// The longest Bun.serve takes, in seconds, and the default: its own, 10, cuts a handler that works longer
const MAX_BUN_IDLE_TIMEOUT = 255
// The longest delay setTimeout() keeps: a longer one fires at once
const MAX_TIMER_DELAY = 2_147_483_647
const IS_DENO = 'Deno' in globalThis
// The pipeline did not serialize the result
const UNSERIALIZED = Symbol('unserialized')

// ─── Miia Application ───────────────────────────────────────

/** Top-level application entry point. Graceful shutdown: `MiiaOptions.shutdownHooks`. */
export class Miia {
  private container = new Container()
  private router = new Router()
  private globalMiddlewares: Middleware[] = []
  private globalGuards: Guard[] = []
  private pendingModules: (Constructor | ConfiguredModule | OverrideDescriptor)[] = []
  private graphState: 'pending' | 'processed' | { error: unknown } = 'pending'
  private initialized = false
  private initPromise?: Promise<void>
  private compiledGlobalPipeline?: Pipeline
  private closeServer?: (expired: AbortSignal) => void | Promise<void>
  private logger: Logger
  /** The global logger this app put in place of `previous`, handed back by destroy(). */
  private installedLogger?: { installed: LoggerService; previous: LoggerService }
  private trustProxy: string[] | false
  private shutdownHooksOption: boolean | NodeJS.Signals[]
  /** How long destroy() waits for the server to close, null for as long as it takes. */
  private shutdownTimeout: number | null
  /** `server.idleTimeout` in milliseconds, false for no limit, undefined for what the server does by itself. */
  private idleTimeout: number | false | undefined
  private shutdownHandlersRegistered = false
  private shutdownInProgress = false
  /** The shutdown in progress: a concurrent destroy() shares it. */
  private destroying?: Promise<void>
  /**
   * The listeners listen() added. A destroy() the app calls itself removes them: otherwise every instance that
   * listens leaks one per signal. One started by a signal keeps them.
   */
  private registeredShutdownHandlers: Array<{ signal: NodeJS.Signals; listener: NodeJS.SignalsListener }> = []

  constructor(options?: MiiaOptions) {
    // Before the logger goes in: a throw here would leave it installed
    this.shutdownTimeout = shutdownTimeoutOf(options?.shutdownTimeout)
    this.idleTimeout = idleTimeoutOf(options?.server?.idleTimeout)
    if (options?.logger != null) {
      const installed: LoggerService =
        options.logger === false
          ? { log() {}, error() {}, warn() {} }
          : this.isLoggerService(options.logger)
            ? options.logger
            : new ConsoleLogger(options.logger)
      this.installedLogger = { installed, previous: Logger.getLogger() }
      Logger.setLogger(installed)
    }
    this.logger = new Logger('App')
    this.trustProxy = normalizeTrustProxy(options?.trustProxy)
    this.shutdownHooksOption = options?.shutdownHooks ?? true
    // Before any register() call, so every route registration (including
    // programmatic ones like swagger's onReady) resolves against this default.
    this.router.defaultBodyLimit = options?.maxBodySize ?? DEFAULT_BODY_LIMIT
    // Gated on truthiness, unlike defaultBodyLimit above: an empty string means
    // no prefix, and skipping the setter keeps it out of validation too.
    if (options?.globalPrefix) this.router.globalPrefix = options.globalPrefix

    // The container itself is no token: DiscoveryService gets it through the closure
    this.container.register(DiscoveryService, () => new DiscoveryService(this.container), 'singleton')
    // For providers that add routes from onReady(), as @miiajs/swagger does
    this.container.register(Router, () => this.router, 'singleton')
    // Bound to the root; inject(Resolver) gets one for its module
    this.container.registerResolver()

    // Seeded into the scope of every request, so the factory never runs.
    this.container.register(
      REQUEST_CONTEXT,
      () => {
        throw new Error('[Miia] REQUEST_CONTEXT is seeded by the request')
      },
      'request',
    )
  }

  use(...middlewares: Middleware[]): this {
    this.assertNotInitialized('use')
    this.globalMiddlewares.push(...middlewares)
    return this
  }

  useGuard(...guards: Guard[]): this {
    this.assertNotInitialized('useGuard')
    this.globalGuards.push(...guards)
    return this
  }

  register(...modules: (Constructor | ConfiguredModule | OverrideDescriptor)[]): this {
    this.assertGraphPending('register')
    this.pendingModules.push(...modules)
    return this
  }

  provide(...providers: ProviderDefinition[]): this {
    this.assertGraphPending('provide')
    if (providers.some((provider) => typeof provider !== 'function' && provider.token === REQUEST_CONTEXT)) {
      throw requestContextReplaced('provide')
    }
    for (const provider of providers) {
      if (typeof provider === 'function') {
        const scope = getMeta<InjectableMeta>(provider, INJECTABLE)?.scope ?? 'singleton'
        this.container.register(provider, () => new provider(), scope)
        this.container.provided.add(provider)
      } else {
        this.container.register(provider.token, provider.factory, provider.scope, provider.deps)
        this.container.provided.add(provider.token)
      }
    }
    return this
  }

  addRoute(
    method: HttpMethod,
    path: string,
    handler: (ctx: RequestContext) => unknown,
    options: AddRouteOptions = {},
  ): this {
    this.assertNotInitialized('addRoute')
    this.router.add(method, path, handler, options)
    return this
  }

  get<T>(token: Token<T> | AbstractConstructor<T>): T {
    if (this.initPromise === undefined) {
      return this.startup(() => {
        this.processGraph()
        return this.container.resolve<T>(token)
      })
    }
    this.processGraph()
    return this.container.resolve<T>(token)
  }

  fetch = (req: Request, env?: unknown): Response | Promise<Response> => this.dispatch(req, env, Response)

  private dispatch(req: Request, env: unknown, responseClass: ResponseClass): Response | Promise<Response> {
    if (!this.initialized) return this.initAndFetch(req, env, responseClass)

    const r = req as Request & { _pathname?: string; _search?: string }
    let pathname: string, search: string
    if (r._pathname !== undefined) {
      pathname = r._pathname
      search = r._search ?? ''
    } else {
      const parsed = fastUrlParse(req.url)
      pathname = parsed.pathname
      search = parsed.search
    }
    const ctx = new Context(req, search, env, this.trustProxy, this.container, responseClass)
    const method = req.method

    // Global middleware wraps the match too, so it sees a 404 as a NotFoundException
    if (this.compiledGlobalPipeline !== undefined) {
      return this.handleWithGlobalPipeline(this.compiledGlobalPipeline, pathname, ctx, method)
    }

    const matched = this.router.match(method, pathname)
    // Nothing can observe a 404 here, so it is answered without building an exception
    if (matched === null) {
      return new responseClass(
        method === 'HEAD' ? null : JSON.stringify(errorBody(404, `Cannot ${method} ${pathname}`)),
        NOT_FOUND_INIT,
      )
    }

    // Sync when neither the handler nor a route pipeline is async. A returned Response that respond() throws on is
    // never sent, so its body is cancelled.
    let result: unknown
    try {
      result = this.runMatched(matched, ctx, method)
      if (result instanceof Promise) {
        return result
          .then((value) => {
            result = value
            return this.respond(value, ctx, method)
          })
          .catch((error) => {
            cancelResult(result)
            return this.fail(error, ctx, pathname)
          })
      }
      return this.respond(result, ctx, method)
    } catch (error) {
      cancelResult(result)
      return this.fail(error, ctx, pathname)
    }
  }

  async init(): Promise<void> {
    if (this.initialized) return
    if (this.initPromise === undefined) {
      // Assigned before doInit() starts: constructors and the first onInit() run
      // synchronously inside it, and must already see init() as begun.
      const { promise, resolve } = Promise.withResolvers<void>()
      this.initPromise = promise
      resolve(this.doInit())
    }
    return this.initPromise
  }

  private async doInit(): Promise<void> {
    // One report for the graph, every singleton and the global guards, before the first onInit()
    this.startup(() => {
      this.processGraph()
      this.registerGlobalGuards()
      this.container.constructAll()
      this.checkGlobalGuards()
    })
    await this.container.initAll()
    this.compilePipelines()
    await this.container.bootstrapAll()
    this.initialized = true
  }

  listen(port: number): Promise<void>
  listen(port: number, hostname: string): Promise<void>
  listen(port: number, adapter: ListenAdapter): Promise<void>
  listen(port: number, hostname: string, adapter: ListenAdapter): Promise<void>
  async listen(port: number, hostnameOrAdapter?: string | ListenAdapter, adapter?: ListenAdapter): Promise<void> {
    const hostname = typeof hostnameOrAdapter === 'string' ? hostnameOrAdapter : '0.0.0.0'
    const cb = typeof hostnameOrAdapter === 'function' ? hostnameOrAdapter : adapter

    await this.init()

    // Routes are all registered by now (init() runs onReady hooks, e.g. swagger)
    const ceiling = this.router.adapterBodyCeiling

    try {
      if (cb) {
        let responseClass: ResponseClass = Response
        const fetch = (req: Request, env?: unknown) => this.dispatch(req, env, responseClass)
        const result = await cb({
          port,
          hostname,
          fetch,
          logger: this.logger,
          maxBodySize: ceiling,
          fetchBodyLimit: ceiling,
          idleTimeout: this.idleTimeout,
          setResponseClass: (C) => {
            responseClass = C
          },
        })
        if (result && typeof (result as ServerHandle).close === 'function') {
          this.closeServer = () => (result as ServerHandle).close()
        }
      } else if ('Bun' in globalThis) {
        const server = globalThis.Bun.serve({
          fetch: this.fetch,
          port,
          hostname,
          idleTimeout: bunIdleTimeout(this.idleTimeout),
          // Core answers an oversized body: Bun would before any middleware, with an empty 413 or a reset
          maxRequestBodySize: Number.MAX_SAFE_INTEGER,
        })
        this.closeServer = (expired) => closeBunServer(server, expired)
      } else if ('Deno' in globalThis) {
        if (typeof this.idleTimeout === 'number') {
          this.logger.warn('server.idleTimeout has no effect on Deno: Deno.serve has no such setting')
        }
        const server = globalThis.Deno.serve(
          {
            port,
            hostname,
            onListen: () => {},
          },
          this.fetch,
        )
        this.closeServer = () => server.shutdown()
      } else {
        throw new Error(
          'No runtime detected. Pass a server adapter to listen():\n' +
            "import { serve } from '@miiajs/node-server'\n" +
            'await app.listen(3000, serve)',
        )
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.error(`Failed to start server on port ${port}: ${message}`)
      throw error
    }

    this.logger.log(`Listening on http://${hostname}:${port}`)

    this.registerShutdownHandlers()
  }

  destroy(): Promise<void> {
    // Cleared when it settles: a later destroy() runs again.
    this.destroying ??= this.runDestroy().finally(() => {
      this.destroying = undefined
      this.restoreLogger()
    })
    return this.destroying
  }

  private async runDestroy(): Promise<void> {
    // Started by a signal, the handlers stay until process.exit(): one Ctrl+C or `systemctl stop` can deliver a
    // second signal, and without a handler it would kill the process in the middle of the shutdown
    if (!this.shutdownInProgress) {
      const emitter: NodeJS.EventEmitter = process
      for (const { signal, listener } of this.registeredShutdownHandlers) {
        emitter.off(signal, listener)
      }
      this.registeredShutdownHandlers = []
      // Allow re-registration on subsequent listen() (rare reload patterns).
      this.shutdownHandlersRegistered = false
    }

    const failures: ShutdownFailure[] = []
    // Taken before the call: a second destroy() must not close the server again.
    const closeServer = this.closeServer
    this.closeServer = undefined
    try {
      if (closeServer !== undefined) await this.closeWithin(closeServer)
    } catch (error) {
      failures.push({ source: 'closeServer()', error })
    }
    failures.push(...(await this.container.destroyAll()))
    if (failures.length === 0) {
      this.logger.log('Shutdown complete')
      return
    }
    for (const { source, error } of failures) {
      this.logger.error(
        `${source} failed during shutdown`,
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      )
    }
    if (failures.length === 1) throw failures[0]!.error
    throw new AggregateError(
      failures.map((f) => f.error),
      `[Miia] Shutdown finished with ${failures.length} errors`,
    )
  }

  /**
   * Closes the server, waiting at most `shutdownTimeout`: past it the shutdown goes on with connections still open. A
   * close that fails after that is no unhandled rejection, Promise.race() has a handler on it.
   */
  private async closeWithin(closeServer: (expired: AbortSignal) => void | Promise<void>): Promise<void> {
    const expiry = new AbortController()
    const closing = Promise.resolve(closeServer(expiry.signal))
    const timeout = this.shutdownTimeout
    if (timeout === null) return closing
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), timeout)
    })
    try {
      if (!(await Promise.race([closing.then(() => false), expired]))) return
    } finally {
      clearTimeout(timer)
    }
    expiry.abort()
    this.logger.warn(`The server did not close within ${timeout} ms, shutting down with connections still open`)
  }

  private registerShutdownHandlers(): void {
    if (this.shutdownHandlersRegistered) return
    if (this.shutdownHooksOption === false) return

    const requested: NodeJS.Signals[] = Array.isArray(this.shutdownHooksOption)
      ? this.shutdownHooksOption
      : ['SIGTERM', 'SIGINT', 'SIGHUP']

    // Windows has no SIGHUP and process.on('SIGHUP') warns there: skipped silently
    const signals = requested.filter((sig) => {
      if (process.platform === 'win32' && sig === 'SIGHUP') return false
      return true
    })

    if (signals.length === 0) return

    this.shutdownHandlersRegistered = true

    const handler = async (signal: NodeJS.Signals): Promise<void> => {
      if (this.shutdownInProgress) return
      this.shutdownInProgress = true
      this.logger.log(`Received ${signal}, shutting down gracefully...`)
      try {
        await this.destroy()
        process.exit(0)
      } catch (err) {
        // Message only: destroy() has already logged each failure with its stack.
        this.logger.error(`Shutdown failed: ${err instanceof Error ? err.message : String(err)}`)
        process.exit(1)
      }
    }

    for (const signal of signals) {
      const listener: NodeJS.SignalsListener = () => {
        void handler(signal)
      }
      process.on(signal, listener)
      this.registeredShutdownHandlers.push({ signal, listener })
    }
  }

  private async initAndFetch(req: Request, env: unknown, responseClass: ResponseClass): Promise<Response> {
    await this.init()
    return this.dispatch(req, env, responseClass)
  }

  // ─── Private ─────────────────────────────────────────────────

  /**
   * Loads every registered module once, on the first `init()` / `get()` / `fetch()`.
   * The state flips before `load()` runs, so a failed graph is never reloaded on top
   * of the loader's partial state - every later call rethrows the first error. The
   * loader is dropped after it: the container keeps the graph.
   */
  private processGraph(): void {
    const state = this.graphState
    if (state === 'processed') return
    if (state !== 'pending') throw state.error
    this.graphState = 'processed'
    try {
      new ModuleLoader(this.router, this.container).load(...this.pendingModules)
    } catch (error) {
      this.graphState = { error }
      throw error
    }
    this.pendingModules = []
  }

  /**
   * The start-up window: boundary violations are collected into one report. The report, or an error that
   * escaped with violations appended, leaves the app dead - every later init() / get() / fetch() rethrows it.
   */
  private startup<T>(fn: () => T): T {
    try {
      return this.container.collect(fn)
    } catch (error) {
      if (isBoundaryReport(error)) this.graphState = { error }
      throw error
    }
  }

  private assertGraphPending(method: string): void {
    if (this.graphState === 'pending') return
    if (this.graphState === 'processed') {
      throw new Error(
        `[Miia] ${method}() after the module graph was processed (first init(), app.get() or fetch()) - ` +
          'register all modules and providers before that',
      )
    }
    throw new Error(`[Miia] ${method}() after the module graph failed to process (see the first error)`)
  }

  // initPromise, not initialized: a call made while init() is still awaiting hooks
  // would otherwise pass and be lost, since nothing recompiles the pipelines later.
  private assertNotInitialized(method: string): void {
    if (this.initPromise !== undefined) {
      throw new Error(`[Miia] ${method}() after init() - configure the app before init()/listen()`)
    }
  }

  /**
   * Body limit, params, then the route pipeline or the bare handler. Returns the handler's result, a promise
   * of it when anything on the way is async; a 413 is thrown, so the global middleware sees it.
   */
  private runMatched(matched: MatchResult, ctx: Context, method: string): unknown {
    if (method !== 'GET' && method !== 'HEAD') {
      if (matched.bodyLimit === false) {
        this.liftBodyLimit(ctx)
      } else {
        const tooLarge = this.checkBodyLimit(ctx, matched.bodyLimit)
        if (tooLarge) throw tooLarge
      }
    }

    ctx.params = matched.params
    // The cache policy written from here on is the route's
    ctx.res._route = 1

    const pipeline = matched.compiledPipeline
    if (pipeline === undefined) return matched.handler(ctx)
    let result: unknown
    // Serialized first: a value that does not serialize leaves the result and the phase as a handler that threw. A
    // handler that fails marks the route as thrown at once, so a route middleware that answers it is treated as a
    // global one would be.
    return pipeline(ctx, () => {
      let value: unknown
      try {
        value = matched.handler(ctx)
      } catch (error) {
        ctx.res._route = 3
        throw error
      }
      if (value instanceof Promise) {
        return value.then(
          (v) => {
            serializeRouteResult(ctx, v, method)
            result = v
            ctx.res._phase = 1
          },
          (error) => {
            ctx.res._route = 3
            throw error
          },
        )
      }
      serializeRouteResult(ctx, value, method)
      result = value
      ctx.res._phase = 1
      return DONE
    }).then(
      () => {
        if (ctx.res._route === 1) ctx.res._route = 2
        // A route middleware answered the handler's error: the type the route holds is that answer's
        else ctx.res._typeBefore = undefined
        return result
      },
      // A middleware threw after the handler returned: a Response it returned is never sent
      (error) => {
        ctx.res._route = 3
        cancelResult(result)
        throw error
      },
    )
  }

  private handleWithGlobalPipeline(
    pipeline: Pipeline,
    pathname: string,
    ctx: Context,
    method: string,
  ): Promise<Response> {
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        this.capBody(ctx)
      } catch (error) {
        return Promise.resolve(this.fail(error, ctx, pathname))
      }
    }
    let result: unknown
    return pipeline(ctx, () => {
      const matched = this.router.match(method, pathname)
      // Rejected, not thrown: the throw would only be caught by compose() again
      if (matched === null) return Promise.reject(notFound(method, pathname))
      const res = ctx.res
      // Serialized and marked here unless a route pipeline did already: a write in it may have moved the phase on.
      // A value that is not a promise came straight from the handler. A value that does not serialize is the
      // route's failure, as a throw is.
      let value: unknown
      try {
        value = this.runMatched(matched, ctx, method)
        if (!(value instanceof Promise)) serializeResult(ctx, value, method)
      } catch (error) {
        if (res._route === 1) res._route = 3
        throw error
      }
      if (value instanceof Promise) {
        return value.then(
          (v) => {
            if (matched.compiledPipeline === undefined) serializeRouteResult(ctx, v, method)
            result = v
            if (res._phase === 0) res._phase = 1
            if (res._route === 1) res._route = 2
          },
          (error) => {
            if (res._route === 1) res._route = 3
            throw error
          },
        )
      }
      result = value
      if (res._phase === 0) res._phase = 1
      if (res._route === 1) res._route = 2
      return DONE
    })
      .then(() => this.respond(result, ctx, method))
      .catch((error) => {
        // A global middleware threw after the handler returned, or respond() did
        cancelResult(result)
        return this.fail(error, ctx, pathname)
      })
  }

  /**
   * The one place a result becomes the response, then the request scope ends. A body the handler or a
   * middleware already set is kept, under its own Content-Type, for GET and HEAD alike; HEAD never
   * serializes the result, it only gets the Content-Type a GET would, and a stream set on `ctx.res` or the
   * body of a returned Response is cancelled. Under 204, 205 or 304 there is no body at all: the result is
   * dropped, and a body set on `ctx.res` too. A returned Response wins over `ctx.res`. A body or a redirect a
   * middleware writes to `ctx.res` after the handler returned wins in turn: the result is dropped whatever it
   * is, a Response with its body cancelled unless `ctx.res` holds it, and the response is built from
   * `ctx.res`; a `json()` / `text()` / `html()` among those writes has dropped the headers of the bytes it
   * replaced. Under a status of 300 or more but 304 that a middleware set after the handler returned, or answered
   * with after the route threw, the route's cache policy is put back (`_restorePolicy()`). A returned `ctx.res` is no
   * result: the response is built from it. A result a pipeline
   * serialized as the handler returned it (`serializeResult()`) goes out as that text; one it did not - no
   * pipeline, or a status without a body that a middleware changed after it - is serialized here, through
   * `_jsonText()`, which drops no header of the handler.
   */
  private respond(result: unknown, ctx: Context, method: string): Response {
    const res = ctx.res
    // Cleared whether it is used or not: ctx does not keep the text once the response is built
    const serialized = ctx._serialized
    if (serialized !== UNSERIALIZED) ctx._serialized = UNSERIALIZED
    if (result === res) result = undefined
    if (res._phase === 2) {
      if (result instanceof Response) cancelResponseBody(result, bodyOf(res))
      result = undefined
    }
    // An answer in place of a route that threw, or an error or a redirect a middleware sets after the handler: the
    // route's permission to cache is not its. A 304 carries the policy a 200 would (RFC 9110), a 412 the validators
    if (res._route === 3) {
      const status = res.getStatus()
      if (status !== 304) {
        res._restorePolicy()
        if (status !== 412) dropValidators(res)
      }
    } else if (res._lateStatus) {
      const status = res.getStatus()
      if (status >= 300 && status !== 304) res._restorePolicy()
    }
    let response: Response
    if (result !== undefined && !res._modified && method !== 'HEAD' && !(result instanceof Response)) {
      response = new res._responseClass(serialized === UNSERIALIZED ? jsonText(result) : serialized, JSON_RESPONSE_INIT)
    } else if (result instanceof Response) {
      if (method === 'HEAD') cancelResponseBody(result)
      if (IS_DENO) assertWritableHeaders(result.headers)
      response =
        method === 'HEAD' ? new res._responseClass(null, { status: result.status, headers: result.headers }) : result
    } else if (isNullBodyStatus(res.getStatus())) {
      response = withoutBody(res)
    } else {
      if (result !== undefined && !hasBody(res)) {
        if (method !== 'HEAD') sendJson(res, result, serialized)
        else if (!headersOf(res)?.has('content-type')) res.header('Content-Type', 'application/json')
      }
      if (method === 'HEAD') {
        cancelBody(bodyOf(res))
        response = new res._responseClass(null, { status: res.getStatus(), headers: headersOf(res) ?? undefined })
      } else {
        response = res._build()
      }
    }
    // The response may hold the headers of ctx.res as they are: a request-scoped onDestroy() writes to a copy
    if (ctx._scope instanceof Map) res._detachHeaders()
    ctx._endScope()
    return response
  }

  /** The error response, then the request scope ends - even when building it throws. */
  private fail(error: unknown, ctx: Context, pathname: string): Response {
    ctx._serialized = UNSERIALIZED
    try {
      return this.handleError(error, ctx, pathname)
    } finally {
      if (ctx._scope instanceof Map) ctx.res._detachHeaders()
      ctx._endScope()
    }
  }

  /** Global guards not declared in a module are built with every other singleton, before any onInit(). */
  private registerGlobalGuards(): void {
    for (const guardCtor of this.globalGuards) {
      if (!this.container.has(guardCtor)) this.container.registerGuard(guardCtor)
    }
  }

  /** From the root: a declared guard must be exported to it, what an undeclared one injected must be visible. */
  private checkGlobalGuards(): void {
    for (const guardCtor of this.globalGuards) this.container.checkGuard(guardCtor, 'root')
  }

  private compilePipelines(): void {
    this.compiledGlobalPipeline = this.globalMiddlewares.length > 0 ? compose(this.globalMiddlewares) : undefined

    const globalGuards: GlobalGuardBinding[] = this.globalGuards.map((guardCtor) => {
      const middleware = guardToMiddleware(this.container.resolve<CanActivate>(guardCtor))
      return { guardClass: guardCtor, middleware }
    })

    this.router.compileAll(globalGuards)
  }

  /** Unless something has replaced it since, the global logger goes back to what it was before this app. */
  private restoreLogger(): void {
    if (this.installedLogger === undefined) return
    if (Logger.getLogger() === this.installedLogger.installed) Logger.setLogger(this.installedLogger.previous)
    this.installedLogger = undefined
  }

  private isLoggerService(value: LoggerService | LoggerConfig): value is LoggerService {
    return typeof (value as LoggerService).log === 'function'
  }

  /**
   * Rejects a body that declares too much, and makes the route's limit hold
   * for one that declares nothing.
   *
   * Left alone: a body read before routing, a non-`Request` object.
   */
  private checkBodyLimit(ctx: Context, limit: number): PayloadTooLargeException | null {
    const req = ctx.req
    // Read ahead of any wrap: Bun drops the implicit multipart Content-Type of a
    // FormData request rebuilt with another body before its headers were read
    const cl = req.headers.get('content-length')
    // NaN comparisons are false, so a malformed Content-Length is not rejected
    // on its face - it falls through to the byte count below.
    const declared = cl === null ? Number.NaN : +cl
    if (declared > limit) {
      return new PayloadTooLargeException(`Request body of ${cl} bytes exceeds the ${limit} byte limit`)
    }

    if (!(declared >= 0)) {
      if ('_bodyLimit' in req) {
        if (!req.bodyUsed) {
          const owned = req as Request & { _bodyLimit: number | null }
          owned._bodyLimit = Math.min(owned._bodyLimit ?? Number.POSITIVE_INFINITY, limit)
        }
      } else if (hasUncountedBody(req)) {
        ctx._limitBody(limit)
      }
    }
    return null
  }

  /** A route without a limit: the ceiling held until it was matched. A lower cap the adapter was given stays. */
  private liftBodyLimit(ctx: Context): void {
    const req = ctx.req as Request & { _bodyLimit?: number | null }
    const ceiling = this.router.adapterBodyCeiling
    if (ceiling !== false && typeof req._bodyLimit === 'number' && req._bodyLimit >= ceiling) {
      req._bodyLimit = Number.POSITIVE_INFINITY
    }
  }

  /**
   * Holds a body to the ceiling before the route is known, when a global middleware may read it. One that declares a
   * length within the ceiling is left as it is, and one with a `_bodyLimit` slot to the adapter that owns it.
   */
  private capBody(ctx: Context): void {
    const ceiling = this.router.adapterBodyCeiling
    const req = ctx.req
    if (ceiling === false || '_bodyLimit' in req) return
    // Read ahead of the wrap, as in checkBodyLimit()
    const cl = req.headers.get('content-length')
    const declared = cl === null ? Number.NaN : +cl
    if (declared >= 0 && declared <= ceiling) return
    if (hasUncountedBody(req)) ctx._limitBody(ceiling)
  }

  /**
   * The route's pattern, not the path: a value in it can be a token. Matched again here, so a request that works pays
   * nothing.
   */
  private unhandledMessage(method: string, pathname: string): string {
    const matched = this.router.match(method, pathname)
    return `Unhandled error in ${method} ${matched === null ? '(no route)' : `/${matched.pattern}`}`
  }

  private handleError(error: unknown, ctx: Context, pathname: string): Response {
    // Before the logger, which can throw, and the return for a ctx.res without headers, which stream() leaves
    cancelBody(bodyOf(ctx.res))
    let httpError: HttpException

    if (error instanceof HttpException && isResponseStatus(error.statusCode)) {
      httpError = error
    } else if (isBodyLimitError(error)) {
      // An adapter's or Bun's body cap, exceeded while the body was read
      httpError = new PayloadTooLargeException(error.message)
    } else {
      this.logger.error(this.unhandledMessage(ctx.req.method, pathname), errorTrace(error), 'RequestHandler', error)
      httpError = new InternalServerException()
    }

    const status = httpError.statusCode
    let body: string | null = null
    if (ctx.req.method !== 'HEAD') {
      const json = errorJson(httpError)
      body = json.text
      if (json.dropped !== null) {
        const reason = json.dropped instanceof Error ? json.dropped.message : String(json.dropped)
        this.logger.warn(
          `The ${status} error response did not serialize, sent without its details: ${reason}`,
          'RequestHandler',
        )
      }
    }

    // Preserve middleware-set headers (CORS, X-Request-Id, tracing, Set-Cookie, ...) and what the route set for the
    // error (WWW-Authenticate, Retry-After, Allow, a 416's Content-Range). What described a body goes; after the
    // handler returned, what described its answer too. Once the route ran, its cache policy goes back unless it is
    // restrictive. Edited in place, not copied: the response is the last use of them, and a request with a request
    // scope gets a copy before its onDestroy() runs (fail()).
    const res = ctx.res
    const headers = headersOf(res)
    if (headers === null) return new res._responseClass(body, { status, headers: ERROR_HEADERS })
    if (res._phase !== 0) {
      for (const name of ERROR_BODY_HEADERS) headers.delete(name)
      res._restorePolicy()
    } else {
      for (const name of BODY_HEADERS_TO_STRIP) headers.delete(name)
      if (res._route !== 0) {
        for (const name of THROWN_BODY_HEADERS) headers.delete(name)
        // A 412 may carry the current validators; on any other error Last-Modified would lend it heuristic freshness
        if (status !== 412) dropValidators(res)
        res._restorePolicy()
      }
    }
    headers.set('Content-Type', 'application/json')
    return new res._responseClass(body, { status, headers })
  }
}

// Class-based RequestContext for deterministic hidden classes on hot path.
// Object literals with mixed getters/methods cause hidden-class transitions per
// property assignment in V8; a constructor with fixed field order does not.
class Context implements RequestContext {
  req: Request
  res: ResponseBuilder
  params: Record<string, any> = {}
  private _search: string
  private _query: Record<string, string> | null = null
  private _rawQuery: URLSearchParams | null = null
  private _jsonPromise: Promise<unknown> | null = null
  private _textPromise: Promise<string> | null = null
  private _env: unknown
  private _trustProxy: string[] | false
  private _connInfo: ConnInfo | null = null
  private _cookieJar: CookieJar | null = null
  private _container: Container
  /** @internal */
  _scope: Map<AnyToken, unknown> | typeof CLOSED | null = null
  /** The handler's result as the pipeline serialized it, for respond(). @internal */
  _serialized: string | typeof UNSERIALIZED = UNSERIALIZED

  constructor(
    req: Request,
    search: string,
    env: unknown,
    trustProxy: string[] | false,
    container: Container,
    responseClass: ResponseClass,
  ) {
    this.req = req
    this.res = new ResponseBuilder(responseClass)
    this._search = search
    this._env = env
    this._trustProxy = trustProxy
    this._container = container
  }

  get conn(): ConnInfo {
    return (this._connInfo ??= resolveConn(this.req, this._env))
  }

  get cookies(): CookieJar {
    return (this._cookieJar ??= new CookieJar(this.req, this.res))
  }

  get ip(): string | undefined {
    if (this._trustProxy !== false) {
      for (const name of this._trustProxy) {
        const value = this.req.headers.get(name)
        if (!value) continue
        let candidate: string
        if (name === 'x-forwarded-for') {
          const comma = value.indexOf(',')
          candidate = (comma === -1 ? value : value.substring(0, comma)).trim()
        } else {
          candidate = value.trim() // vendor headers (cf-connecting-ip etc.) are single-value
        }
        if (candidate) return candidate
        // Deliberate: an empty leftmost XFF entry (" , 2.2.2.2") moves on to the next header or the socket,
        // never to a later entry, which is trusted even less
      }
    }
    return this.conn.remoteAddress
  }

  get query(): Record<string, string> {
    if (this._query === null) {
      this._rawQuery ??= new URLSearchParams(this._search)
      this._query = Object.fromEntries(this._rawQuery)
    }
    return this._query
  }

  set query(v: Record<string, string>) {
    this._query = v
  }

  get rawQuery(): URLSearchParams {
    this._rawQuery ??= new URLSearchParams(this._search)
    return this._rawQuery
  }

  set rawQuery(v: URLSearchParams) {
    this._rawQuery = v
  }

  json<T = any>(): Promise<T> {
    return (this._jsonPromise ??= this.text().then(parseJsonBody)) as Promise<T>
  }

  text(): Promise<string> {
    return (this._textPromise ??= this.req.text().catch((error: unknown) => {
      throw isBodyLimitError(error) ? new PayloadTooLargeException(error.message) : error
    }))
  }

  _setBody(value: unknown): void {
    this._jsonPromise = Promise.resolve(value)
  }

  /**
   * The body counted against `limit` from here on: `req` becomes a copy whose `_conn` answers for the original, since
   * Bun's `requestIP()` knows only that one and adapters and TestApp put `_conn` on it. Bun hands a request with an
   * invalid `Host` over with a relative url, which `new Request()` does not take. @internal
   */
  _limitBody(limit: number): void {
    const original = this.req
    const env = this._env
    let conn: ConnInfo | undefined
    let limited: Request
    try {
      limited = limitedRequest(original, limit)
    } catch (error) {
      throw URL.canParse(original.url) ? error : new BadRequestException('Invalid Host header')
    }
    Object.defineProperty(limited, '_conn', { get: () => (conn ??= resolveConn(original, env)) })
    this.req = limited
  }

  resolve<T>(token: Token<T> | AbstractConstructor<T>): T {
    return this._container.resolveInRequest(token, this)
  }

  /** The pipeline has finished and the response is built: closes the scope, its instances get onDestroy(). @internal */
  _endScope(): void {
    const scope = this._scope
    this._scope = CLOSED
    if (scope instanceof Map) this._container.destroyRequestScope(scope, this)
  }
}

/**
 * A header value Deno cannot write makes it panic, so a returned Response is checked before it gets there.
 * @internal Exported for tests, not from the package.
 */
export function assertWritableHeaders(headers: Headers): void {
  for (const [name, value] of headers) headerValue(name, value)
}

/**
 * An error's JSON. Tried as it is first (no cost on the usual path); then with bigints as strings, so a schema issue
 * that holds one (zod's `maximum: 100n`) keeps its details; then without the details (a cycle, a `toJSON()` that throws
 * or gives nothing), the status and message still going out. `dropped` is null when nothing was left out.
 */
function errorJson(error: HttpException): { text: string; dropped: unknown } {
  try {
    return { text: jsonText(error.toJSON()), dropped: null }
  } catch {}
  let dropped: unknown
  try {
    const text = JSON.stringify(error.toJSON(), (_key, value) => (typeof value === 'bigint' ? value.toString() : value))
    if (text !== undefined) return { text, dropped: null }
    dropped = new TypeError('Value is not JSON serializable')
  } catch (err) {
    dropped = err
  }
  return { text: jsonText(errorBody(error.statusCode, error.message)), dropped }
}

/**
 * `new Response()` throws for a status outside 200..599, and one without a body cannot carry the JSON of the error, so
 * an exception with either cannot be the error response.
 */
function isResponseStatus(code: number): boolean {
  return Number.isInteger(code) && code >= 200 && code <= 599 && !isNullBodyStatus(code)
}

/**
 * The body of a returned Response that is not sent, unless it is `keep`. A Response class with a lazy body (an
 * adapter's `LightResponse`, srvx's `FastResponse`) builds it on first read and can throw there (a `statusText` that is
 * not a ByteString).
 */
function cancelResponseBody(response: Response, keep?: unknown): void {
  try {
    const body = response.body
    if (body !== keep) cancelBody(body)
  } catch {}
}

/** A result that never became the response: the body of a returned Response is cancelled. */
function cancelResult(result: unknown): void {
  if (result instanceof Response) cancelResponseBody(result)
}

/** The response of a null body status: a body set on `ctx.res` is dropped with the headers that described it. */
function withoutBody(res: ResponseBuilder): Response {
  const body = (res as unknown as { _body: BodyInit | null })._body
  const headers = headersOf(res)
  if (body !== null) {
    cancelBody(body)
    if (headers !== null) for (const name of BODY_HEADERS_TO_STRIP) headers.delete(name)
  }
  return new res._responseClass(null, { status: res.getStatus(), headers: headers ?? undefined })
}

/** The validators of a resource the route did not answer for. */
function dropValidators(res: ResponseBuilder): void {
  const headers = headersOf(res)
  if (headers === null) return
  headers.delete('etag')
  headers.delete('last-modified')
}

const CLOSE_GRACE_MS = 500

/**
 * `stop()` waits for requests in flight, and also for a connection whose request was answered before its body was read:
 * until its idle timeout. Once no request is left, such a connection gets a moment to take its answer and is closed.
 */
async function closeBunServer(server: ReturnType<typeof globalThis.Bun.serve>, expired: AbortSignal): Promise<void> {
  let closed = false
  const closing = server.stop().then(() => {
    closed = true
  })
  for (let quiet = 0; !closed && !expired.aborted && quiet < CLOSE_GRACE_MS; ) {
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 20))])
    quiet = server.pendingRequests === 0 ? quiet + 20 : 0
  }
  if (closed) return
  // Expired with an answer still on its way: it goes on, and the shutdown does not wait for it
  await (server.pendingRequests === 0 ? server.stop(true) : closing)
}

/**
 * Whether the handler or a middleware already gave the response a body, or made it a redirect, which has none - `_body`
 * and `_redirected` are private to ResponseBuilder.
 */
function hasBody(res: ResponseBuilder): boolean {
  const { _body, _redirected } = res as unknown as { _body: BodyInit | null; _redirected: boolean }
  if (_body !== null) return true
  const status = res.getStatus()
  return _redirected && status >= 300 && status < 400
}

/** The body set so far - `_body` is private to ResponseBuilder. */
function bodyOf(res: ResponseBuilder): BodyInit | null {
  return (res as unknown as { _body: BodyInit | null })._body
}

/** Whether a stack collected at limit 0 is its first line (V8: Node, Deno) or none at all (JSC: Bun). */
let firstLineStacks: boolean | undefined

/**
 * The 404 global middleware can observe. On V8 its stack is cut to the first line: collecting it walks every
 * async frame of the onion. JSC collects stacks lazily and cheaply, and writing one there costs more than
 * that, so on Bun it is built as usual - a string stack on every runtime.
 */
function notFound(method: string, pathname: string): NotFoundException {
  firstLineStacks ??= stackAtLimitZero()
  if (!firstLineStacks) return new NotFoundException(`Cannot ${method} ${pathname}`)
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 0
  try {
    return new NotFoundException(`Cannot ${method} ${pathname}`)
  } finally {
    Error.stackTraceLimit = limit
  }
}

function stackAtLimitZero(): boolean {
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 0
  try {
    return typeof new Error().stack === 'string'
  } finally {
    Error.stackTraceLimit = limit
  }
}

/**
 * The handler's result serialized where the middleware around it sees a failure, as respond() would serialize it: not
 * for HEAD, a Response or `ctx.res`, next to a body or a redirect set on `ctx.res` or under a status without a body.
 */
function serializeResult(ctx: Context, value: unknown, method: string): void {
  if (value === undefined || value === ctx.res || value instanceof Response || method === 'HEAD') return
  const res = ctx.res
  if (hasBody(res) || isNullBodyStatus(res.getStatus())) return
  ctx._serialized = jsonText(value)
}

/** serializeResult() with no route pipeline around the handler: a value that does not serialize is the route's failure. */
function serializeRouteResult(ctx: Context, value: unknown, method: string): void {
  try {
    serializeResult(ctx, value, method)
  } catch (error) {
    if (ctx.res._route === 1) ctx.res._route = 3
    throw error
  }
}

/** A returned value goes out as JSON, under the Content-Type the handler set if it set one. */
function sendJson(res: ResponseBuilder, value: unknown, serialized: string | typeof UNSERIALIZED): void {
  const type = headersOf(res)?.get('content-type') ?? null
  res._jsonText(serialized === UNSERIALIZED ? jsonText(value) : serialized)
  if (type !== null) res.header('Content-Type', type)
}

/** An empty body is no body; anything else that does not parse is the client's mistake. */
function parseJsonBody(text: string): unknown {
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new BadRequestException('Malformed JSON body')
  }
}

/** The `shutdownTimeout` option in milliseconds, null to wait as long as closing the server takes. */
function shutdownTimeoutOf(option: unknown): number | null {
  if (option === undefined) return DEFAULT_SHUTDOWN_TIMEOUT
  if (option === false) return null
  if (typeof option !== 'number' || !(option > 0)) {
    throw new TypeError(`[Miia] shutdownTimeout must be a number above 0, Infinity or false, got ${String(option)}`)
  }
  return option > MAX_TIMER_DELAY ? null : option
}

/** The `server.idleTimeout` option in milliseconds, false for no limit, undefined when it is not set. */
function idleTimeoutOf(option: unknown): number | false | undefined {
  if (option === undefined || option === false) return option
  if (typeof option !== 'number' || !(option > 0)) {
    throw new TypeError(`[Miia] server.idleTimeout must be a number above 0, Infinity or false, got ${String(option)}`)
  }
  return option > MAX_TIMER_DELAY ? false : option
}

/** `idleTimeout` as Bun.serve takes it: whole seconds, 0 for no limit. */
function bunIdleTimeout(ms: number | false | undefined): number {
  if (ms === undefined) return MAX_BUN_IDLE_TIMEOUT
  if (ms === false) return 0
  const seconds = Math.ceil(ms / 1000)
  if (seconds > MAX_BUN_IDLE_TIMEOUT) {
    throw new Error(`[Miia] server.idleTimeout is at most 255000 ms on Bun, got ${ms} - use false for no limit`)
  }
  return seconds
}

/** Normalize the `trustProxy` option into a lowercased trusted-header list, or `false`. */
function normalizeTrustProxy(option: boolean | string | string[] | undefined): string[] | false {
  if (!option) return false
  if (option === true) return ['x-forwarded-for']
  if (typeof option === 'string') return [option.toLowerCase()]
  return option.map((h) => h.toLowerCase())
}

/**
 * Resolve socket-level connection info from the runtime, by priority:
 * 1. `req._conn` - set by node-server/uws-server adapters and TestApp;
 * 2. Bun: `env.requestIP(req)` -> `{ address, port, family }` (closed conn -> null -> `{}`);
 * 3. Deno: `env.remoteAddr` -> `{ hostname, port }`;
 * 4. otherwise `{}`.
 */
function resolveConn(req: Request, env: unknown): ConnInfo {
  const fromAdapter = (req as { _conn?: ConnInfo })._conn
  if (fromAdapter) return fromAdapter

  if (env && typeof (env as { requestIP?: unknown }).requestIP === 'function') {
    // Bun: field names differ from ConnInfo - map explicitly.
    const addr = (
      env as { requestIP: (r: Request) => { address: string; port: number; family: string } | null }
    ).requestIP(req)
    if (!addr) return {}
    return { remoteAddress: addr.address, remotePort: addr.port, family: addr.family as 'IPv4' | 'IPv6' }
  }

  const remoteAddr = (env as { remoteAddr?: { hostname?: string; port?: number } } | undefined)?.remoteAddr
  if (remoteAddr && typeof remoteAddr.hostname === 'string') {
    // Deno: ConnInfo['Addr'] with a `hostname` field.
    return {
      remoteAddress: remoteAddr.hostname,
      remotePort: remoteAddr.port,
      family: remoteAddr.hostname.includes(':') ? 'IPv6' : 'IPv4',
    }
  }

  return {}
}

/** Lightweight URL parse for HTTP request URLs (always have pathname, never have fragment) */
function fastUrlParse(url: string): { pathname: string; search: string } {
  // Bun hands a request with an invalid Host over with a relative url
  const pathStart = url.charCodeAt(0) === 47 ? 0 : url.indexOf('/', url.indexOf('//') + 2)
  const searchStart = url.indexOf('?', pathStart)
  if (searchStart === -1) {
    return { pathname: url.substring(pathStart), search: '' }
  }
  return {
    pathname: url.substring(pathStart, searchStart),
    search: url.substring(searchStart + 1),
  }
}
