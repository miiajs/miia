# Releasing MiiaJS

All `@miiajs/*` packages and `create-miia` use fixed versioning via [Changesets](https://github.com/changesets/changesets): every published package always ships at the same version - except the experimental `@miiajs/uws-server`, which sits outside the `fixed` group and has its own version.

## Prerequisites

- npm account with publish permissions for the `@miiajs` scope and the unscoped `create-miia` package
- `npm login` performed on the machine
- `GITHUB_TOKEN` in `.env.local` at repo root (already gitignored). Required by `@changesets/changelog-github` during `changeset:version` to fetch PR and author metadata. [Create a PAT with `read:user` + `repo:status` scopes](https://github.com/settings/tokens/new?scopes=read:user,repo:status&description=miia-changesets), then:
  ```sh
  echo 'GITHUB_TOKEN=ghp_xxx' >> .env.local
  ```
  Bun auto-loads `.env.local` for every `bun run` invocation.
- Clean working tree on `main`, all CI green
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

Bump `version` in `apps/website/package.json` too (a patch is enough) and run `bun install`: the site shows the version of `@miiajs/core`, and its image is built and deployed only for a new version of the site (`apps/website/CLAUDE.md`, Docker image). The release commit carries it, and the push in step 7 deploys the site.

Expected: every `@miiajs/*` package and `create-miia` bumped to the same new version (`@miiajs/uws-server` to its own next version, or not at all), CHANGELOGs written, `.changeset/` cleaned, `apps/website/package.json` bumped by hand, root `package.json` and `examples/*/package.json` untouched.

### 3. Check generated projects

```sh
bun run cli:e2e
```

Builds and packs every package, generates projects with `miia new` outside the repo against those tarballs, installs them and runs `check`, the tests, the server with HTTP probes, `dev` and `start` up to a clean stop on Ctrl+C on Bun, Node.js and Deno, and the generated app on workerd through wrangler. Needs `bun`, `node`, `deno` and network access; takes a few minutes. `--only <scenario,...>` runs a subset, `--keep` keeps the generated projects.

### 4. Build

```sh
bun run build
```

Must succeed before publishing - `changeset publish` uploads whatever is in `dist/` for each package.

### 5. Commit

```sh
git add -A
git commit -m "chore: release"
```

### 6. Publish

```sh
bun run release
```

`changeset publish` validates `npm login` has access to the `@miiajs` scope and publishes each package with `publishConfig.access: public`. The `--no-git-tag` flag suppresses the per-package tags changesets would otherwise create - we use a single parent tag `v{version}` (Step 7) for the packages that share a version via the `fixed` group, plus `uws-server@{version}` when `@miiajs/uws-server` is released.

`create-miia` goes out through the same `changeset publish`. Its name was reserved on npm as `0.0.1` (no `bin`); the first release from the repo publishes over that reservation at the group version.

Use Step 1 (`bun run changeset:status`) as the preview - `changeset publish` has no `--dry-run` flag, so publishing is the publish.

### 7. Tag and push

Add a parent tag and push everything:

```sh
VERSION=$(node -p "require('./packages/core/package.json').version")
git tag -a "v${VERSION}" -m "Release v${VERSION}"
git push --follow-tags
```

The parent tag `v{version}` covers every `@miiajs/*` package and `create-miia` in the `fixed` group, and is used by GitHub Releases and human-friendly history navigation. It does not cover `@miiajs/uws-server`: a release in which it changed gets one more tag, `uws-server@{version}` with the version of uws-server. When uws-server is the only package released, that tag is the only one and there is no `v{version}` tag:

```sh
UWS_VERSION=$(node -p "require('./packages/uws-server/package.json').version")
git tag -a "uws-server@${UWS_VERSION}" -m "Release @miiajs/uws-server ${UWS_VERSION}"
git push --follow-tags
```

### 8. GitHub Release

Open the parent tag on GitHub and create a release:

- Title: `v{version}`
- Body: combined notes from the CHANGELOG bumps, or link to each package's `CHANGELOG.md`.

## Recovering from mistakes

- **After `changeset:version` but before commit.** Revert with `git restore . && git checkout HEAD -- .changeset/` to get the changeset files back.
- **After commit but before `git push`.** `git reset --hard HEAD~1` drops the release commit. Drop the parent tag too with `git tag -d v{version}` (and `git tag -d uws-server@{version}`) if you created it.
- **After `changeset publish` but before `git push`.** Packages are in npm already, but the repo state is out of sync. Finish the push - do not roll back, because `npm unpublish` is severely restricted.
- **After `git push`.** Live. npm allows `npm unpublish` within 72 hours only for packages with no dependents - practically unusable for a framework. Ship a patch release with the fix instead.
