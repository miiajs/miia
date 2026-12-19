import type { PackageManager } from '../src/runtime/package-manager.js'
import type { Runtime } from '../src/runtime/types.js'

export interface ProbeContext {
  base: string
  /** Shared between the probes of one start step, e.g. a token from register for /auth/me */
  state: Record<string, unknown>
}

export interface Probe {
  name: string
  check: (ctx: ProbeContext) => Promise<void>
}

export type Step =
  /** A package.json script through the scenario's package manager */
  | { kind: 'run'; script: string }
  /** The project's own `miia` binary */
  | { kind: 'miia'; args: string[] }
  /** Points @miiajs/* at the packed tarballs and installs */
  | { kind: 'install' }
  /** The start script on a free PORT, polled until GET / answers, then the probes */
  | { kind: 'start'; probes: Probe[] }
  /**
   * The dev or start script until GET / answers, then Ctrl+C - on `start` a second one during the shutdown, like the
   * duplicate from `npm run`: it must exit with 0 soon and the app must print the line
   */
  | { kind: 'stop'; script: 'dev' | 'start'; prints: string }
  | { kind: 'shell'; command: string }
  /** Writes files and adds to package.json, before the project is installed */
  | {
      kind: 'customize'
      files: Record<string, string>
      scripts?: Record<string, string>
      devDependencies?: Record<string, string>
    }

export interface Scenario {
  name: string
  runtime: Runtime
  /** Passed to `new --pm` and used to run scripts */
  pm: PackageManager
  /** Deno projects are installed with npm: `deno install` does not link bins from file: tarballs */
  installWith: 'bun' | 'npm'
  /** Extra `new` arguments */
  args?: string[]
  /** Which binary generates the project */
  via?: 'cli' | 'create-miia'
  steps: Step[]
}

export const run = (script: string): Step => ({ kind: 'run', script })
export const miia = (...args: string[]): Step => ({ kind: 'miia', args })
export const install = (): Step => ({ kind: 'install' })
export const start = (...probes: Probe[]): Step => ({ kind: 'start', probes })
export const stop = (script: 'dev' | 'start', prints: string): Step => ({ kind: 'stop', script, prints })
export const shell = (command: string): Step => ({ kind: 'shell', command })
export const customize = (change: Omit<Extract<Step, { kind: 'customize' }>, 'kind'>): Step => ({
  kind: 'customize',
  ...change,
})

