---
'@miiajs/messaging': patch
---

`MessageBus` checks the options of all its `@On` handlers before it subscribes the first one. Until now it checked and subscribed them one by one, so when a later handler failed its check - `@Idempotent` without a store, a dispatch mode the transport does not support - the earlier ones were already consuming messages in an app that was failing to start.
