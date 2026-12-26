import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Injectable, Miia, Module } from '@miiajs/core'
import {
  defineEvent,
  type EventPayload,
  type HandlerResult,
  type MessageEnvelope,
  MessagingModule,
  On,
} from '@miiajs/messaging'
import type { Redis } from 'ioredis'
import { RedisStreamsTransport, type RedisStreamsTransportOptions } from '../src/redis-streams-transport.js'
import { captureLogs, closeClientsAfterEach, testClient, waitFor } from './helpers.js'

const REDIS_URL = process.env.REDIS_TEST_URL
const d = REDIS_URL ? describe : describe.skip

closeClientsAfterEach()

/** The timer never fires within a test: a pass runs only where the test calls `pass()`. */
const NO_HOUSEKEEPING = 60_000
const HOUR_MS = 60 * 60 * 1000
const HORIZON_MS = 300

function envelope(topic: string, payload: unknown = {}): MessageEnvelope {
  return {
    id: randomUUID(),
    topic,
    payload,
    meta: { timestamp: Date.now(), attempt: 1 },
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function drainKeys(client: Redis, prefix: string): Promise<void> {
  const keys = await client.keys(`${prefix}*`)
  if (keys.length > 0) await client.del(...keys)
}

const ack = async (): Promise<HandlerResult> => ({ status: 'ack' })

/** One housekeeping pass, after the timer that ends the hold of the last `subscribe()`. */
async function pass(transport: RedisStreamsTransport): Promise<void> {
  await wait(5)
  await (transport as unknown as { runRetryPass(): Promise<void> }).runRetryPass()
}

/** The script call as `defineCommand()` puts it on the client: stream, ms kept, dead-letter flag, own groups. */
interface RetentionCommand {
  applyRetention(...args: unknown[]): Promise<number>
}

/** Records the arguments of every retention call made through `client`. Call it once the transport is built. */
function recordCalls(client: Redis): unknown[][] {
  const calls: unknown[][] = []
  const raw = client as unknown as RetentionCommand
  const call = raw.applyRetention.bind(client)
  raw.applyRetention = (...args) => {
    calls.push(args)
    return call(...args)
  }
  return calls
}

function failureChannels(transport: RedisStreamsTransport): string[] {
  return [...(transport as unknown as { failures: Map<string, unknown> }).failures.keys()]
}

d('RedisStreamsTransport retention', () => {
  let probe: Redis
  let topic: string
  let built: RedisStreamsTransport[]

  beforeEach(() => {
    probe = testClient()
    topic = `miia-test:retention:${randomUUID()}`
    built = []
  })

  afterEach(async () => {
    for (const transport of built) await transport.onDestroy()
    await drainKeys(testClient(), topic)
  })

  async function start(options: Partial<RedisStreamsTransportOptions> = {}): Promise<RedisStreamsTransport> {
    const transport = new RedisStreamsTransport({
      client: testClient(),
      retry: { backoffMs: 50, maxAttempts: 3 },
      retryIntervalMs: NO_HOUSEKEEPING,
      minIdleMs: HORIZON_MS,
      blockMs: 100,
      ...options,
    })
    built.push(transport)
    await transport.onInit()
    return transport
  }

  async function ids(stream = topic): Promise<string[]> {
    return (await probe.xrange(stream, '-', '+')).map(([id]) => id)
  }

  /** Adds an entry by hand under `id`, `*` for now. */
  async function add(id = '*', stream = topic, payload: unknown = {}): Promise<string> {
    return (await probe.xadd(stream, id, 'data', JSON.stringify(envelope(stream, payload))))!
  }

  /** 25050 entries, more than two batches of the script. */
  async function seedBacklog(): Promise<void> {
    const seed = `for i = 1, 25050 do redis.call('XADD', KEYS[1], i .. '-0', 'data', ARGV[1]) end`
    await probe.eval(seed, 1, topic, JSON.stringify(envelope(topic)))
  }

  function hoursAgo(hours: number): string {
    return `${Date.now() - hours * HOUR_MS}-0`
  }

  /** Waits until `group` has read and acked everything `stream` still holds. */
  async function settled(stream: string, group: string): Promise<void> {
    await waitFor(async () => {
      const rows = (await probe.xinfo('GROUPS', stream)) as unknown[][]
      const row = rows.find((r) => r[r.indexOf('name') + 1] === group)
      if (!row) return false
      const last = (await probe.xrevrange(stream, '+', '-', 'COUNT', 1))[0]?.[0]
      const caughtUp = last === undefined || row[row.indexOf('last-delivered-id') + 1] === last
      return caughtUp && row[row.indexOf('pending') + 1] === 0
    }, `${group} to be done with ${stream}`)
  }

  it('removes an entry by default once the only group acked it, on the housekeeping timer', async () => {
    const seen: string[] = []
    const transport = await start({ retryIntervalMs: 50 })
    await transport.subscribe(
      topic,
      async (e) => {
        seen.push(e.id)
        return { status: 'ack' }
      },
      { group: 'g' },
    )

    await transport.publish(envelope(topic))
    await transport.publish(envelope(topic))
    await waitFor(() => seen.length === 2, 'both deliveries')
    await waitFor(async () => (await probe.xlen(topic)) === 0, 'an empty stream')
  })

  it('keeps an entry until the second of two groups acked it', async () => {
    let finish = (): void => {}
    const slow = new Promise<HandlerResult>((resolve) => {
      finish = () => resolve({ status: 'ack' })
    })
    const transport = await start()
    await transport.subscribe(topic, ack, { group: 'fast' })
    let running = false
    await transport.subscribe(
      topic,
      () => {
        running = true
        return slow
      },
      { group: 'slow' },
    )

    const id = await add()
    await settled(topic, 'fast')
    await waitFor(() => running, 'the slow handler to start')
    await pass(transport)
    expect(await ids()).toEqual([id])

    finish()
    await settled(topic, 'slow')
    await pass(transport)
    expect(await ids()).toEqual([])
  })

  it('keeps an entry waiting for its retry and everything after it', async () => {
    let failing = true
    const transport = await start()
    await transport.subscribe(
      topic,
      async (e): Promise<HandlerResult> => {
        const { flaky } = e.payload as { flaky?: boolean }
        return flaky && failing ? { status: 'nack', error: new Error('transient') } : { status: 'ack' }
      },
      { group: 'g' },
    )

    await add()
    const parked = await add('*', topic, { flaky: true })
    const later = await add()
    await waitFor(async () => {
      const [count, lowest] = (await probe.xpending(topic, 'g')) as [number, string]
      return count === 1 && lowest === parked
    }, 'only the failed entry to be pending')
    await pass(transport)
    expect(await ids()).toEqual([parked, later])

    failing = false
    await wait(60)
    await pass(transport)
    await settled(topic, 'g')
    await pass(transport)
    expect(await ids()).toEqual([])
  })

  it('removes an entry moved to the DLQ and keeps the record', async () => {
    const transport = await start()
    await transport.subscribe(topic, async () => ({ status: 'reject', error: new Error('no') }), { group: 'g' })

    await add()
    await waitFor(async () => (await probe.xlen(`${topic}.dlq`)) === 1, 'the DLQ record')
    await pass(transport)

    expect(await ids()).toEqual([])
    expect(await probe.xlen(`${topic}.dlq`)).toBe(1)
  })

  it('a window keeps a young processed entry and removes an old one', async () => {
    const transport = await start({ retention: { processed: HOUR_MS } })
    await add(hoursAgo(2))
    const young = await add()
    await transport.subscribe(topic, ack, { group: 'g', initialPosition: 'earliest' })
    await settled(topic, 'g')

    await pass(transport)
    expect(await ids()).toEqual([young])
  })

  it('a window does not remove an old entry that a group has not read', async () => {
    const transport = await start({ retention: { processed: HOUR_MS } })
    await add(hoursAgo(3))
    const unread = await add(hoursAgo(2))
    await transport.subscribe(topic, ack, { group: 'g', initialPosition: 'earliest' })
    await probe.xgroup('CREATE', topic, 'lagging', '0')
    await probe.xgroup('SETID', topic, 'lagging', (await ids())[0]!)
    await settled(topic, 'g')

    await pass(transport)
    expect(await ids()).toEqual([unread])
  })

  it("'forever' removes nothing and calls Redis for nothing", async () => {
    const client = testClient()
    const transport = await start({ client, retention: { processed: 'forever', deadLetters: 'forever' } })
    const calls = recordCalls(client)
    const old = await add(hoursAgo(2))
    await transport.subscribe(topic, ack, { group: 'g', initialPosition: 'earliest' })
    await settled(topic, 'g')

    await pass(transport)
    expect(await ids()).toEqual([old])
    expect(calls).toEqual([])
  })

  it('covers each stream once: topics under processed, every name ending in .dlq under deadLetters', async () => {
    const client = testClient()
    const transport = await start({ client, retention: { processed: 0.2, deadLetters: HOUR_MS } })
    const calls = recordCalls(client)
    await transport.subscribe(topic, ack, { group: 'a' })
    await transport.subscribe(topic, ack, { group: 'b' })
    await transport.subscribe(`${topic}.dlq`, ack, { group: 'dead' })

    await pass(transport)
    expect(calls).toEqual([
      [topic, 1, 0, 'a', 'b'],
      [`${topic}.dlq`, HOUR_MS, 1, 'dead'],
      [`${topic}.dlq.dlq`, HOUR_MS, 1],
    ])
  })

  it('a deadLetters window removes an old record that has no handler', async () => {
    const transport = await start({ retention: { deadLetters: HOUR_MS } })
    await transport.subscribe(topic, ack, { group: 'g' })
    await add(hoursAgo(2), `${topic}.dlq`)
    const young = await add('*', `${topic}.dlq`)

    await pass(transport)
    expect(await ids(`${topic}.dlq`)).toEqual([young])
  })

  it('a deadLetters window keeps an old record its handler has not read', async () => {
    const transport = await start({ retention: { deadLetters: HOUR_MS } })
    await transport.subscribe(topic, ack, { group: 'g' })
    const old = await add(hoursAgo(2), `${topic}.dlq`)
    await probe.xgroup('CREATE', `${topic}.dlq`, 'elsewhere', '0')

    await pass(transport)
    expect(await ids(`${topic}.dlq`)).toEqual([old])

    await probe.xgroup('SETID', `${topic}.dlq`, 'elsewhere', '$')
    await pass(transport)
    expect(await ids(`${topic}.dlq`)).toEqual([])
  })

  it('deadLetters: 0 removes a record once its handler is done, and nothing without a handler', async () => {
    const transport = await start({ retention: { deadLetters: 0 } })
    await transport.subscribe(topic, ack, { group: 'g' })
    const record = await add(hoursAgo(2), `${topic}.dlq`)
    await pass(transport)
    expect(await ids(`${topic}.dlq`)).toEqual([record])

    await transport.subscribe(`${topic}.dlq`, ack, { group: 'dead', initialPosition: 'earliest' })
    await settled(`${topic}.dlq`, 'dead')
    await pass(transport)
    expect(await ids(`${topic}.dlq`)).toEqual([])
  })

  it('removes what a destroyed group was holding', async () => {
    const transport = await start()
    await transport.subscribe(topic, ack, { group: 'g' })
    await probe.xgroup('CREATE', topic, 'abandoned', '$')
    const id = await add()
    await settled(topic, 'g')
    await pass(transport)
    expect(await ids()).toEqual([id])

    await probe.xgroup('DESTROY', topic, 'abandoned')
    await pass(transport)
    expect(await ids()).toEqual([])
  })

  it('keeps what a group moved back with SETID has to read again', async () => {
    const transport = await start()
    await transport.subscribe(topic, ack, { group: 'g' })
    const [first, second, third] = [await add(), await add(), await add()]
    await settled(topic, 'g')
    await probe.xgroup('CREATE', topic, 'moved', '$')
    await probe.xgroup('SETID', topic, 'moved', first)

    await pass(transport)
    expect(await ids()).toEqual([second, third])
  })

  it('removes nothing while its own group is missing', async () => {
    const client = testClient()
    const seen: string[] = []
    const transport = await start({ client })
    await transport.subscribe(
      topic,
      async (e) => {
        seen.push(e.id)
        return { status: 'ack' }
      },
      { group: 'own' },
    )
    // Another process's group, done with everything: alone it would let the entry go.
    await probe.xgroup('CREATE', topic, 'other', '$')
    const raw = client as unknown as { xgroup: (...args: unknown[]) => Promise<unknown> }
    const xgroup = raw.xgroup.bind(client)
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    raw.xgroup = async (...args) => {
      if (args[0] === 'CREATE') await gate
      return xgroup(...args)
    }

    await probe.xgroup('DESTROY', topic, 'own')
    const id = await add()
    await probe.xgroup('SETID', topic, 'other', '$')
    await pass(transport)
    expect(await ids()).toEqual([id])

    release()
    await waitFor(() => seen.length === 1, 'the entry after the group is back', 4000)
    await settled(topic, 'own')
    await pass(transport)
    expect(await ids()).toEqual([])
  }, 10_000)

  it("two 'earliest' handlers of one bus both get the whole backlog", async () => {
    const COUNT = 20
    const Backlog = defineEvent(topic)
    for (let i = 0; i < COUNT; i++) await add()

    @Injectable()
    class Handlers {
      first: EventPayload<typeof Backlog>[] = []
      second: EventPayload<typeof Backlog>[] = []
      @On(Backlog, { group: 'first', initialPosition: 'earliest' })
      async onFirst(payload: EventPayload<typeof Backlog>) {
        this.first.push(payload)
      }
      @On(Backlog, { group: 'second', initialPosition: 'earliest' })
      async onSecond(payload: EventPayload<typeof Backlog>) {
        this.second.push(payload)
      }
    }

    const client = testClient()
    const transport = new RedisStreamsTransport({ client, retryIntervalMs: 10, blockMs: 100 })
    // The first handler is done with the backlog long before the second group exists.
    const raw = client as unknown as { xgroup: (...args: unknown[]) => Promise<unknown> }
    const xgroup = raw.xgroup.bind(client)
    raw.xgroup = async (...args) => {
      if (args[2] === 'second') await settled(topic, 'first').then(() => wait(100))
      return xgroup(...args)
    }

    @Module({ imports: [MessagingModule.configure({ transport })], providers: [Handlers] })
    class Root {}

    const app = new Miia({ logger: false }).register(Root)
    try {
      await app.init()
      const handlers = app.get(Handlers)
      await waitFor(() => handlers.second.length === COUNT, 'the backlog in the second handler')
      expect(handlers.first).toHaveLength(COUNT)
      await waitFor(async () => (await probe.xlen(topic)) === 0, 'an empty stream')
    } finally {
      await app.destroy()
    }
  })

  it('a failed subscribe() holds every stream until the same pair subscribes', async () => {
    const transport = await start()
    await transport.subscribe(topic, ack, { group: 'g' })
    const other = `${topic}:other`
    await expect(transport.subscribe(other, ack, { group: 'x', initialPosition: { since: -1 } })).rejects.toThrow(
      /initialPosition/,
    )
    const id = await add()
    await settled(topic, 'g')

    await pass(transport)
    expect(await ids()).toEqual([id])
    await transport.subscribe(other, ack, { group: 'y' })
    await pass(transport)
    expect(await ids()).toEqual([id])

    await transport.subscribe(other, ack, { group: 'x' })
    await pass(transport)
    expect(await ids()).toEqual([])
  })

  it('turns retention off with one warning when the script is denied, and handlers go on', async () => {
    const user = `miia-test-${randomUUID()}`
    await probe.call('ACL', 'SETUSER', user, 'on', '>secret', '~*', '&*', '+@all', '-xtrim')
    const client = testClient({ username: user, password: 'secret' })
    const seen: string[] = []
    const transport = await start({ client, retention: { deadLetters: 0 } })
    const logs = captureLogs(transport)
    const calls = recordCalls(client)
    try {
      await transport.subscribe(
        topic,
        async (e) => {
          seen.push(e.id)
          return { status: 'ack' }
        },
        { group: 'g' },
      )
      const first = await add()
      await settled(topic, 'g')
      await pass(transport)
      await pass(transport)

      const second = await add()
      await waitFor(() => seen.length === 2, 'a delivery with retention off')
      expect(logs.warns).toHaveLength(1)
      expect(logs.warns[0]).toContain('XTRIM')
      expect(logs.errors).toEqual([])
      expect(calls).toHaveLength(1)
      expect(await ids()).toEqual([first, second])
    } finally {
      await transport.onDestroy()
      client.disconnect()
      await probe.call('ACL', 'DELUSER', user)
    }
  })

  it('another failure is logged per stream and stops neither the sweep nor the other streams', async () => {
    const client = testClient()
    const transport = await start({ client, retention: { deadLetters: 0 } })
    const logs = captureLogs(transport)
    const other = `${topic}:other`
    const raw = client as unknown as RetentionCommand
    const call = raw.applyRetention.bind(client)
    raw.applyRetention = (...args) =>
      String(args[0]).startsWith(other) ? Promise.reject(new Error('redis is busy')) : call(...args)

    const seen: number[] = []
    const failing = await transport.subscribe(other, ack, { group: 'x' })
    await transport.subscribe(
      topic,
      async (e): Promise<HandlerResult> => {
        seen.push(e.meta.attempt)
        return e.meta.attempt < 2 ? { status: 'nack', error: new Error('transient') } : { status: 'ack' }
      },
      { group: 'g' },
    )
    await add()
    await waitFor(() => seen.length === 1, 'the first attempt')
    await pass(transport)
    await wait(60)
    await pass(transport)
    await waitFor(() => seen.length === 2, 'the retry')
    await settled(topic, 'g')
    await pass(transport)

    expect(await ids()).toEqual([])
    expect(logs.errors).toEqual([`retention failed for ${other}`, `retention failed for ${other}.dlq`])
    expect(failureChannels(transport)).toEqual([`retention ${other}`, `retention ${other}.dlq`])

    raw.applyRetention = call
    await pass(transport)
    expect(logs.logs).toContain(`retention ${other} recovered after 3 consecutive failures`)

    raw.applyRetention = () => Promise.reject(new Error('redis is busy'))
    await pass(transport)
    await failing.unsubscribe()
    expect(failureChannels(transport)).toEqual([`retention ${topic}`, `retention ${topic}.dlq`])
  })

  it('removes more than 10000 entries in one pass', async () => {
    await seedBacklog()
    const transport = await start()
    // Starts at the end, so everything before it counts as processed.
    await transport.subscribe(topic, ack, { group: 'g' })

    await pass(transport)
    expect(await probe.xlen(topic)).toBe(0)
  })

  it('stops at the end of its budget, one batch per stream at least', async () => {
    await seedBacklog()
    const client = testClient()
    const transport = await start({ client })
    const calls = recordCalls(client)
    await transport.subscribe(topic, ack, { group: 'g' })
    await wait(5)

    const internals = transport as unknown as { applyRetention(deadline: number): Promise<void> }
    await internals.applyRetention(Date.now())
    expect(calls).toHaveLength(1)
    // Whole stream nodes only, so a batch may come out a little short.
    expect(await probe.xlen(topic)).toBeWithin(15_050, 16_000)
  })

  it('a subscribe() that starts during a pass stops it before the next batch', async () => {
    await seedBacklog()
    const client = testClient()
    const transport = await start({ client })
    await transport.subscribe(topic, ack, { group: 'g' })
    const raw = client as unknown as RetentionCommand
    const call = raw.applyRetention.bind(client)
    let late: Promise<unknown> | undefined
    raw.applyRetention = async (...args) => {
      const removed = await call(...args)
      // A window past the epoch asks for TIME first, so the group does not exist yet when the next batch is due.
      late ??= transport.subscribe(topic, ack, { group: 'late', initialPosition: { since: Date.now() * 2 } })
      return removed
    }

    await pass(transport)
    await late
    expect(await probe.xlen(topic)).toBeWithin(15_050, 16_000)
  })

  it('makes no call once shutdown started', async () => {
    const client = testClient()
    const transport = await start({ client })
    const calls = recordCalls(client)
    await transport.subscribe(topic, ack, { group: 'g' })
    const internals = transport as unknown as { applyRetention(deadline: number): Promise<void>; stopping: boolean }
    await wait(5)

    internals.stopping = true
    await internals.applyRetention(Date.now() + 1000)
    internals.stopping = false
    expect(calls).toEqual([])
  })

  it('orders ids as numbers, past what a double holds', async () => {
    const transport = await start()
    await transport.subscribe(topic, ack, { group: 'g' })
    // 2^60 and above: neighbours here are one and the same double.
    const [read, unread] = ['10-1152921504606847176', '10-1152921504606847177']
    for (const id of ['9-9', '9-10', '10-1', read, unread]) await add(id)
    await settled(topic, 'g')

    await probe.xgroup('CREATE', topic, 'behind', '9-9')
    await pass(transport)
    expect(await ids()).toEqual(['9-10', '10-1', read, unread])

    await probe.xgroup('SETID', topic, 'behind', '9-10')
    await pass(transport)
    expect(await ids()).toEqual(['10-1', read, unread])

    await probe.xgroup('SETID', topic, 'behind', read)
    await pass(transport)
    expect(await ids()).toEqual([read, unread])
  })
})

describe('RedisStreamsTransport retention option', () => {
  const build = (retention: unknown) => () =>
    new RedisStreamsTransport({
      url: 'redis://127.0.0.1:6379',
      retention: retention as RedisStreamsTransportOptions['retention'],
    }) as unknown as { retention: unknown }

  it('fills in the defaults and rounds up', () => {
    const defaults = { processed: 0, deadLetters: 'forever' }
    expect(build(undefined)().retention).toEqual(defaults)
    expect(build({})().retention).toEqual(defaults)
    expect(build({ processed: undefined, deadLetters: undefined })().retention).toEqual(defaults)
    expect(build({ processed: 'forever', deadLetters: 0 })().retention).toEqual({
      processed: 'forever',
      deadLetters: 0,
    })
    expect(build({ processed: 0.5 })().retention).toEqual({ processed: 1, deadLetters: 'forever' })
  })

  it('rejects anything that is not an object with the two keys', () => {
    for (const value of ['forever', 0, true, null, ['forever'], () => {}, new Map([['processed', 'forever']])]) {
      expect(build(value)).toThrow(/^\[messaging-redis\] retention must be an object/)
    }
    expect(build({ procesed: 'forever' })).toThrow("[messaging-redis] Unknown retention key 'procesed'")
  })

  it('rejects a value that is neither a number of ms nor forever', () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, '1000', null, true, 5n, {}]) {
      expect(build({ processed: value })).toThrow(/^\[messaging-redis\] retention\.processed must be/)
      expect(build({ deadLetters: value })).toThrow(/^\[messaging-redis\] retention\.deadLetters must be/)
    }
  })
})
