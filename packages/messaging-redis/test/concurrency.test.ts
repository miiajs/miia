import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { DispatchMode, HandlerResult, MessageEnvelope } from '@miiajs/messaging'
import type { Redis } from 'ioredis'
import { RedisStreamsTransport, type RedisStreamsTransportOptions, Slots } from '../src/redis-streams-transport.js'
import { type CapturedLogs, captureLogs, closeClientsAfterEach, testClient, waitFor } from './helpers.js'

const REDIS_URL = process.env.REDIS_TEST_URL
const d = REDIS_URL ? describe : describe.skip

closeClientsAfterEach()

const HORIZON_MS = 200
const GROUP = 'g'

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function envelope(topic: string, i: number): MessageEnvelope {
  return { id: randomUUID(), topic, payload: { i }, meta: { timestamp: Date.now(), attempt: 1 } }
}

/** A handler that records what it ran and how many ran at once. `work` throws to nack. */
function recorder(work: (i: number, attempt: number) => Promise<void> = () => wait(5)) {
  const runs: Array<{ i: number; attempt: number }> = []
  let running = 0
  const record = {
    runs,
    peak: 0,
    /** Attempts of message `i`, in the order they ran. */
    attempts: (i: number) => runs.filter((run) => run.i === i).map((run) => run.attempt),
    handler: async (e: MessageEnvelope): Promise<HandlerResult> => {
      const { i } = e.payload as { i: number }
      runs.push({ i, attempt: e.meta.attempt })
      record.peak = Math.max(record.peak, ++running)
      try {
        await work(i, e.meta.attempt)
        return { status: 'ack' }
      } catch (err) {
        return { status: 'nack', error: err as Error }
      } finally {
        running--
      }
    },
  }
  return record
}

// ioredis types don't cover these forms, nor the transport's own Lua command.
interface RawRedis {
  xpending(...args: unknown[]): Promise<unknown>
  xclaim(...args: unknown[]): Promise<unknown>
  xreadgroup(...args: unknown[]): Promise<unknown>
  xinfo(...args: unknown[]): Promise<unknown>
  parkRetry(...args: unknown[]): Promise<number>
}

/** `XPENDING` extended-form row: id, consumer, idle ms, delivery count. */
type PendingEntry = [string, string, number, number]

describe('Slots', () => {
  const { signal } = new AbortController()

  it('gives a returned slot to a waiting redelivery before a waiting lane', async () => {
    const slots = new Slots(1)
    expect(slots.tryTake()).toBe(true)
    const order: string[] = []
    const read = slots.startRead(1, signal).then(() => order.push('lane'))
    const take = slots.take(signal).then(() => order.push('sweep'))

    slots.give()
    await take
    expect(order).toEqual(['sweep'])
    slots.give()
    await read
    expect(order).toEqual(['sweep', 'lane'])
  })

  it('lets the lanes together read no more entries than there are free slots', async () => {
    const slots = new Slots(3)
    expect(slots.tryTake()).toBe(true)
    expect(await slots.startRead(1, signal)).toBe(1)
    expect(await slots.startRead(5, signal)).toBe(1)
    let third: number | undefined
    void slots.startRead(1, signal).then((count) => {
      third = count
    })

    // Both reads bring an entry, so the lane woken by each finds nothing left.
    expect(slots.endRead(1, 1)).toBe(1)
    expect(slots.endRead(1, 1)).toBe(1)
    await wait(0)
    expect(third).toBeUndefined()
    slots.give()
    await wait(0)
    expect(third).toBe(1)
  })

  it('gives no slot to an entry whose slot a redelivery took during the read', async () => {
    const slots = new Slots(2)
    expect(await slots.startRead(2, signal)).toBe(2)
    expect(slots.tryTake()).toBe(true)
    expect(slots.endRead(2, 2)).toBe(1)
    expect(slots.tryTake()).toBe(false)
  })

  it('ends every wait on abort and keeps the slot for the others', async () => {
    const slots = new Slots(1)
    const abort = new AbortController()
    expect(slots.tryTake()).toBe(true)
    const take = slots.take(abort.signal)
    const read = slots.startRead(1, abort.signal)
    abort.abort()
    expect(await take).toBe(false)
    expect(await read).toBe(0)
    expect(await slots.take(abort.signal)).toBe(false)

    slots.give()
    expect(slots.tryTake()).toBe(true)
  })
})

