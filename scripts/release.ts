import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Release of one group of packages from its tag, run by .github/workflows/release.yml:
//
//   bun scripts/release.ts check <tag>                every package of the group is at the tag's version
//   bun scripts/release.ts publish <tag> [--dry-run]  npm publish what is not on npm yet
//   bun scripts/release.ts notes <tag>                GitHub release notes from the changelogs
//
// `v<x.y.z>` is the changesets fixed group (every package but uws-server), `uws-server@<x.y.z>` is
// @miiajs/uws-server alone. `changeset publish` cannot publish one group without the other, hence this
// script. Only node:* imports: check and notes run before `bun install`.

const root = fileURLToPath(new URL('..', import.meta.url))
const packagesDir = join(root, 'packages')
const UWS = '@miiajs/uws-server'
// GitHub refuses a release body over 125 000 characters
const MAX_NOTES = 120_000

type Group = 'fixed' | 'uws-server'

interface Pkg {
  name: string
  version: string
  dir: string
  path: string
  manifest: {
    private?: boolean
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function parseTag(tag: string): { group: Group; version: string } {
  const match = /^(v|uws-server@)((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(tag)
  // A prerelease would go out under the latest dist-tag
  if (!match) fail(`Tag "${tag}" is neither v<x.y.z> nor uws-server@<x.y.z> (prereleases are not published)`)
  return { group: match[1] === 'v' ? 'fixed' : 'uws-server', version: match[2] }
}

function groupPackages(group: Group): Pkg[] {
  const pkgs: Pkg[] = []
  for (const dir of readdirSync(packagesDir).sort()) {
    const path = join(packagesDir, dir)
    const file = join(path, 'package.json')
    if (!existsSync(file)) continue
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    if (manifest.private) continue
    const inGroup = group === 'uws-server' ? manifest.name === UWS : manifest.name !== UWS
    if (!inGroup) continue
    pkgs.push({ name: manifest.name, version: manifest.version, dir, path, manifest })
  }
  if (pkgs.length === 0) fail(`No packages in the ${group} group`)
  return pkgs
}

function npm(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('npm', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (res.error) throw res.error
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

// npm view prints a JSON error to stdout under --json, E404 for a missing package or version
function isPublished(name: string, version: string): boolean {
  const res = npm(['view', `${name}@${version}`, 'version', '--json'])
  const out = res.stdout.trim()
  if (out === '' && res.status === 0) return false
  let data: unknown
  try {
    data = JSON.parse(out)
  } catch {}
  if (data === version) return true
  if ((data as { error?: { code?: string } } | undefined)?.error?.code === 'E404') return false
  fail(`npm view ${name}@${version} failed with exit code ${res.status}:\n${res.stdout}${res.stderr}`)
}

function check(tag: string): { group: Group; version: string; pkgs: Pkg[] } {
  const { group, version } = parseTag(tag)
  const pkgs = groupPackages(group)
  const wrong = pkgs.filter((pkg) => pkg.version !== version)
  if (wrong.length > 0) {
    const list = wrong.map((pkg) => `  ${pkg.name} ${pkg.version}`).join('\n')
    fail(`${tag}: ${wrong.length} of ${pkgs.length} packages of the ${group} group are not at ${version}:\n${list}`)
  }
  if (group === 'uws-server') {
    const range = pkgs[0].manifest.peerDependencies?.['@miiajs/core']
    const floor = /^>=(\d+\.\d+\.\d+) <1\.0\.0$/.exec(range ?? '')?.[1]
    if (!floor) fail(`${UWS} has the peer range "${range}" for @miiajs/core, expected ">=x.y.z <1.0.0"`)
    if (!isPublished('@miiajs/core', floor)) {
      fail(`${UWS}@${version} needs @miiajs/core@${floor}, which is not on npm: release v${floor} first`)
    }
  }
  console.log(`${tag}: ${pkgs.length} package(s) of the ${group} group at ${version}`)
  return { group, version, pkgs }
}

// Dependencies before their dependents; devDependencies do not count
function topoSort(pkgs: Pkg[]): Pkg[] {
  const byName = new Map(pkgs.map((pkg) => [pkg.name, pkg]))
  const state = new Map<string, 'visiting' | 'done'>()
  const order: Pkg[] = []
  const visit = (pkg: Pkg, path: string[]) => {
    if (state.get(pkg.name) === 'done') return
    if (state.get(pkg.name) === 'visiting') {
      fail(`Dependency cycle: ${[...path.slice(path.indexOf(pkg.name)), pkg.name].join(' -> ')}`)
    }
    state.set(pkg.name, 'visiting')
    const { dependencies, peerDependencies, optionalDependencies } = pkg.manifest
    const deps = new Set(Object.keys({ ...dependencies, ...peerDependencies, ...optionalDependencies }))
    for (const dep of [...deps].sort()) {
      const target = byName.get(dep)
      if (target) visit(target, [...path, pkg.name])
    }
    state.set(pkg.name, 'done')
    order.push(pkg)
  }
  for (const pkg of pkgs) visit(pkg, [])
  return order
}

// false when the version is already on npm
function npmPublish(pkg: Pkg, dryRun: boolean): boolean {
  // An absolute path: npm can read a bare `packages/core` as a GitHub shorthand
  const args = ['publish', pkg.path, '--access', 'public', '--tag', 'latest']
  if (dryRun) args.push('--dry-run')
  console.log(`\n$ npm ${args.join(' ')}`)
  const res = npm(args)
  process.stdout.write(res.stderr + res.stdout)
  if (res.status === 0) return true
  if (/cannot publish over the previously published version/i.test(res.stderr + res.stdout)) {
    console.log(`${pkg.name}@${pkg.version} is already published`)
    return false
  }
  fail(`npm publish of ${pkg.name}@${pkg.version} failed with exit code ${res.status}`)
}

function publish(tag: string, dryRun: boolean): void {
  const { group, version, pkgs } = check(tag)
  let pending = topoSort(pkgs).filter((pkg) => {
    const published = isPublished(pkg.name, version)
    if (published) console.log(`${pkg.name}@${version} is already published`)
    return !published
  })
  // Packing errors surface before the first package goes out
  pending = pending.filter((pkg) => npmPublish(pkg, true))
  if (pending.length === 0) {
    console.log(`\nEvery package of the ${group} group is published at ${version}`)
    return
  }
  const names = pending.map((pkg) => pkg.name).join(', ')
  if (dryRun) {
    console.log(`\nDry run, would publish in this order: ${names}`)
    return
  }
  const published = pending.filter((pkg) => npmPublish(pkg, false))
  console.log(
    `\nPublished ${published.length} package(s) at ${version}: ${published.map((pkg) => pkg.name).join(', ')}`,
  )
}

// A section with nothing but changesets' "Updated dependencies" entries says nothing new
function hasChanges(lines: string[]): boolean {
  let inDeps = false
  for (const line of lines) {
    if (line.trim() === '') continue
    if (inDeps && /^\s/.test(line)) continue
    inDeps = line.startsWith('- Updated dependencies')
    if (!inDeps && !/^#{3,6} /.test(line)) return true
  }
  return false
}

function changelogSection(file: string, version: string): string | null {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const start = lines.findIndex((line) => line.trimEnd() === `## ${version}`)
  if (start === -1) return null
  const next = lines.findIndex((line, i) => i > start && line.startsWith('## '))
  const body = lines.slice(start + 1, next === -1 ? lines.length : next)
  return hasChanges(body) ? body.join('\n').trim() : null
}

function notes(tag: string): void {
  const { group, version } = parseTag(tag)
  const sections = groupPackages(group).flatMap((pkg) => {
    const body = changelogSection(join(pkg.path, 'CHANGELOG.md'), version)
    return body ? [{ pkg, body }] : []
  })
  if (sections.length === 0) fail(`No CHANGELOG.md of the ${group} group has changes under ## ${version}`)
  let out = sections.map(({ pkg, body }) => `## ${pkg.name}\n\n${body}\n`).join('\n')
  if (out.length > MAX_NOTES) {
    const links = sections.map(
      ({ pkg }) => `- [${pkg.name}](https://github.com/miiajs/miia/blob/${tag}/packages/${pkg.dir}/CHANGELOG.md)`,
    )
    out = `The changes are too long for a release page, see the changelog of each package:\n\n${links.join('\n')}\n`
  }
  process.stdout.write(out)
}

const [command, tag, ...flags] = process.argv.slice(2)
const dryRun = flags.includes('--dry-run')
const usage = 'Usage: bun scripts/release.ts check|notes <tag>\n       bun scripts/release.ts publish <tag> [--dry-run]'
if (!tag || flags.some((flag) => flag !== '--dry-run') || (dryRun && command !== 'publish')) fail(usage)

if (command === 'check') {
  const { group } = check(tag)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `group=${group}\n`)
} else if (command === 'publish') {
  publish(tag, dryRun)
} else if (command === 'notes') {
  notes(tag)
} else {
  fail(usage)
}
