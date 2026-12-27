import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import type { LoggerService } from '../src/index.js'
import { ConsoleLogger, Logger, LogLevel, Miia } from '../src/index.js'

const ESC = '\x1b['

function lines(method: 'log' | 'error', write: () => void): string[] {
  const spy = spyOn(console, method).mockImplementation(() => {})
  try {
    write()
    return spy.mock.calls.map((call) => String(call[0]))
  } finally {
    spy.mockRestore()
  }
}

describe('ConsoleLogger colors', () => {
  let saved: string | undefined

  beforeEach(() => {
    saved = process.env.NO_COLOR
    delete process.env.NO_COLOR
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = saved
  })

  it('colors the text format by default', () => {
    const [line] = lines('log', () => new ConsoleLogger().log('hello', 'Ctx'))
    expect(line).toContain(ESC)
  })

  it("writes plain text with 'colors: false'", () => {
    const [line] = lines('log', () => new ConsoleLogger({ colors: false }).log('hello', 'Ctx'))
    expect(line).not.toContain(ESC)
    expect(line).toStartWith('[Miia] ')
    expect(line).toContain(' LOG   [Ctx] hello +')
  })

  it("writes an error and its trace without colors under 'colors: false'", () => {
    const written = lines('error', () =>
      new ConsoleLogger({ colors: false }).error('boom', 'Error: boom\n    at x', 'Ctx'),
    )
    expect(written).toHaveLength(2)
    for (const line of written) expect(line).not.toContain(ESC)
    expect(written[1]).toBe('Error: boom\n    at x')
  })

  it('turns colors off when NO_COLOR is set', () => {
    process.env.NO_COLOR = '1'
    const [line] = lines('log', () => new ConsoleLogger().log('hello'))
    expect(line).not.toContain(ESC)
  })

  it('keeps colors when NO_COLOR is empty', () => {
    process.env.NO_COLOR = ''
    const [line] = lines('log', () => new ConsoleLogger().log('hello'))
    expect(line).toContain(ESC)
  })

  it("lets 'colors: true' win over NO_COLOR", () => {
    process.env.NO_COLOR = '1'
    const [line] = lines('log', () => new ConsoleLogger({ colors: true }).log('hello'))
    expect(line).toContain(ESC)
  })
})

describe('Logger.error()', () => {
  const initial = Logger.getLogger()

  afterEach(() => {
    Logger.setLogger(initial)
  })

  it('hands the thrown value on, under its own context', () => {
    const calls: unknown[][] = []
    Logger.setLogger({
      log() {},
      warn() {},
      error(...args) {
        calls.push(args)
      },
    })
    const thrown = { any: 'value' }
    new Logger('Own').error('boom', 'trace', undefined, thrown)
    expect(calls).toHaveLength(1)
    expect(calls[0].slice(0, 3)).toEqual(['boom', 'trace', 'Own'])
    expect(calls[0][3]).toBe(thrown)
  })

  it('writes an unhandled error as one JSON line, its trace as text and nothing else of it', async () => {
    const error = Object.assign(new Error('boom', { cause: new Error('root') }), { detail: 'a@b.c exists' })
    const logger = { json: true, level: LogLevel.ERROR }
    const app = new Miia({ logger, shutdownHooks: false }).addRoute('GET', '/:id', () => {
      throw error
    })
    const written: string[] = []
    const errors = spyOn(console, 'error').mockImplementation((line) => {
      written.push(line)
    })
    try {
      expect((await app.fetch(new Request('http://localhost/1'))).status).toBe(500)
    } finally {
      errors.mockRestore()
      await app.destroy()
    }
    expect(written).toHaveLength(1)
    const { timestamp, pid, trace, ...entry } = JSON.parse(written[0])
    expect(entry).toEqual({
      app: 'Miia',
      level: 'ERROR',
      message: 'Unhandled error in GET /:id',
      context: 'RequestHandler',
    })
    expect(trace).toStartWith('Error: boom\n')
    expect(trace).toContain('\n[cause]: Error: root\n')
    expect(trace).not.toContain('a@b.c')
    expect(typeof timestamp).toBe('string')
    expect(typeof pid).toBe('number')
  })
})

describe('the logger an app installs', () => {
  const initial = Logger.getLogger()

  afterEach(() => {
    Logger.setLogger(initial)
  })

  function capture(): { logger: LoggerService; lines: string[] } {
    const lines: string[] = []
    const logger: LoggerService = {
      log(message, context) {
        lines.push(`[${context}] ${message}`)
      },
      error() {},
      warn() {},
    }
    return { logger, lines }
  }

  it("'logger: false' silences the process only until destroy()", async () => {
    const { logger, lines } = capture()
    Logger.setLogger(logger)
    const app = new Miia({ logger: false })
    await app.init()
    new Logger('Other').log('while the app lives')
    await app.destroy()
    new Logger('Other').log('after destroy')
    expect(Logger.getLogger()).toBe(logger)
    expect(lines).toEqual(['[Other] after destroy'])
  })

  it('a custom logger goes back to the one it replaced on destroy()', async () => {
    const { logger } = capture()
    const app = new Miia({ logger })
    expect(Logger.getLogger()).toBe(logger)
    await app.destroy()
    expect(Logger.getLogger()).toBe(initial)
  })

  it('destroy() leaves a logger installed after the app alone', async () => {
    const first = new Miia({ logger: false })
    const { logger } = capture()
    const second = new Miia({ logger })
    await first.destroy()
    expect(Logger.getLogger()).toBe(logger)
    await second.destroy()
  })

  it('an app without the option leaves the logger as it is', async () => {
    const { logger } = capture()
    Logger.setLogger(logger)
    const app = new Miia()
    await app.destroy()
    expect(Logger.getLogger()).toBe(logger)
  })
})