d('RedisStreamsTransport concurrency', () => {
  let probe: Redis
  let raw: RawRedis
  let topic: string
  let transports: RedisStreamsTransport[]

  beforeEach(() => {
    probe = testClient()
    raw = probe as unknown as RawRedis
    topic = `miia-test:concurrency:${randomUUID()}`
    transports = []
  })

  afterEach(async () => {
    await Promise.all(transports.map((t) => t.onDestroy()))
    const keys = await probe.keys(`${topic}*`)
    if (keys.length > 0) await probe.del(...keys)
  })

  /** `parked` holds the arguments of every `parkRetry` call; a put-back is one with a delivery count, the sixth. */
  async function start(
    options: Partial<RedisStreamsTransportOptions> = {},
  ): Promise<{ transport: RedisStreamsTransport; commands: RawRedis; logs: CapturedLogs; putBacks: () => number }> {
    const client = testClient()
    const transport = new RedisStreamsTransport({
      client,
      retry: { backoffMs: 20, maxAttempts: 5 },
      retryIntervalMs: 20,
      minIdleMs: HORIZON_MS,
      // Longer than any test, so a lane that is reading stays in that read until a message comes.
      blockMs: 10_000,
      drainTimeoutMs: 1000,
      ...options,
    })
    const logs = captureLogs(transport)
    const commands = client as unknown as RawRedis
    const parkRetry = commands.parkRetry.bind(commands)
    let putBacks = 0
    commands.parkRetry = (...args) => {
      if (args.length > 5) putBacks++
      return parkRetry(...args)
    }
    transports.push(transport)
    await transport.onInit()
    return { transport, commands, logs, putBacks: () => putBacks }
  }

  async function publish(...messages: number[]): Promise<string[]> {
    const ids = messages.map((i) => probe.xadd(topic, '*', 'data', JSON.stringify(envelope(topic, i))))
    return (await Promise.all(ids)) as string[]
  }

  /** Publishes the messages and has a consumer that never acks read them. They come due a horizon later. */
  async function abandon(...messages: number[]): Promise<string[]> {
    await probe.xgroup('CREATE', topic, GROUP, '$', 'MKSTREAM')
    const ids = await publish(...messages)
    await raw.xreadgroup('GROUP', GROUP, 'dead', 'COUNT', ids.length, 'STREAMS', topic, '>')
    return ids
  }

  /** Lets the horizon pass for entries `dead` holds. */
  async function makeDue(ids: string[]): Promise<void> {
    await raw.xclaim(topic, GROUP, 'dead', 0, ...ids, 'IDLE', HORIZON_MS * 10, 'JUSTID')
  }

  async function pending(): Promise<PendingEntry[]> {
    return ((await raw.xpending(topic, GROUP, '-', '+', 100)) as PendingEntry[] | null) ?? []
  }

  /** Redis lists a consumer from its first `XREADGROUP`, a blocked one included. */
  async function waitForReaders(count: number): Promise<void> {
    await waitFor(async () => {
      const consumers = (await raw.xinfo('CONSUMERS', topic, GROUP)) as unknown[][]
      return consumers.filter((row) => row[1] !== 'dead').length === count
    }, `${count} reading lane(s)`)
  }

  for (const mode of ['batch', 'sliding'] as const satisfies DispatchMode[]) {
    for (const concurrency of [1, 2]) {
      it(`runs ${concurrency} abandoned message(s) at once under concurrency ${concurrency}, ${mode} mode`, async () => {
        const messages = [1, 2, 3, 4]
        await makeDue(await abandon(...messages))
        const { transport } = await start()
        const record = recorder(() => wait(50))
        await transport.subscribe(topic, record.handler, { group: GROUP, mode, concurrency })

        await waitFor(async () => (await pending()).length === 0, 'an empty PEL')
        expect(record.peak).toBe(concurrency)
        expect(record.runs).toEqual(messages.map((i) => ({ i, attempt: 2 })))
      })
    }
  }

  it('never runs a redelivery next to a new message under concurrency 1', async () => {
    await makeDue(await abandon(1, 2, 3))
    const { transport } = await start()
    const record = recorder(() => wait(30))
    await transport.subscribe(topic, record.handler, { group: GROUP, concurrency: 1 })
    await waitFor(() => record.runs.length > 0, 'the first redelivery')
    await publish(4, 5, 6)

    await waitFor(async () => record.runs.length >= 6 && (await pending()).length === 0, 'every message to run')
    expect(record.peak).toBe(1)
    expect(record.runs.map((run) => run.i).sort()).toEqual([1, 2, 3, 4, 5, 6])
    for (const i of [4, 5, 6]) expect(record.attempts(i)).toEqual([1])
  })

  /** One lane, blocked in its read when a redelivery of message 1 took its slot and keeps it until `release()`. */
  async function slotTakenDuringRead(options?: Partial<RedisStreamsTransportOptions>) {
    const ids = await abandon(1)
    const started = await start(options)
    const held = Promise.withResolvers<void>()
    const record = recorder((i) => (i === 1 ? held.promise : Promise.resolve()))
    await started.transport.subscribe(topic, record.handler, { group: GROUP, concurrency: 1 })
    await waitForReaders(1)
    await makeDue(ids)
    await waitFor(() => record.runs.length === 1, 'the redelivery')
    return { ...started, record, release: held.resolve }
  }

  it('puts back a message read after a redelivery took the slot, and runs it as attempt 1', async () => {
    const { record, release, putBacks } = await slotTakenDuringRead()
    const [id] = await publish(2)
    await waitFor(async () => (await pending()).some((row) => row[0] === id && row[3] === 0), 'the message put back')
    expect(putBacks()).toBe(1)
    expect(record.attempts(2)).toEqual([])

    release()
    await waitFor(async () => (await pending()).length === 0, 'an empty PEL')
    expect(record.runs).toEqual([
      { i: 1, attempt: 2 },
      { i: 2, attempt: 1 },
    ])
  })

  it('a message put back runs as attempt 1 on another replica with a free slot', async () => {
    const busy = await slotTakenDuringRead()
    const { transport } = await start()
    const free = recorder()
    await transport.subscribe(topic, free.handler, { group: GROUP, concurrency: 1 })
    await waitForReaders(3) // the busy lane, its sweep, and the free lane
    // Redis serves the client that has been blocked longest, which is the busy replica's.
    await publish(2)

    await waitFor(() => free.runs.length === 1, 'the other replica to run it')
    expect(free.runs).toEqual([{ i: 2, attempt: 1 }])
    expect(busy.putBacks()).toBe(1)
    expect(busy.record.runs).toEqual([{ i: 1, attempt: 2 }])
    busy.release()
  })

  it('sliding lanes do not read for a slot a long redelivery holds', async () => {
    await makeDue(await abandon(0))
    const { transport, putBacks } = await start()
    const held = Promise.withResolvers<void>()
    const record = recorder((i) => (i === 0 ? held.promise : wait(5)))
    await transport.subscribe(topic, record.handler, { group: GROUP, mode: 'sliding', concurrency: 4 })
    await waitFor(() => record.runs.length === 1, 'the redelivery')

    const backlog = Array.from({ length: 40 }, (_, n) => n + 1)
    await publish(...backlog)
    await waitFor(() => record.runs.length >= 1 + backlog.length, 'the backlog to run next to it')
    held.resolve()
    await waitFor(async () => (await pending()).length === 0, 'an empty PEL')

    expect(record.peak).toBe(4)
    for (const i of backlog) expect(record.attempts(i)).toEqual([1])
    // The four lanes were reading when the redelivery took its slot, so one of them brought an entry too many. Any
    // more takes a sweep that got in between a read and its reply.
    expect(putBacks()).toBeLessThanOrEqual(4)
  })

  it('sliding mode rounds a fractional concurrency up to whole lanes', async () => {
    const { transport, logs } = await start()
    const record = recorder(() => wait(30))
    await transport.subscribe(topic, record.handler, { group: GROUP, mode: 'sliding', concurrency: 1.5 })
    await waitForReaders(2)
    await publish(1, 2, 3, 4)
    await waitFor(() => record.runs.length === 4, 'every message to run')
    expect(record.peak).toBe(2)
    expect(logs.errors).toEqual([])
  })

  it('runs redeliveries and new messages under blockMs 0', async () => {
    const { record, release, transport } = await slotTakenDuringRead({ blockMs: 0 })
    await publish(2, 3)
    await wait(60)
    expect(record.runs).toHaveLength(1)

    release()
    await waitFor(async () => record.runs.length >= 3 && (await pending()).length === 0, 'every message to run')
    expect(record.peak).toBe(1)
    expect(record.attempts(2)).toEqual([1])
    expect(record.attempts(3)).toEqual([1])
    const stopped = Date.now()
    await transport.onShutdown()
    expect(Date.now() - stopped).toBeLessThan(500)
  })

  it('logs a put-back that fails, and the message comes back after the horizon', async () => {
    const { commands, logs, record, release } = await slotTakenDuringRead()
    const parkRetry = commands.parkRetry
    commands.parkRetry = () => Promise.reject(new Error('put-back refused'))
    await publish(2)
    await waitFor(() => logs.errors.includes('Delivery failed'), 'the failure in the log')
    expect(logs.errorDetails[logs.errors.indexOf('Delivery failed')]).toContain('put-back refused')
    commands.parkRetry = parkRetry

    release()
    await waitFor(() => record.attempts(2).length === 1, 'the message to come back')
    // Redis counted the read that never became a run.
    expect(record.attempts(2)).toEqual([2])
  })

  it('leaves a message alone that another consumer claimed before the put-back', async () => {
    const { commands, record, release } = await slotTakenDuringRead()
    const parkRetry = commands.parkRetry
    let answer: number | undefined
    commands.parkRetry = async (...args) => {
      await raw.xclaim(topic, GROUP, 'other', 0, args[2])
      answer = await parkRetry(...args)
      return answer
    }
    const [id] = await publish(2)
    await waitFor(() => answer !== undefined, 'the put-back')

    expect(answer).toBe(-1)
    const row = (await pending()).find((entry) => entry[0] === id)
    expect(row?.[1]).toBe('other')
    expect(row?.[2]).toBeLessThan(HORIZON_MS)
    expect(row?.[3]).toBe(2)
    expect(record.attempts(2)).toEqual([])
    release()
  })

  it('a redelivery that waited for a slot gets the attempt the entry is at by then', async () => {
    const ids = await abandon(1, 2)
    await makeDue(ids)
    const { transport } = await start()
    const held = Promise.withResolvers<void>()
    const record = recorder((i) => (i === 1 ? held.promise : Promise.resolve()))
    await transport.subscribe(topic, record.handler, { group: GROUP, concurrency: 1 })
    await waitFor(() => record.runs.length === 1, 'the first redelivery')
    await wait(50) // the sweep reaches the second entry and waits

    // Another replica claims it, which is an attempt, and dies.
    await raw.xclaim(topic, GROUP, 'dead', 0, ids[1])
    await makeDue([ids[1]!])
    held.resolve()
    await waitFor(() => record.attempts(2).length > 0, 'the second redelivery')
    expect(record.attempts(2)).toEqual([3])
  })

  describe('shutdown with a lane and a sweep waiting for the slot', () => {
    async function waiting(options: Partial<RedisStreamsTransportOptions>) {
      const ids = await abandon(1, 2)
      await makeDue(ids)
      const { transport, logs } = await start(options)
      const held = Promise.withResolvers<void>()
      const record = recorder(() => held.promise)
      await transport.subscribe(topic, record.handler, { group: GROUP, concurrency: 1 })
      await waitFor(() => record.runs.length === 1, 'the first redelivery')
      await publish(3)
      await wait(50)
      return { transport, logs, record, release: held.resolve }
    }

    it('ends with the handler that holds it and starts nothing more', async () => {
      const { transport, logs, record, release } = await waiting({ drainTimeoutMs: 3000 })
      const began = Date.now()
      const stopped = transport.onShutdown()
      setTimeout(release, 50)
      await stopped

      expect(Date.now() - began).toBeLessThan(1500)
      expect(logs.warns).toEqual([])
      expect(record.runs).toEqual([{ i: 1, attempt: 2 }])
    })

    it('spends the drain budget on the handler alone when that one never returns', async () => {
      const { transport, logs, record, release } = await waiting({ drainTimeoutMs: 150 })
      await transport.onShutdown()

      expect(logs.warns).toEqual(['Drain timeout: 1 handler(s) still in flight'])
      expect(record.runs).toEqual([{ i: 1, attempt: 2 }])
      release()
    })
  })

  it('a sweep waiting for a slot does not hold up the retries of another subscription', async () => {
    await makeDue(await abandon(1, 2))
    const { transport } = await start()
    const held = Promise.withResolvers<void>()
    const busy = recorder(() => held.promise)
    await transport.subscribe(topic, busy.handler, { group: GROUP, concurrency: 1 })
    await waitFor(() => busy.runs.length === 1, 'the redelivery that keeps the slot')

    const failing = recorder(async (_, attempt) => {
      if (attempt < 3) throw new Error('not yet')
    })
    await transport.subscribe(topic, failing.handler, { group: 'other', concurrency: 1 })
    await publish(3)
    await waitFor(() => failing.runs.length === 3, 'the retries of the other subscription', 1500)
    expect(failing.attempts(3)).toEqual([1, 2, 3])
    held.resolve()
  })

  it('retries a failed message within a steady load of new ones, not after it', async () => {
    const { transport } = await start()
    const record = recorder(async (i, attempt) => {
      await wait(4)
      if (i === 0 && attempt === 1) throw new Error('not yet')
    })
    await transport.subscribe(topic, record.handler, { group: GROUP, concurrency: 1 })
    await publish(...Array.from({ length: 300 }, (_, i) => i))

    await waitFor(() => record.attempts(0).length === 2, 'the retry')
    expect(record.runs.length).toBeLessThan(40)
    expect(record.peak).toBe(1)
  })
})
