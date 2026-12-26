// Internal defaults and tunables for the Redis Streams transport.

/**
 * Ceiling for the computed retry horizon (24h). Redis accepts an out-of-range `IDLE` without complaint and parks the
 * entry forever, so a horizon past this is a config mistake and fails at construction.
 */
export const MAX_HORIZON_MS = 24 * 60 * 60 * 1000
/** Default housekeeping cadence. */
export const DEFAULT_RETRY_INTERVAL_MS = 1000
/** Default floor for the retry horizon. */
export const DEFAULT_MIN_IDLE_MS = 60000
/** Default `XREADGROUP BLOCK` timeout. */
export const DEFAULT_BLOCK_MS = 5000
/** Default for how long a connection may stay silent with a command outstanding before it is dropped and reconnected. */
export const DEFAULT_SOCKET_TIMEOUT_MS = 10000
/** Longest delay `setTimeout` honours. Past it - like NaN or a negative - the timer fires at once. */
export const MAX_TIMER_MS = 2_147_483_647
/** Default budget `onShutdown()` gives the running pass plus its in-flight handlers. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 5000
/** Floor for the heartbeat interval derived from `horizon / 2`. */
export const MIN_HEARTBEAT_INTERVAL_MS = 50
/** Pause before a consumer loop re-blocks after a transient error. */
export const CONSUMER_ERROR_BACKOFF_MS = 1000
/** Entries per `XPENDING` window during a housekeeping pass. */
export const PENDING_PAGE = 50
/** Max ids per heartbeat `XCLAIM`. */
export const HEARTBEAT_BATCH = 100
/**
 * Failure log window of a housekeeping channel. The first failure of a run logs verbatim, then an unchanged cause gets
 * one line per window with its count: a dead Redis fails every channel every `retryIntervalMs` tick, and a log read
 * mid-outage is at most a minute stale.
 */
export const FAILURE_LOG_WINDOW_MS = 60000
/**
 * Lines one housekeeping channel may emit per window. A changed cause (`Connection is closed` -> `NOGROUP`) is news
 * and skips the wait; the cap keeps a detail that never repeats (a script sha, an id) from logging every tick.
 */
export const FAILURE_LOG_BURST = 3
/** Prefix of the per-process liveness key that keeps a broadcast group out of other processes' orphan cleanup. */
export const ALIVE_KEY_PREFIX = 'miia:messaging:alive:'
/** Liveness key TTL: a process that misses refreshes this long (crash, wedged loop, Redis down) looks dead. */
export const ALIVE_TTL_MS = 30000
/** Liveness key refresh cadence - a third of the TTL, so one missed write still leaves a 10s margin. */
export const ALIVE_REFRESH_MS = 10000
/** Default `retention`: a processed entry leaves its stream at once, a dead letter stays. */
export const DEFAULT_RETENTION = { processed: 0, deadLetters: 'forever' } as const
