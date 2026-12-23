---
'@miiajs/messaging': minor
---

`MessageBus.publish()` takes a lifetime: `publish(LetterQueued, letter, { ttl: 15 * 60_000 })`, in milliseconds. The envelope carries it as `meta.expiresAt`, and once it has passed the bus skips the message instead of calling the handler - on the first delivery and on every retry, with any transport. A skipped message is acked with one warning and does not go to the DLQ. A dead letter does not expire, so a `dlqEvent()` handler still gets it. The third parameter's type is exported as `PublishOptions`.

A consumer still on an older version ignores `expiresAt` and handles the expired message, so upgrade consumers before publishers.
