import type { ConfiguredModule, OptionsOrFactory } from '@miiajs/core'
import { provider, resolveOptions } from '@miiajs/core'
import { MessageBus } from './message-bus.js'
import { type IdempotencyStore } from './idempotency.js'
import { busToken, idempotencyStoreToken, optionsToken, transportToken } from './tokens.js'
import { type DispatchMode, type InitialPosition, type MessageTransport } from './types.js'

/**
 * Bus-level defaults for dispatch behavior. Per-handler `@On({ mode, concurrency })`
 * overrides these; if neither this nor the handler declares a value, the
 * transport's `defaultMode` and a concurrency of `1` apply.
 */
export interface DispatchDefaults {
  mode?: DispatchMode
  concurrency?: number
}

export interface MessagingModuleOptions {
  transport: MessageTransport
  /**
   * Optional idempotency store for `@Idempotent` handlers. MessageBus throws
   * at startup if any handler is annotated with `@Idempotent` but no store
   * is configured here.
   */
  idempotency?: IdempotencyStore
  /**
   * Bus-wide dispatch defaults. Resolution chain at `MessageBus.onReady()`:
   *
   *   `@On({ mode, concurrency })` > this `dispatch` > `transport.defaultMode` (and 1).
   */
  dispatch?: DispatchDefaults
  /**
   * Prefix of auto-derived group names (`<appName>:<topic>__<Class>_<method>`), so services sharing a broker do not
   * split each other's messages through same-named handlers. Topics and an explicit `@On({ group })` are not prefixed.
   */
  appName?: string
  /**
   * Bus default for where a newly created subscription starts reading. Per-handler `@On({ initialPosition })`
   * overrides it; broadcast handlers ignore it and always start at `'latest'`. Default `'latest'`.
   */
  initialPosition?: InitialPosition
}

/**
 * Registers a transport, an optional idempotency store and `MessageBus`. `{ name }` adds a named bus next to the
 * default one: handlers pick it with `@On(event, { bus: name })`, providers with `inject(messageBus(name))`.
 *
 * @example
 * ```ts
 * MessagingModule.configure((resolve) => ({
 *   transport: redisStreamsTransport({ url: resolve(ConfigService).getOrThrow('REDIS_URL') }),
 * }))
 * MessagingModule.configure({ transport: inMemoryTransport() }, { name: 'local' })
 * ```
 */
export class MessagingModule {
  static configure(
    optionsOrFactory: OptionsOrFactory<MessagingModuleOptions>,
    options?: { name?: string; global?: boolean },
  ): ConfiguredModule {
    const name = options?.name || undefined

    return {
      module: MessagingModule,
      name,
      global: options?.global,
      exports: [busToken(name)],
      providers: [
        provider(optionsToken(name), (resolve) => resolveOptions(optionsOrFactory, { resolve })),
        provider(transportToken(name), (resolve) => resolve(optionsToken(name)).transport),
        // Always registered so MessageBus's optional read resolves cleanly.
        // Value is `null` when the user did not configure a store.
        provider(idempotencyStoreToken(name), (resolve) => resolve(optionsToken(name)).idempotency ?? null),
        provider(busToken(name), (resolve) => {
          const transport = resolve(transportToken(name))
          const store = resolve(idempotencyStoreToken(name))
          const opts = resolve(optionsToken(name))
          return new MessageBus(transport, store, name ?? null, {
            dispatch: opts.dispatch ?? null,
            appName: opts.appName ?? null,
            initialPosition: opts.initialPosition ?? null,
          })
        }),
      ],
    }
  }
}
