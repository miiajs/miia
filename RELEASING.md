# Releasing MiiaJS

Versions and changelogs are made locally with [Changesets](https://github.com/changesets/changesets). Pushing a release tag runs `.github/workflows/release.yml`: CI as a gate, `npm publish` through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no npm token), the GitHub Release.

| Tag | Publishes |
|---|---|
| `v{version}` | the `fixed` group, always at one version: every `@miiajs/*` package but `@miiajs/uws-server`, plus `create-miia` |
| `uws-server@{version}` | `@miiajs/uws-server` alone; it is experimental and has its own version |

A tag has to point to a commit on `main`, with every package of its group at the tag's version. Prereleases are not published.

## Release

Start from a clean, pushed `main` with CI green. `changeset:version` needs `GITHUB_TOKEN` in `.env.local` (see Setup).

### 1. Versions and changelogs

```sh
bun run changeset:status     # preview: what bumps, and to which version
bun run changeset:version
```

Then bump `version` in `apps/website/package.json` by hand (a patch is enough) - the site is deployed only when it changes - and sync the lockfile:

```sh
bun install
```

Expected in `git diff`: the `fixed` group at one new version, `@miiajs/uws-server` at its own or untouched, a changelog section in each package, no changesets left, the site bumped.

### 2. Dry run

```sh
VERSION=$(node -p "require('./packages/core/package.json').version")
bun run release "v${VERSION}" --dry-run
```

Builds the packages and runs `npm publish --dry-run` for each one that is not on npm yet, dependencies first. `bun run cli:e2e` is part of the gate of a `v` tag; run it here to catch a failure before the tag.

### 3. Commit, tag, push

```sh
git add -A
git commit -m "chore: release ${VERSION}"
git tag -a "v${VERSION}" -m "Release v${VERSION}"
git push --follow-tags
```

The push of `main` deploys the site, the tag starts the release.

### 4. Approve

Actions -> Release: once `check` and `ci` are green, `publish` waits for **Review deployments** -> `npm` -> **Approve and deploy**. This is the last point where the release can be stopped.

### 5. uws-server

Only when its version changed, and after the `v` release is green: the tag is refused until the `@miiajs/core` version it needs is on npm.

```sh
UWS_VERSION=$(node -p "require('./packages/uws-server/package.json').version")
git tag -a "uws-server@${UWS_VERSION}" -m "Release @miiajs/uws-server ${UWS_VERSION}"
git push origin "uws-server@${UWS_VERSION}"
```

Approve it the same way.

## When something fails

- **Before the push.** `git restore . && git checkout HEAD -- .changeset/` undoes `changeset:version`; `git reset --hard HEAD~1` and `git tag -d v{version}` undo the commit and the tag.
- **`check` or `ci`.** Nothing is on npm. Fix on `main` and move the tag: `git tag -d v{version}`, `git push origin :refs/tags/v{version}`, tag and push again. A `uws-server@` tag pushed too early needs no new tag: re-run its failed jobs after the `v` release.
- **`publish`.** Re-run the failed jobs: packages already on npm are skipped. `ENEEDAUTH` means the package has no trusted publisher, or one that does not match (see Setup).
- **`github-release`.** Re-run the job.
- **After publish.** A version on npm is final. Ship a patch release with the fix.

## Setup

Done once; needed again for a new package or a new machine.

**`GITHUB_TOKEN`** lets `changeset:version` fetch PR and author metadata. [Create a PAT with `read:user` + `repo:status` scopes](https://github.com/settings/tokens/new?scopes=read:user,repo:status&description=miia-changesets) and put it in `.env.local` at the repo root (gitignored):

```sh
echo 'GITHUB_TOKEN=ghp_xxx' >> .env.local
```

**GitHub environment** `npm` (Settings -> Environments): deployment rules of type Tag for `v*` and `uws-server@*`, and a required reviewer.

**npm trusted publisher**, one per package. Needs npm >= 11.15 and `npm login` with 2FA:

```sh
npm trust github <package> --file release.yml --repo miiajs/miia --env npm --allow-publish
npm trust list <package>
```

npm does not check the values when it saves them, and a trusted publisher that has not published anything within 2 days expires. A new package has to be on npm first: publish its first version by hand with `npm publish ./packages/<dir> --access public`.