export function probe(
  name: string,
  request: { method?: string; path: string; body?: unknown; headers?: Record<string, string> },
  expected: {
    status: number
    json?: unknown
    contentType?: string
    header?: [string, string]
    /** For a body not known in advance, e.g. a generated id */
    check?: (body: unknown) => boolean
    save?: (body: unknown, state: Record<string, unknown>) => void
  },
): Probe {
  return {
    name,
    check: async ({ base, state }) => {
      const headers: Record<string, string> = { ...request.headers }
      for (const [key, value] of Object.entries(headers)) {
        headers[key] = value.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(state[k] ?? ''))
      }
      if (request.body !== undefined) headers['content-type'] = 'application/json'
      const res = await fetch(base + request.path, {
        method: request.method ?? 'GET',
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      })
      const text = await res.text()
      if (res.status !== expected.status)
        throw new Error(`${name}: status ${res.status}, expected ${expected.status}: ${text}`)
      if (expected.contentType && !res.headers.get('content-type')?.includes(expected.contentType)) {
        throw new Error(`${name}: content-type ${res.headers.get('content-type')}`)
      }
      if (expected.header) {
        const [key, value] = expected.header
        if (res.headers.get(key) !== value)
          throw new Error(`${name}: ${key} is ${res.headers.get(key)}, expected ${value}`)
      }
      const body = text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text
      if (expected.json !== undefined && JSON.stringify(body) !== JSON.stringify(expected.json)) {
        throw new Error(`${name}: body ${text}`)
      }
      if (expected.check && !expected.check(body)) throw new Error(`${name}: body ${text}`)
      expected.save?.(body, state)
    },
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// The body is `rest` plus an id that is a UUID string
const withUuid = (rest: Record<string, unknown>) => (body: unknown) => {
  const { id, ...others } = body as { id?: unknown }
  return typeof id === 'string' && UUID.test(id) && JSON.stringify(others) === JSON.stringify(rest)
}

const greets = probe('GET /', { path: '/' }, { status: 200, json: { message: 'Hello, Miia!' } })
const docs = probe('GET /docs/json', { path: '/docs/json' }, { status: 200, contentType: 'application/json' })
const staticIndex = probe('GET /static/', { path: '/static/' }, { status: 200, contentType: 'text/html' })
const register = probe(
  'POST /auth/register',
  { method: 'POST', path: '/auth/register', body: { email: 'e2e@example.com', password: 'e2e-password' } },
  { status: 201, save: (body, state) => (state.token = (body as { accessToken: string }).accessToken) },
)
const me = probe(
  'GET /auth/me',
  { path: '/auth/me', headers: { authorization: 'Bearer {{token}}' } },
  { status: 200, check: withUuid({ email: 'e2e@example.com' }) },
)
const preflight = probe(
  'OPTIONS / (CORS)',
  { method: 'OPTIONS', path: '/', headers: { origin: 'http://example.com', 'access-control-request-method': 'GET' } },
  { status: 204, header: ['access-control-allow-origin', '*'] },
)

const createWidget = probe(
  'POST /widgets',
  { method: 'POST', path: '/widgets', body: { name: 'First' } },
  { status: 201, check: withUuid({ name: 'First' }) },
)
// The greets after it shows the process survived a rejected service call
const deleteMissingWidget = probe(
  'DELETE /widgets/<missing>',
  { method: 'DELETE', path: '/widgets/00000000-0000-4000-8000-000000000000' },
  { status: 404 },
)

// Every schematic that needs no database, then the project must still type-check and pass its tests
// (the resource test included)
const generateAll: Step[] = [
  miia('g', 'resource', 'widgets'),
  miia('g', 'service', 'audit', '--export'),
  miia('g', 'guard', 'admin'),
  miia('g', 'middleware', 'timing'),
]

const basics = (runtime: Runtime): Step[] =>
  runtime === 'node' ? [run('check'), run('test'), run('build')] : [run('check'), run('test')]

// The generated app on workerd: wrangler bundles it with esbuild, so a polyfill a bundler drops shows up here
const onWorkers = customize({
  files: {
    'src/worker.ts': `import { Miia } from '@miiajs/core'
import { AppModule } from './app/app.module.js'

const app = new Miia({ shutdownHooks: false }).register(AppModule)

export default { fetch: app.fetch }
`,
    'wrangler.toml': `name = "e2e"
main = "src/worker.ts"
compatibility_date = "2026-11-01"
compatibility_flags = ["nodejs_compat"]
`,
  },
  scripts: {
    start: 'WRANGLER_SEND_METRICS=false wrangler dev --port $PORT --ip 127.0.0.1 --show-interactive-dev-session=false',
  },
  devDependencies: { wrangler: '^4.0.0' },
})

const SHUTDOWN_LINE = 'slow shutdown done'

// The generated app with a provider that needs a moment to stop; Deno's watcher gives it 500 ms
const slowShutdown = (runtime: Runtime): Step =>
  customize({
    files: {
      'src/main.ts': `import { Injectable, Miia, Module } from '@miiajs/core'
${runtime === 'node' ? "import { serve } from '@miiajs/node-server'\n" : ''}import { AppModule } from './app/app.module.js'

@Injectable()
class SlowShutdown {
  async onShutdown() {
    await new Promise((resolve) => setTimeout(resolve, 200))
    console.log('${SHUTDOWN_LINE}')
  }
}

@Module({ imports: [AppModule], providers: [SlowShutdown] })
class MainModule {}

const app = new Miia().register(MainModule)

await app.listen(Number(process.env.PORT), process.env.HOST ?? '127.0.0.1'${runtime === 'node' ? ', serve' : ''})
`,
    },
  })

const FEATURES = 'jwt-auth,swagger,cors,serve-static,rate-limit,biome'
const fullProbes = [greets, docs, staticIndex, register, me, preflight]

export const scenarios: Scenario[] = [
  {
    name: 'minimal-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    steps: [
      install(),
      ...basics('bun'),
      ...generateAll,
      ...basics('bun'),
      start(greets, createWidget, deleteMissingWidget, greets),
    ],
  },
  {
    name: 'minimal-node',
    runtime: 'node',
    pm: 'npm',
    installWith: 'npm',
    steps: [
      install(),
      ...basics('node'),
      ...generateAll,
      ...basics('node'),
      start(greets, createWidget, deleteMissingWidget, greets),
    ],
  },
  {
    name: 'minimal-deno',
    runtime: 'deno',
    pm: 'deno',
    installWith: 'npm',
    steps: [
      install(),
      ...basics('deno'),
      // README points Deno users at this task: the project's own CLI, not the latest from npm
      shell('deno task miia --version'),
      ...generateAll,
      ...basics('deno'),
      start(greets, createWidget, deleteMissingWidget, greets),
    ],
  },
  {
    name: 'full-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--features', FEATURES, '--db', 'drizzle-sqlite'],
    steps: [
      install(),
      miia('g', 'table', 'notes'),
      ...basics('bun'),
      run('lint'),
      run('db:generate'),
      run('db:migrate'),
      start(...fullProbes),
    ],
  },
  {
    name: 'full-node',
    runtime: 'node',
    pm: 'npm',
    installWith: 'npm',
    args: ['--features', FEATURES, '--db', 'drizzle-sqlite'],
    steps: [
      install(),
      miia('g', 'table', 'notes'),
      ...basics('node'),
      run('db:generate'),
      run('db:migrate'),
      start(...fullProbes),
    ],
  },
  {
    // sqlite is not available on Deno
    name: 'full-deno',
    runtime: 'deno',
    pm: 'deno',
    installWith: 'npm',
    args: ['--features', FEATURES],
    steps: [install(), ...basics('deno'), start(...fullProbes)],
  },
  // No database server here: generated code type-checks and its tests pass without one
  {
    name: 'db-postgres-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--db', 'drizzle-postgres'],
    steps: [
      install(),
      ...basics('bun'),
      run('db:generate'),
      miia('g', 'table', 'notes'),
      run('check'),
      run('db:generate'),
    ],
  },
  {
    name: 'db-mysql-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--db', 'drizzle-mysql'],
    steps: [
      install(),
      ...basics('bun'),
      run('db:generate'),
      miia('g', 'table', 'notes'),
      run('check'),
      run('db:generate'),
    ],
  },
  {
    // The empty schema barrel starts too; sqlite needs no server, so the table reaches a real database
    name: 'db-sqlite-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--db', 'drizzle-sqlite'],
    steps: [
      install(),
      ...basics('bun'),
      start(greets),
      miia('g', 'table', 'notes'),
      run('check'),
      run('db:generate'),
      run('db:migrate'),
      start(greets),
    ],
  },
  {
    name: 'papr-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--db', 'papr'],
    steps: [install(), ...basics('bun')],
  },
  {
    name: 'mongoose-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--db', 'mongoose'],
    steps: [install(), ...basics('bun')],
  },
  // jwt-auth keeps users in the database: its variants type-check and their tests pass on a fake
  {
    name: 'auth-postgres-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--features', 'jwt-auth', '--db', 'drizzle-postgres'],
    steps: [install(), ...basics('bun'), run('db:generate')],
  },
  {
    name: 'auth-mysql-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--features', 'jwt-auth', '--db', 'drizzle-mysql'],
    steps: [install(), ...basics('bun'), run('db:generate')],
  },
  {
    name: 'auth-papr-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--features', 'jwt-auth', '--db', 'papr'],
    steps: [install(), ...basics('bun')],
  },
  {
    name: 'auth-mongoose-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    args: ['--features', 'jwt-auth', '--db', 'mongoose'],
    steps: [install(), ...basics('bun')],
  },
  {
    name: 'workers',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    steps: [onWorkers, install(), start(greets)],
  },
  {
    name: 'create-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    via: 'create-miia',
    steps: [install(), ...basics('bun')],
  },
  {
    name: 'add-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    steps: [
      install(),
      miia('add', 'jwt-auth', 'swagger', '-y', '--skip-install'),
      install(),
      ...basics('bun'),
      start(greets, docs, register, me),
      shell('git init -q && git add -A && git -c user.name=e2e -c user.email=e2e@local commit -qm init'),
      miia('add', 'swagger', '-y'),
      shell('test -z "$(git status --porcelain)"'),
    ],
  },
  {
    name: 'stop-bun',
    runtime: 'bun',
    pm: 'bun',
    installWith: 'bun',
    steps: [slowShutdown('bun'), install(), stop('dev', SHUTDOWN_LINE), stop('start', SHUTDOWN_LINE)],
  },
  {
    name: 'stop-node',
    runtime: 'node',
    pm: 'npm',
    installWith: 'npm',
    steps: [slowShutdown('node'), install(), stop('dev', SHUTDOWN_LINE), run('build'), stop('start', SHUTDOWN_LINE)],
  },
  {
    name: 'stop-deno',
    runtime: 'deno',
    pm: 'deno',
    installWith: 'npm',
    steps: [slowShutdown('deno'), install(), stop('dev', SHUTDOWN_LINE), stop('start', SHUTDOWN_LINE)],
  },
]
