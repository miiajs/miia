import { createMethodDecorator, pushMeta, setInMapMeta, type DiscoverableMethodMeta } from '@miiajs/core'
import { assertEventContract, type EventContract, type EventPayload, type EventSchema } from './contract.js'
import type { DispatchMode, InitialPosition, MessageMeta } from './types.js'

export const ON = Symbol('miia:messaging:on')

export const IDEMPOTENT = Symbol('miia:messaging:idempotent')

/** Options of `@On(event, options)`. */
export interface OnOptions {
  /**
   * Explicit broker consumer group (competing-consumers worker pool). When
   * omitted, the bus auto-derives a per-handler group `<topic>__<Class>_<method>`
   * (optionally `<appName>:` prefixed). Setting this option puts multiple
   * handlers (across classes or replicas) into the same broker group so the
   * broker round-robins each message to one of them. Requires
   * `transport.supportsCompetingConsumers === true`.
   */
  group?: string
  /**
   * How many messages this handler runs at once in one process, redeliveries included. In batch mode also how many
   * are read at once, in sliding mode the number of lanes.
   */
  concurrency?: number
  /**
   * Target bus name when multiple `MessagingModule.configure(opts, { name })` are
   * registered. Omit (or `undefined`) to target the default bus. Throws at
   * startup if the referenced bus name has no matching `MessagingModule`.
   */
  bus?: string
  /**
   * Per-handler override of the bus / transport dispatch mode. Resolution
   * order: this field > `MessagingModule.configure({ dispatch: { mode } })` >
   * `transport.defaultMode`. Validated against `transport.supportedModes` at
   * `MessageBus.onReady()`.
   */
  mode?: DispatchMode
  /**
   * Cluster-wide fan-out for this handler. When `true`, the auto-derived group
   * is suffixed with `__<hostname>_<pid>_<token>` so every replica gets a unique broker
   * group and the broker delivers a copy of each message to every replica.
   * Mutually exclusive with `group` - explicit `group` is for shared work
   * across handlers/replicas, broadcast replicates work to every replica.
   *
   * Use for in-process state that every replica must update on its own
   * (cache invalidation, websocket broadcast).
   */
  broadcast?: boolean
  /**
   * Where the subscription starts reading when its broker-side group is created for the first time. Resolution
   * order: this field > `MessagingModule.configure({ initialPosition })` > `'latest'`. An existing group is never
   * moved. Broadcast handlers always start at `'latest'` - the bus default does not reach them, and an explicit
   * non-latest value throws at `MessageBus.onReady()`.
   */
  initialPosition?: InitialPosition
}

export interface OnMeta extends DiscoverableMethodMeta, OnOptions {
  topic: string
  /** The event's schema: the bus validates each payload against it before the handler runs. */
  schema?: EventSchema
}

export interface IdempotentMeta {
  /** Claim lifetime in milliseconds. */
  ttl: number
  key?: (payload: unknown, meta: MessageMeta) => string
}

/**
 * Marks a method as a handler for `event`, a contract from `defineEvent()`; `MessageBus` subscribes it in `onReady()`.
 * The first parameter is typed by the event (the schema's output, `unknown` without a schema). Each payload is
 * validated against the schema before the handler runs; one that does not match is dead-lettered without retry.
 *
 * Each `@On` is its own subscription with the group `<topic>__<Class>_<method>` (`<appName>:` prefixed when set), so
 * retry, ack and concurrency are per handler and the replicas of a handler split its messages. Several `@On` on one
 * method give one subscription per event.
 *
 * @param event The event contract. Its topic is a free-form string; transports do not interpret dots/slashes.
 * @example
 * ```ts
 * @On(CacheInvalidate, { broadcast: true }) // copy to every replica
 * @On(JobQueued, { group: 'workers' })      // competing-consumers pool
 * ```
 */
export const On: <C extends EventContract<any, any>>(
  event: C,
  options?: OnOptions,
) => (target: (payload: EventPayload<C>, meta: MessageMeta) => unknown, context: ClassMethodDecoratorContext) => void =
  createMethodDecorator<[event: EventContract<any, any>, options?: OnOptions]>((_target, ctx, event, options) => {
    assertEventContract(event, '@On')
    pushMeta(ctx.metadata!, ON, {
      handlerName: ctx.name as string,
      topic: event.topic,
      schema: event.schema,
      group: options?.group,
      concurrency: options?.concurrency,
      bus: options?.bus || undefined,
      mode: options?.mode,
      broadcast: options?.broadcast,
      initialPosition: options?.initialPosition,
    } satisfies OnMeta)
  })

/**
 * Skip the handler when the same logical message has already been processed.
 *
 * When applied to an `@On` handler, MessageBus claims an idempotency key in the
 * configured `IdempotencyStore` before invoking the handler. If the claim
 * already exists (broker redelivery after a crash, network blip, etc.),
 * the handler is silently skipped and the message is acked.
 *
 * Default key is `${envelope.id}:${ClassName}.${methodName}` - per-handler
 * scope, so two `@Idempotent` handlers on the same topic do NOT conflict
 * by default. Pass an explicit `key` to override (for example, dedupe on a
 * business identifier from payload, or share a single key across handlers).
 *
 * **NOT exactly-once.** If the consumer crashes after `claim()` but before
 * the message is acked back to the broker, the claim stays in the store
 * while the broker still considers the message un-acked. After redelivery
 * the next consumer sees a stale claim and skips the handler, effectively
 * losing the message. For business-critical workflows pair `@Idempotent`
 * with a transactional outbox or use idempotent-by-design handlers
 * (`UPDATE WHERE id=?`) instead.
 *
 * @example
 * ```ts
 * @Injectable()
 * class PaymentService {
 *   @On(OrderPlaced)
 *   @Idempotent({ ttl: 24 * 60 * 60 * 1000 }) // dedupe within 24h
 *   async chargeCard(order: Order) {
 *     await this.payments.charge(order.cardId, order.total)
 *   }
 *
 *   // Custom key when the upstream may republish the same business event
 *   // with different envelope.id values:
 *   @On(PaymentReceived)
 *   @Idempotent({ ttl: 24 * 60 * 60 * 1000, key: (p: Payment) => `payment:${p.transactionId}` })
 *   async onPayment(payment: Payment) { ... }
 * }
 * ```
 *
 * @throws at app startup if any `@Idempotent` handler exists but no
 *   `IdempotencyStore` was passed to `MessagingModule.configure()`.
 */
export const Idempotent: <T = unknown>(options: {
  ttl: number
  key?: (payload: T, meta: MessageMeta) => string
}) => (target: Function, context: ClassMethodDecoratorContext) => void = createMethodDecorator<
  [options: { ttl: number; key?: (payload: never, meta: MessageMeta) => string }]
>((_target, ctx, options) => {
  setInMapMeta(ctx.metadata!, IDEMPOTENT, String(ctx.name), {
    ttl: options.ttl,
    key: options.key as IdempotentMeta['key'],
  } satisfies IdempotentMeta)
})
