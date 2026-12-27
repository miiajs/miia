/**
 * Full envelope shape that transports publish and deliver. All fields
 * except `payload` are framework-managed. User code only sees `payload`
 * (and optionally `meta`) inside `@On` handlers.
 */
export interface MessageEnvelope<T = unknown> {
  id: string
  topic: string
  payload: T
  meta: MessageMeta
}

export interface MessageMeta {
  /** Epoch milliseconds at first publish. Does not change on retry. */
  timestamp: number
  /** 1 on first delivery, incremented by the transport on each retry. */
  attempt: number
  /**
   * Epoch milliseconds, set by `publish()` from its `ttl`; absent means the message never expires. From then on the bus
   * acks the message without calling the handler, a dead letter excepted.
   */
  expiresAt?: number
  correlationId?: string
  causationId?: string
  /**
   * W3C `traceparent` (`00-<traceId>-<spanId>-<flags>`), set at publish from your tracing library so consumers can
   * continue the trace. Leave it `undefined` to skip, not `''`.
   * @see https://www.w3.org/TR/trace-context/#traceparent-header
   */
  traceparent?: string
  /**
   * W3C Trace Context tracestate header. Vendor-specific key/value pairs that
   * accompany `traceparent`.
   *
   * @see https://www.w3.org/TR/trace-context/#tracestate-header
   */
  tracestate?: string
  /** Populated only when the envelope is moved to the DLQ. */
  lastError?: string
}

/**
 * Dispatch behavior for a subscription's message-pump loop.
 *
 * - `'batch'` - read up to `concurrency` messages, run them through
 *   `Promise.allSettled`, then read again. The slowest handler in the batch
 *   blocks the next read (head-of-line). Best for high-throughput uniform
 *   workloads with negligible per-message variance.
 * - `'sliding'` - each in-flight message progresses independently; the
 *   subscription pulls the next message as soon as a slot frees, without
 *   waiting for the rest of the batch. Best when handler runtimes vary.
 *
 * Each transport declares its `supportedModes` and `defaultMode`; the bus
 * validates handler-requested modes against that capability set on startup.
 */
export type DispatchMode = 'batch' | 'sliding'

/**
 * Where a subscription starts reading when its broker-side group is created for the first time. An existing group is
 * never moved - this only decides what a brand new one does with entries published before it existed.
 *
 * - `'latest'` - only entries published after the group is created. Default; RabbitMQ and Kafka `latest` behave so.
 * - `'earliest'` - everything the broker still retains for the topic. On a broker without retention that is the
 *   topic's whole history.
 * - `{ since: ms }` - entries published in the last `since` milliseconds, plus everything after.
 */
export type InitialPosition = 'latest' | 'earliest' | { since: number }

/** The capability name of each `InitialPosition` form, as transports declare them. */
export type InitialPositionKind = 'latest' | 'earliest' | 'since'

export interface SubscribeOptions {
  /** Consumer group: replicas in one group split the messages, different groups each get a copy. */
  group?: string

  /**
   * How many messages one subscription may process in parallel, new and redelivered together: the read count in batch
   * mode, lanes in sliding.
   */
  concurrency?: number

  /** Resolved dispatch mode (`@On({ mode })` > bus default > `transport.defaultMode`), always in `supportedModes`. */
  mode?: DispatchMode

  /**
   * The group name carries a per-process suffix (`@On({ broadcast: true })`): a transport with broker-side groups
   * removes those of earlier processes on subscribe and destroys its own on shutdown.
   */
  broadcast?: boolean

  /**
   * Resolved initial position for this subscription: `@On({ initialPosition })` > bus default > `'latest'`, always
   * `'latest'` for broadcast. Validated against `transport.supportedInitialPositions` before `subscribe()`. Absent
   * means `'latest'` (direct callers).
   */
  initialPosition?: InitialPosition
}

/**
 * What a subscription handler reports back to the transport. `nack` is retried with backoff until the attempts run
 * out; `reject` is never retried - straight to the DLQ (or dropped when the DLQ is off). The bus rejects a payload
 * that does not match the event's schema.
 */
export type HandlerResult = { status: 'ack' } | { status: 'nack'; error: Error } | { status: 'reject'; error: Error }

export interface Subscription {
  unsubscribe(): Promise<void>
}

export interface RetryConfig {
  /** Maximum delivery attempts before moving to DLQ (or dropping). Default 5. */
  maxAttempts: number
  /** Base delay in ms for the first retry. Default 1000. */
  backoffMs: number
  /** Exponential multiplier applied per attempt. Default 2 (1s, 2s, 4s, 8s...). */
  backoffMultiplier: number
  /**
   * When true, exhausted messages are published to `<topic>.dlq` with the
   * last error recorded in `meta.lastError`. When false, exhausted messages
   * are acked and logged as errors. Default true.
   */
  dlq: boolean
}

export const DEFAULT_RETRY: RetryConfig = {
  maxAttempts: 5,
  backoffMs: 1000,
  backoffMultiplier: 2,
  dlq: true,
}

/**
 * Transport contract (`InMemoryTransport` here, `RedisStreamsTransport` in `@miiajs/messaging-redis`). Retry and DLQ
 * live inside the transport, on the broker's own primitives; a handler only returns ack, nack or reject.
 */
export interface MessageTransport {
  /** Modes with a real primitive behind them (do not emulate one); the bus checks handler modes against them. */
  readonly supportedModes: readonly DispatchMode[]

  /** Mode used when neither the handler nor the bus sets one; must be in `supportedModes`. */
  readonly defaultMode: DispatchMode

  /**
   * Whether one message of a group goes to exactly one of its consumers. Without it only fan-out works and the bus
   * refuses an explicit `@On({ group })` at startup.
   */
  readonly supportsCompetingConsumers: boolean

  /**
   * Initial positions this transport can honour for a newly created subscription. Absent means `['latest']`: a
   * handler asking for more fails at startup instead of being silently started at the end. Must include `'latest'` -
   * defaults and broadcast handlers always resolve to it. A transport that retains nothing (in-memory) may declare all
   * of them, since "everything retained" is then nothing.
   */
  readonly supportedInitialPositions?: readonly InitialPositionKind[]

  publish(envelope: MessageEnvelope): Promise<void>

  subscribe(
    topic: string,
    handler: (envelope: MessageEnvelope) => Promise<HandlerResult>,
    options: SubscribeOptions,
  ): Promise<Subscription>

  onInit?(): Promise<void>
  /**
   * Stop consuming and wait for in-flight deliveries, within the transport's own drain budget. The app calls it on
   * every singleton before any `onDestroy()`, so whatever `@On` handlers use has to keep working until `onShutdown()`
   * returns and be released only in `onDestroy()`.
   */
  onShutdown?(): Promise<void>
  /** Close connections. Runs after `onShutdown()`. */
  onDestroy?(): Promise<void>
}
