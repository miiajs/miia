import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Logger, type LoggerService } from '@miiajs/core'
import { TestApp } from '@miiajs/testing'
import { defineEvent } from '../src/contract.js'
import { inMemoryTransport, InMemoryTransport } from '../src/in-memory-transport.js'
import { MessageBus } from '../src/message-bus.js'
import { idempotencyStoreToken, transportToken } from '../src/tokens.js'
import type { MessageEnvelope, MessageTransport, HandlerResult } from '../src/types.js'

function envelope(topic: string, payload: unknown = {}): MessageEnvelope {
  return {
    id: crypto.randomUUID(),
    topic,
    payload,
    meta: { timestamp: Date.now(), attempt: 1 },
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** A dropped message leaves no record anywhere, so the log line is the only place a test can read what happened. */
function captureErrors(transport: MessageTransport): string[] {
  const errors: string[] = []
  const recorder: LoggerService = {
    log: () => {},
    warn: () => {},
    error: (message) => {
      errors.push(message)
    },
    debug: () => {},
  }
  ;(transport as unknown as { logger: LoggerService }).logger = recorder
  return errors
}

describe('InMemoryTransport', () => {
  let transport: MessageTransport

  beforeEach(() => {
    transport = inMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 } })
  })

  afterEach(async () => {
    await transport.onDestroy?.()
  })

  it('delivers a published envelope to a subscriber', async () => {
    const received: MessageEnvelope[] = []
    await transport.subscribe(
      'topic',
      async (e) => {
        received.push(e)
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('topic', { id: 1 }))
    await wait(5)

    expect(received).toHaveLength(1)
    expect(received[0]?.payload).toEqual({ id: 1 })
  })

  it('publish does not wait for handler to complete (fire-and-forget)', async () => {
    // Handler takes 100ms. If publish awaited it, total elapsed would be ≥100ms.
    // With fire-and-forget, publish returns in ~0ms and the handler is still
    // in flight.
    let handlerFinished = false
    await transport.subscribe(
      'topic',
      async () => {
        await wait(100)
        handlerFinished = true
        return { status: 'ack' }
      },
      {},
    )

    const start = Date.now()
    await transport.publish(envelope('topic'))
    const elapsed = Date.now() - start

    expect(elapsed).toBeLessThan(20)
    expect(handlerFinished).toBe(false)

    await wait(150)
    expect(handlerFinished).toBe(true)
  })

  it('fans out to multiple subscribers on the same topic', async () => {
    const calls: string[] = []
    await transport.subscribe(
      'topic',
      async () => {
        calls.push('a')
        return { status: 'ack' }
      },
      {},
    )
    await transport.subscribe(
      'topic',
      async () => {
        calls.push('b')
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('topic'))
    await wait(5)

    expect(calls.sort()).toEqual(['a', 'b'])
  })

  it('retries on nack with exponential backoff', async () => {
    const attempts: number[] = []
    await transport.subscribe(
      'topic',
      async (e) => {
        attempts.push(e.meta.attempt)
        if (e.meta.attempt < 3) {
          return { status: 'nack', error: new Error('boom') }
        }
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('topic'))
    // backoff: 10ms (1→2) + 20ms (2→3) = 30ms
    await wait(80)

    expect(attempts).toEqual([1, 2, 3])
  })

  it('retries on thrown exception (implicit nack)', async () => {
    const attempts: number[] = []
    await transport.subscribe(
      'topic',
      async (e) => {
        attempts.push(e.meta.attempt)
        if (e.meta.attempt < 2) throw new Error('oops')
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('topic'))
    await wait(50)

    expect(attempts).toEqual([1, 2])
  })

  it('preserves traceparent and tracestate across retry attempts', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
    const tracestate = 'vendor1=opaqueValue'
    const seen: Array<{ traceparent?: string; tracestate?: string }> = []

    await transport.subscribe(
      'topic',
      async (e) => {
        seen.push({ traceparent: e.meta.traceparent, tracestate: e.meta.tracestate })
        if (e.meta.attempt < 3) return { status: 'nack', error: new Error('boom') }
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish({
      id: crypto.randomUUID(),
      topic: 'topic',
      payload: {},
      meta: { timestamp: Date.now(), attempt: 1, traceparent, tracestate },
    })
    // backoff: 10ms + 20ms = 30ms for 3 attempts
    await wait(80)

    expect(seen).toHaveLength(3)
    for (const s of seen) {
      expect(s.traceparent).toBe(traceparent)
      expect(s.tracestate).toBe(tracestate)
    }
  })

  it('moves message to <topic>.dlq after maxAttempts', async () => {
    const dlqReceived: MessageEnvelope[] = []
    await transport.subscribe('topic', async () => ({ status: 'nack', error: new Error('permanent') }), {})
    await transport.subscribe(
      'topic.dlq',
      async (e) => {
        dlqReceived.push(e)
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('topic', { id: 42 }))
    // retry delays: 10 + 20 + 40 = 70ms, then DLQ publish
    await wait(200)

    expect(dlqReceived).toHaveLength(1)
    expect(dlqReceived[0]?.topic).toBe('topic.dlq')
    expect(dlqReceived[0]?.payload).toEqual({ id: 42 })
    expect(dlqReceived[0]?.meta.lastError).toBe('permanent')
  })

  it('drops and logs a dead-letter record that fails again instead of nesting a second DLQ', async () => {
    const errors = captureErrors(transport)
    const dlqReceived: MessageEnvelope[] = []
    const nested: MessageEnvelope[] = []
    await transport.subscribe('topic', async () => ({ status: 'nack', error: new Error('permanent') }), {})
    await transport.subscribe(
      'topic.dlq',
      async (e) => {
        dlqReceived.push(e)
        return { status: 'nack', error: new Error('the DLQ consumer fails too') }
      },
      {},
    )
    await transport.subscribe(
      'topic.dlq.dlq',
      async (e) => {
        nested.push(e)
        return { status: 'ack' }
      },
      {},
    )

    const env = envelope('topic', { id: 42 })
    await transport.publish(env)
    // retry delays: 10 + 20 + 40 = 70ms, then the DLQ publish - which arrives carrying the exhausted attempt, so
    // it has no retries of its own left and fails for good on its first delivery here.
    await wait(200)

    expect(dlqReceived).toHaveLength(1)
    expect(nested).toHaveLength(0)
    expect(errors.some((m) => m.includes(env.id) && m.includes('already a dead-letter record'))).toBe(true)
  })

  it('still dead-letters an ordinary message on a topic whose name ends in .dlq', async () => {
    const attempts: number[] = []
    const dlqReceived: MessageEnvelope[] = []
    // Naming an ordinary topic `<something>.dlq` is the user's business: nothing published here is a dead-letter
    // record, so exhaustion has to write one rather than drop the message with a log line.
    await transport.subscribe(
      'billing.dlq',
      async (e) => {
        attempts.push(e.meta.attempt)
        return { status: 'nack', error: new Error('permanent') }
      },
      {},
    )
    await transport.subscribe(
      'billing.dlq.dlq',
      async (e) => {
        dlqReceived.push(e)
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('billing.dlq', { id: 7 }))
    await wait(200)

    expect(attempts).toEqual([1, 2, 3])
    expect(dlqReceived).toHaveLength(1)
    expect(dlqReceived[0]?.topic).toBe('billing.dlq.dlq')
    expect(dlqReceived[0]?.payload).toEqual({ id: 7 })
    expect(dlqReceived[0]?.meta.lastError).toBe('permanent')
  })

  it('moves a rejected message to <topic>.dlq at once, without retry', async () => {
    const errors = captureErrors(transport)
    const attempts: number[] = []
    const dlqReceived: MessageEnvelope[] = []
    await transport.subscribe(
      'topic',
      async (e): Promise<HandlerResult> => {
        attempts.push(e.meta.attempt)
        return { status: 'reject', error: new Error('does not match') }
      },
      {},
    )
    await transport.subscribe(
      'topic.dlq',
      async (e) => {
        dlqReceived.push(e)
        return { status: 'ack' }
      },
      {},
    )

    const env = envelope('topic', { id: 42 })
    await transport.publish(env)
    // Long enough for two retries at 10 + 20ms, had there been any.
    await wait(80)

    expect(attempts).toEqual([1])
    expect(dlqReceived).toHaveLength(1)
    expect(dlqReceived[0]?.payload).toEqual({ id: 42 })
    expect(dlqReceived[0]?.meta.attempt).toBe(1)
    expect(dlqReceived[0]?.meta.lastError).toBe('does not match')
    expect(errors.some((m) => m.includes(env.id) && m.includes('rejected without retry'))).toBe(true)
  })

  it('drops a rejected dead-letter record instead of nesting a second DLQ', async () => {
    const errors = captureErrors(transport)
    const attempts: number[] = []
    const nested: MessageEnvelope[] = []
    await transport.subscribe(
      'topic.dlq',
      async (e): Promise<HandlerResult> => {
        attempts.push(e.meta.attempt)
        return { status: 'reject', error: new Error('does not match') }
      },
      {},
    )
    await transport.subscribe(
      'topic.dlq.dlq',
      async (e) => {
        nested.push(e)
        return { status: 'ack' }
      },
      {},
    )

    const record: MessageEnvelope = {
      ...envelope('topic.dlq', { id: 42 }),
      meta: { timestamp: Date.now(), attempt: 1, lastError: 'earlier' },
    }
    await transport.publish(record)
    await wait(80)

    expect(attempts).toEqual([1])
    expect(nested).toHaveLength(0)
    expect(
      errors.some(
        (m) =>
          m.includes(record.id) && m.includes('rejected without retry') && m.includes('already a dead-letter record'),
      ),
    ).toBe(true)
  })

  it('does not publish to DLQ when retry.dlq is false', async () => {
    const t = inMemoryTransport({ retry: { backoffMs: 5, maxAttempts: 2, dlq: false } })
    const dlqReceived: MessageEnvelope[] = []
    await t.subscribe('topic', async () => ({ status: 'nack', error: new Error('x') }), {})
    await t.subscribe(
      'topic.dlq',
      async (e) => {
        dlqReceived.push(e)
        return { status: 'ack' }
      },
      {},
    )

    await t.publish(envelope('topic'))
    await wait(50)

    expect(dlqReceived).toHaveLength(0)
    await t.onDestroy?.()
  })

  it('cloneOnPublish isolates payload mutations between handlers', async () => {
    const t = inMemoryTransport({ cloneOnPublish: true, retry: { backoffMs: 5 } })
    let second: Record<string, unknown> | undefined
    await t.subscribe(
      'topic',
      async (e) => {
        ;(e.payload as Record<string, unknown>).mutated = true
        return { status: 'ack' }
      },
      {},
    )
    await t.subscribe(
      'topic',
      async (e) => {
        second = e.payload as Record<string, unknown>
        return { status: 'ack' }
      },
      {},
    )

    await t.publish(envelope('topic', { id: 1 }))
    await wait(10)

    expect(second).toEqual({ id: 1 })
    expect(second).not.toHaveProperty('mutated')
    await t.onDestroy?.()
  })

  describe('cloneOnPublish when published', () => {
    const unhandled: unknown[] = []
    const record = (reason: unknown) => {
      unhandled.push(reason)
    }

    beforeEach(() => {
      unhandled.length = 0
      process.on('unhandledRejection', record)
    })

    afterEach(() => {
      // The Deno types leave `process.off()` only 'memoryPressure'
      ;(process as NodeJS.EventEmitter).off('unhandledRejection', record)
    })

    for (const subscribed of [true, false]) {
      it(`publish() rejects a payload structuredClone refuses, ${subscribed ? 'with' : 'without'} a subscriber`, async () => {
        const t = inMemoryTransport({ cloneOnPublish: true })
        const received: unknown[] = []
        if (subscribed) {
          await t.subscribe(
            'topic',
            async (e) => {
              received.push(e.payload)
              return { status: 'ack' }
            },
            {},
          )
        }

        await expect(t.publish(envelope('topic', { cb: () => {} }))).rejects.toMatchObject({ name: 'DataCloneError' })
        await wait(10)

        expect(received).toEqual([])
        expect(unhandled).toEqual([])
        await t.onDestroy?.()
      })
    }

    it('MessageBus.publish() rejects it too', async () => {
      const t = inMemoryTransport({ cloneOnPublish: true })
      await t.subscribe('topic', async () => ({ status: 'ack' }), {})
      const app = await TestApp.create()
        .provide(
          { token: transportToken(), factory: () => t },
          { token: idempotencyStoreToken(), factory: () => null },
          { token: MessageBus, factory: () => new MessageBus(t, null, null) },
        )
        .compile()

      try {
        await expect(app.resolve(MessageBus).publish(defineEvent('topic'), { cb: () => {} })).rejects.toMatchObject({
          name: 'DataCloneError',
        })
        await wait(10)
        expect(unhandled).toEqual([])
      } finally {
        await app.close()
      }
    })

    it('a change to the payload after publish() reaches neither the handler nor a retry', async () => {
      const t = inMemoryTransport({ cloneOnPublish: true, retry: { backoffMs: 5, maxAttempts: 2 } })
      const seen: unknown[] = []
      await t.subscribe(
        'topic',
        async (e) => {
          seen.push(structuredClone(e.payload))
          return e.meta.attempt === 1 ? { status: 'nack', error: new Error('again') } : { status: 'ack' }
        },
        {},
      )

      const payload = { id: 1, tags: ['a'] }
      const published = t.publish(envelope('topic', payload))
      payload.id = 2
      payload.tags.push('b')
      await published
      await wait(40)

      expect(seen).toEqual([
        { id: 1, tags: ['a'] },
        { id: 1, tags: ['a'] },
      ])
      await t.onDestroy?.()
    })

    it('every attempt gets a fresh copy', async () => {
      const t = inMemoryTransport({ cloneOnPublish: true, retry: { backoffMs: 5, maxAttempts: 3 } })
      const seen: unknown[] = []
      await t.subscribe(
        'topic',
        async (e) => {
          const payload = e.payload as { id: number; touched?: number }
          seen.push({ ...payload })
          payload.touched = e.meta.attempt
          return e.meta.attempt < 3 ? { status: 'nack', error: new Error('again') } : { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic', { id: 1 }))
      await wait(60)

      expect(seen).toEqual([{ id: 1 }, { id: 1 }, { id: 1 }])
      await t.onDestroy?.()
    })

    it('without cloneOnPublish the handler gets the published object itself', async () => {
      const t = inMemoryTransport()
      let received: unknown
      await t.subscribe(
        'topic',
        async (e) => {
          received = e.payload
          return { status: 'ack' }
        },
        {},
      )

      const payload = { id: 1 }
      await t.publish(envelope('topic', payload))
      await wait(5)

      expect(received).toBe(payload)
      await t.onDestroy?.()
    })

    it('a logger that throws on the final failure is no unhandled rejection', async () => {
      const t = inMemoryTransport({ retry: { backoffMs: 5, maxAttempts: 1, dlq: false } })
      let calls = 0
      await t.subscribe(
        'topic',
        async () => {
          calls++
          return { status: 'nack', error: new Error('x') }
        },
        {},
      )
      const previous = Logger.getLogger()
      Logger.setLogger({
        log() {},
        warn() {},
        error() {
          throw new Error('logger down')
        },
      })
      try {
        await t.publish(envelope('topic'))
        await wait(20)
      } finally {
        Logger.setLogger(previous)
      }

      expect(calls).toBe(1)
      expect(unhandled).toEqual([])
      await t.onDestroy?.()
    })
  })

  it('unsubscribe stops further deliveries', async () => {
    const calls: number[] = []
    const sub = await transport.subscribe(
      'topic',
      async () => {
        calls.push(1)
        return { status: 'ack' }
      },
      {},
    )

    await transport.publish(envelope('topic'))
    await wait(5)
    expect(calls).toHaveLength(1)

    await sub.unsubscribe()
    await transport.publish(envelope('topic'))
    await wait(5)
    expect(calls).toHaveLength(1)
  })

  it('onDestroy cancels pending retry timers', async () => {
    let deliveryCount = 0
    await transport.subscribe(
      'topic',
      async () => {
        deliveryCount++
        return { status: 'nack', error: new Error('x') }
      },
      {},
    )

    await transport.publish(envelope('topic'))
    await wait(5) // first attempt fires
    expect(deliveryCount).toBe(1)

    await transport.onDestroy?.()
    await wait(50) // retry would have fired at ~10ms - but was cancelled
    expect(deliveryCount).toBe(1)
  })

  it('InMemoryTransport class is directly instantiable', () => {
    const t = new InMemoryTransport()
    expect(t).toBeInstanceOf(InMemoryTransport)
  })

  describe('dispatch capability', () => {
    it('declares supportedModes=["sliding"] and defaultMode="sliding"', () => {
      const t = new InMemoryTransport()
      expect(t.supportedModes).toEqual(['sliding'])
      expect(t.defaultMode).toBe('sliding')
    })

    it('declares supportsCompetingConsumers=false', () => {
      const t = new InMemoryTransport()
      expect(t.supportsCompetingConsumers).toBe(false)
    })

    it('subscribe accepts mode="sliding" without error', async () => {
      const t = inMemoryTransport({ retry: { backoffMs: 5 } })
      const sub = await t.subscribe('topic', async () => ({ status: 'ack' }), { mode: 'sliding', concurrency: 4 })
      await sub.unsubscribe()
      await t.onDestroy?.()
    })
  })

  describe('graceful drain', () => {
    it('onDestroy waits for in-flight handler to complete (default drain)', async () => {
      const t = inMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 }, drainTimeoutMs: 1000 })
      let handlerFinished = false

      await t.subscribe(
        'topic',
        async () => {
          await wait(100)
          handlerFinished = true
          return { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic'))
      await wait(10) // give microtask + handler start time

      const destroyStart = Date.now()
      await t.onDestroy?.()
      const elapsed = Date.now() - destroyStart

      expect(handlerFinished).toBe(true)
      expect(elapsed).toBeGreaterThanOrEqual(80) // waited for handler
    })

    it('onDestroy returns within drainTimeoutMs even if handler still running', async () => {
      const t = inMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 }, drainTimeoutMs: 50 })
      let handlerFinished = false

      await t.subscribe(
        'topic',
        async () => {
          await wait(500)
          handlerFinished = true
          return { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic'))
      await wait(10)

      const destroyStart = Date.now()
      await t.onDestroy?.()
      const elapsed = Date.now() - destroyStart

      expect(elapsed).toBeLessThan(200) // bailed out around 50ms (drain timeout)
      expect(handlerFinished).toBe(false) // handler still running when we returned
    })

    it('drainTimeoutMs: 0 skips drain entirely', async () => {
      const t = inMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 }, drainTimeoutMs: 0 })
      let handlerFinished = false

      await t.subscribe(
        'topic',
        async () => {
          await wait(200)
          handlerFinished = true
          return { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic'))
      await wait(10)

      const destroyStart = Date.now()
      await t.onDestroy?.()
      const elapsed = Date.now() - destroyStart

      expect(elapsed).toBeLessThan(20) // immediate cleanup
      expect(handlerFinished).toBe(false)
    })

    it('refuses new deliveries during drain', async () => {
      const t = inMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 }, drainTimeoutMs: 500 })
      let firstStarted = false
      let secondStarted = false

      await t.subscribe(
        'topic',
        async () => {
          firstStarted = true
          await wait(50)
          return { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic'))
      await wait(10)
      expect(firstStarted).toBe(true)

      // Start destroy while first handler is in flight, then publish more
      const destroyPromise = t.onDestroy?.()

      // re-subscribe with a different handler to detect any new delivery
      await t.subscribe(
        'topic',
        async () => {
          secondStarted = true
          return { status: 'ack' }
        },
        {},
      )
      await t.publish(envelope('topic'))
      await wait(20)

      await destroyPromise
      expect(secondStarted).toBe(false)
    })

    it('onShutdown waits for in-flight handler to complete', async () => {
      const t = new InMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 }, drainTimeoutMs: 1000 })
      let handlerFinished = false

      await t.subscribe(
        'topic',
        async () => {
          await wait(100)
          handlerFinished = true
          return { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic'))
      await wait(10)

      const shutdownStart = Date.now()
      await t.onShutdown()
      const elapsed = Date.now() - shutdownStart

      expect(handlerFinished).toBe(true)
      expect(elapsed).toBeGreaterThanOrEqual(80)
      await t.onDestroy()
    })

    it('onShutdown refuses new deliveries from the moment it is called', async () => {
      const t = new InMemoryTransport({ retry: { backoffMs: 10, maxAttempts: 3 }, drainTimeoutMs: 500 })
      let firstStarted = false
      let secondStarted = false

      await t.subscribe(
        'topic',
        async () => {
          firstStarted = true
          await wait(50)
          return { status: 'ack' }
        },
        {},
      )

      await t.publish(envelope('topic'))
      await wait(10)
      expect(firstStarted).toBe(true)

      const shutdown = t.onShutdown()

      await t.subscribe(
        'topic',
        async () => {
          secondStarted = true
          return { status: 'ack' }
        },
        {},
      )
      await t.publish(envelope('topic'))
      await wait(20)

      await shutdown
      expect(secondStarted).toBe(false)
      await t.onDestroy()
    })

    it('onShutdown called twice returns the same promise and drains once', async () => {
      const t = new InMemoryTransport({ drainTimeoutMs: 500 })
      const drain = spyOn(t as unknown as { waitForDrain: () => Promise<void> }, 'waitForDrain')

      await t.subscribe(
        'topic',
        async () => {
          await wait(30)
          return { status: 'ack' }
        },
        {},
      )
      await t.publish(envelope('topic'))
      await wait(5)

      const first = t.onShutdown()
      expect(t.onShutdown()).toBe(first)
      await first
      await t.onDestroy()
      expect(drain).toHaveBeenCalledTimes(1)
    })
  })
})
