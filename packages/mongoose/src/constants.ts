export const DEFAULT_RETRY_ATTEMPTS = 3

/** In milliseconds. */
export const DEFAULT_RETRY_DELAY = 2_000

/**
 * Node.js network error codes considered retryable during connection.
 * Non-retryable errors (e.g. auth failure) abort immediately.
 */
export const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
])

export const LOGGER_CONTEXT = 'MongooseModule'
