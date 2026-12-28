# Releasing MiiaJS

All `@miiajs/*` packages and `create-miia` use fixed versioning via [Changesets](https://github.com/changesets/changesets): every published package always ships at the same version - except the experimental `@miiajs/uws-server`, which sits outside the `fixed` group and has its own version.

Packages are published from GitHub Actions. Pushing a release tag runs `.github/workflows/release.yml`: it runs CI as a gate, publishes to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC, no npm token, provenance included) and creates the GitHub Release. Versions and changelogs are still made locally with Changesets.

## Release tags

- `v{version}` publishes the `fixed` group: every `@miiajs/*` package but `@miiajs/uws-server`, plus `create-miia`. Its gate includes `cli:e2e`.
- `uws-server@{version}` publishes `@miiajs/uws-server` alone. The tag is refused until the `@miiajs/core` version its peer range starts at is on npm, so in a release of both it goes after the `v` release is green.

A tag is refused, and nothing is published, unless it points to a commit on `main` and every package of its group is at the tag's version (`bun scripts/release.ts check <tag>`). Prerelease versions are not published.

## One-time setup

### GitHub environment

Settings -> Environments -> New environment `npm`. Under "Deployment branches and tags" choose "Selected branches and tags" and add two rules of type Tag: `v*` and `uws-server@*`. With "Required reviewers" set, the publish job waits for an approval.

### npm trusted publishers

Every package gets a trusted publisher for `release.yml` in environment `npm`. Needs npm >= 11.15 and `npm login` with an account that can publish the `@miiajs` scope and `create-miia`, with 2FA on:

```sh
for p in @miiajs/auth @miiajs/cli @miiajs/config @miiajs/core create-miia @miiajs/drizzle @miiajs/jwt @miiajs/messaging @miiajs/messaging-redis @miiajs/mongoose @miiajs/multipart @miiajs/node-server @miiajs/papr @miiajs/rate-limit @miiajs/serve-static @miiajs/swagger @miiajs/testing @miiajs/uws-server; do
  npm trust github "$p" --file release.yml --repo miiajs/miia --env npm --allow-publish --yes || echo "FAILED: $p"
  sleep 2
done
```

`npm trust list <package>` shows what was saved. npm does not check the configuration when it is saved: a wrong file, repository or environment shows up at publish time as `ENEEDAUTH`. A configuration that publishes nothing within 2 days of being created expires, so set it up shortly before the first release through CI.

A new package must exist on npm before it can get a trusted publisher: publish its first version by hand (`npm publish ./packages/<dir> --access public`), then run `npm trust github` for it and add it to the list above.

## Prerequisites

- `GITHUB_TOKEN` in `.env.local` at repo root (already gitignored). Required by `@changesets/changelog-github` during `changeset:version` to fetch PR and author metadata. [Create a PAT with `read:user` + `repo:status` scopes](https://github.com/settings/tokens/new?scopes=read:user,repo:status&description=miia-changesets), then:
  ```sh
  echo 'GITHUB_TOKEN=ghp_xxx' >> .env.local
  ```
  Bun auto-loads `.env.local` for every `bun run` invocation.
- Clean working tree on `main`, pushed, CI green
- `bun install` run from repo root (lockfile in sync)

## Release workflow

Run this from a clean `main` branch with all intended changesets merged.

### 1. Preview

```sh
bun run changeset:status
```

Shows which packages would bump, to which versions, and from which changesets.

### 2. Apply changesets

```sh
bun run changeset:version
```

Bumps `version` in every `@miiajs/*` `package.json` and in `create-miia` (in `@miiajs/uws-server` only when a changeset names it), writes `CHANGELOG.md` in each package, deletes spent `.changeset/*.md` files, regenerates `bun.lock`.

Review the diff:

```sh
git diff
```

Bump `version` in `apps/website/package.json` too (a patch is enough) and run `bun install`: the site shows the version of `@miiajs/core`, and its image is built and deployed only for a new version of the site (`apps/website/CLAUDE.md`, Docker image). The release commit carries it, and the push in step 5 deploys the site.

Expected: every `@miiajs/*` package and `create-miia` bumped to the same new version (`@miiajs/uws-server` to its own next version, or not at all), CHANGELOGs written, `.changeset/` cleaned, `apps/website/package.json` bumped by hand, root `package.json` and `examples/*/package.json` untouched.

### 3. Dry run

```sh
VERSION=$(node -p "require('./packages/core/package.json').version")
bun run release "v${VERSION}" --dry-run
```

Rebuilds every package, checks the versions against the tag, then runs `npm publish --dry-run` for each package of the group that is not on npm yet, in the order the release publishes them (dependencies first). Nothing is uploaded. For uws-server it is `bun run release "uws-server@${UWS_VERSION}" --dry-run`, which fails while the `@miiajs/core` version it needs is not on npm yet.

`bun run cli:e2e` (`packages/cli/e2e/`) runs again in the gate of a `v` tag. Running it here catches a failure before the tag is pushed; it needs `bun`, `node`, `deno` and network access and takes a few minutes.

### 4. Commit

```sh
git add -A
git commit -m "chore: release"
```

### 5. Tag and push

```sh
VERSION=$(node -p "require('./packages/core/package.json').version")
git tag -a "v${VERSION}" -m "Release v${VERSION}"
git push --follow-tags
```

The push of `main` runs CI and deploys the site; the tag runs the Release workflow.

### 6. Watch the release

Actions -> Release, jobs in order:

- `check`: the tag is on `main` and the versions match.
- `ci`: `.github/workflows/ci.yml` (format, typecheck, the tests with Postgres and Redis, node-server and uws-server on Node 22.12 / 24 / 26, `cli:e2e` for a `v` tag).
- `publish`: environment `npm`, `bun run release <tag>`. Packages already on npm are skipped, so the job can be re-run.
- `github-release`: a release named after the tag, with the CHANGELOG section of each package that changed (links to the CHANGELOG files when that is too long). The `v` release is marked latest, a `uws-server@` release is not.

### 7. uws-server

When `@miiajs/uws-server` is released too, tag it once the `v` release is green (when it is the only package released, this is the only tag):

```sh
UWS_VERSION=$(node -p "require('./packages/uws-server/package.json').version")
git tag -a "uws-server@${UWS_VERSION}" -m "Release @miiajs/uws-server ${UWS_VERSION}"
git push origin "uws-server@${UWS_VERSION}"
```

Its gate runs CI without `cli:e2e`.

## Recovering from mistakes

- **After `changeset:version` but before commit.** Revert with `git restore . && git checkout HEAD -- .changeset/` to get the changeset files back.
- **After commit but before `git push`.** `git reset --hard HEAD~1` drops the release commit. Drop the tag too with `git tag -d v{version}` (and `git tag -d uws-server@{version}`) if you created it.
- **`check` or `ci` failed.** Nothing is on npm. Fix on `main`, then move the tag to the fixed commit: `git tag -d v{version}`, `git push origin :refs/tags/v{version}`, tag and push again. The site is already deployed with the new version until then.
- **`publish` failed halfway.** Re-run the failed jobs: packages already on npm are skipped. `ENEEDAUTH` means the trusted publisher of that package does not match `release.yml`, the repository or the environment, or it expired: check it with `npm trust list`, remove it with `npm trust revoke` and create it again.
- **`github-release` failed.** Re-run the job; a release that exists is left as it is.
- **After publish.** Live. npm allows `npm unpublish` within 72 hours only for packages with no dependents - practically unusable for a framework. Ship a patch release with the fix instead.
