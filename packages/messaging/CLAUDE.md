# @miiajs/messaging - implementation notes

## Event contracts

`defineEvent(topic, schema?)` (`src/contract.ts`, no imports from core) returns a frozen `{ topic, schema }`, and it is the only thing `MessageBus.publish(event, payload, options?)` and `@On(event, options?)` take - a string throws `TypeError` with a `defineEvent('x', schema)` hint (`publish()` rejects). Not memoized: an event is its topic; `schema` is anything with `safeParse()`. `EventPayload<typeof E>` is what the handler gets (schema output, `unknown` without a schema), `EventInput<typeof E>` what `publish()` takes (the Standard Schema input when declared, else the output); a handler parameter of another type does not compile. Convention: `export const OrderPlaced = defineEvent(...)` + `export type OrderPlaced = EventPayload<typeof OrderPlaced>`.

## Semantics to remember

- **Validated on consume, per handler:** `dispatch()` runs `safeParse()` before the handler and before any `@Idempotent` claim; the handler and `key()` get the parsed data (the envelope, shared by in-memory subscribers, is not mutated). `publish()` runs no schema - types only.
- **`reject`:** a failure, or a `safeParse()` that throws (zod on an async refine/transform), returns `HandlerResult` `{ status: 'reject', error }`; both transports dead-letter it at once, no retry (Redis: the same `moveToDlq` Lua step, no `parkRetry`), `meta.lastError` = `Payload validation failed for '<topic>': <path>: <message>; ...`, `attempt: 1`; with `dlq: false` it is dropped (`rejected without retry`). N handlers on a topic -> N DLQ records. Custom transports must handle `reject`.
- **`ttl` / `meta.expiresAt`:** `publish()` turns `options.ttl` into `expiresAt` (epoch ms) and never takes an `expiresAt` that came in with a forwarded `meta` (nor its `timestamp`, `attempt` and `lastError`: every published message starts at attempt 1, now). `dispatch()` checks it first, on every delivery: expired -> one warning and `ack`, before the schema and the `@Idempotent` claim. A dead letter (`lastError` set and the topic ends with `.dlq`) is exempt, a record replayed onto the main topic is not. An abandoned entry out of attempts goes to the DLQ without passing the bus, expired or not.
- **`dlqEvent(E)`:** a schema-less contract for `<topic>.dlq` (payload `unknown`, reason in `meta.lastError`): `@On(dlqEvent(PaymentCharge), { group: 'payments-dlq' })`.
- **JSON-form schemas:** Redis hands the consumer `JSON.parse` output, in-memory the object itself, so `z.coerce.date()`, not `z.date()`. Schemas must be synchronous.
