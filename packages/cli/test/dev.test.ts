import { afterEach, describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const dirs: string[] = []

const script = (...lines: string[]) => `${[`#!${process.execPath}`, ...lines].join('\n')}\n`
// Keeps a stub alive, but not forever when a test fails
const LIFETIME = 'setTimeout(() => process.exit(9), 20_000)'
const tsc = '#!/bin/sh\nexec sleep 20\n'

/** A project whose `bin/` comes first in PATH, so the stubs in it are the runtimes `miia dev` finds. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'miia-dev-'))
  dirs.push(root)
  for (const [name, content] of Object.entries({ 'node_modules/.bin/tsc': tsc, ...files })) {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    if (content.startsWith('#!')) chmodSync(file, 0o755)
  }
  return root
}

function runCli(cwd: string, args: string[]) {
  const env = { ...process.env, PATH: `${join(cwd, 'bin')}:${process.env.PATH}` }
  const child = spawn(process.execPath, [bin, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  // 'close' waits for everything that holds the output, a watcher left behind included
  const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
  const waitFor = async (text: string) => {
    while (!output.includes(text)) await Bun.sleep(20)
  }
  return { child, closed, waitFor, output: () => output }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// `deno run --watch` outlives the app on SIGTERM and stops on SIGINT
const denoWatcher = script(
  "process.on('SIGTERM', () => {})",
  "process.on('SIGINT', () => {",
  "  console.log('watcher stopped')",
  '  process.exit(0)',
  '})',
  "console.log('app ready')",
  LIFETIME,
)

describe.skipIf(process.platform === 'win32')('miia dev', () => {
  it('signals the app once when the watcher forwards the signal itself', async () => {
    // The shutdown takes longer than the wait before a repeated signal, which only Deno gets
    const cwd = fixture({
      'node_modules/.bin/tsx': script(),
      'bin/node': script(
        "import { spawn } from 'node:child_process'",
        "const app = spawn(process.execPath, [process.argv.at(-1)], { stdio: 'inherit' })",
        "process.on('SIGTERM', () => app.kill('SIGTERM'))",
        "app.on('exit', () => process.exit(0))",
        LIFETIME,
      ),
      'main.ts': script(
        "process.once('SIGTERM', () => {",
        '  setTimeout(() => {',
        "    console.log('shutdown complete')",
        '    process.exit(0)',
        '  }, 1300)',
        '})',
        "console.log('app ready')",
        LIFETIME,
      ),
    })
    const run = runCli(cwd, ['dev', '--runtime', 'node', '--entry', 'main.ts'])
    await run.waitFor('app ready')
    run.child.kill('SIGINT')
    expect(await run.closed).toBe(0)
    expect(run.output()).toContain('shutdown complete')
  })

  it(
    'stops the Deno watcher with SIGINT',
    async () => {
      const cwd = fixture({ 'bin/deno': denoWatcher })
      const run = runCli(cwd, ['dev', '--runtime', 'deno', '--entry', 'main.ts'])
      await run.waitFor('app ready')
      run.child.kill('SIGINT')
      expect(await run.closed).toBe(0)
    },
    { timeout: 30_000 },
  )

  it(
    'repeats the SIGINT until a starting Deno watcher notices it',
    async () => {
      const cwd = fixture({
        'bin/deno': script(
          'let signals = 0',
          "process.on('SIGINT', () => {",
          '  if (++signals === 3) process.exit(0)',
          '})',
          "console.log('app ready')",
          LIFETIME,
        ),
      })
      const run = runCli(cwd, ['dev', '--runtime', 'deno', '--entry', 'main.ts'])
      await run.waitFor('app ready')
      run.child.kill('SIGINT')
      expect(await run.closed).toBe(0)
    },
    { timeout: 30_000 },
  )

  it(
    'leaves no Deno watcher behind a wrapper the signal ended',
    async () => {
      const cwd = fixture({
        'bin/deno': script(
          "import { spawnSync } from 'node:child_process'",
          "spawnSync(process.execPath, ['watcher.ts'], { stdio: 'inherit' })",
        ),
        'watcher.ts': denoWatcher,
      })
      const run = runCli(cwd, ['dev', '--runtime', 'deno', '--entry', 'main.ts'])
      await run.waitFor('app ready')
      run.child.kill('SIGINT')
      await run.closed
      expect(run.output()).toContain('watcher stopped')
    },
    { timeout: 30_000 },
  )
})
