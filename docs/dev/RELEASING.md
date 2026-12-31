# Releasing `@sibylline-labs/hera`

A release is a git tag on the public repository (`sibylline-labs/hera`). Pushing
`vMAJOR.MINOR.PATCH` (or `vMAJOR.MINOR.PATCH-prerelease`) runs
[`.github/workflows/release.yml`](../../.github/workflows/release.yml), which verifies
the tree, creates or updates the GitHub release, and publishes `@sibylline-labs/hera`
to npm with provenance through GitHub Actions trusted publishing (OIDC).

## 0.x stability policy

While `@sibylline-labs/hera` is on `0.x`:

- **Breaking changes come with a minor bump (`0.x.0`).** Every breaking change is
  recorded as a `changed` or `removed` entry ([changelog.d/](../../changelog.d/README.md)),
  which the release files under `### Changed` or `### Removed` in [CHANGELOG.md](../../CHANGELOG.md).
- **Bug fixes and backwards-compatible additive changes ship in patch releases
  (`0.x.y`).**
- Pre-release tags (`v0.3.0-rc.1`) publish under the npm `next` dist-tag and are marked
  pre-release on GitHub, so `latest` never resolves to one.

## Cutting a release

Cut the changelog heading first, in a change that lands before the tag, so the tagged tree
(and the `CHANGELOG.md` in the npm tarball) names its own version:

1. From a branch off `main`, run `bun scripts/changelog.ts X.Y.Z` (add `YYYY-MM-DD` to set the
   date; the default is today in UTC). It writes `## [X.Y.Z] - YYYY-MM-DD` under `## [Unreleased]`,
   files every [changelog.d/](../../changelog.d/README.md) entry under it and deletes those files.
2. Commit the result, open the pull request and merge it, then tag that commit or a later one that
   adds nothing to the release.
3. If another change merges while that pull request is open, merge `main` into the branch, then
   redo the cut so its entry is included:
   `git restore --source=origin/main CHANGELOG.md changelog.d && bun scripts/changelog.ts X.Y.Z`.

**Who, and which number.** The maintainer who pushes the tag cuts the heading; a feature change only
adds its file in `changelog.d/`. The number follows the [stability policy](#0x-stability-policy)
applied to those entries: a **Breaking** or `removed` entry takes the next minor (`0.x.0`), anything
else the next patch.

`release.yml` does not read the changelog (the GitHub release notes are generated), so nothing
fails if this step is missed. A pre-release tag gets no heading of its own.

Then, from a clean checkout of `sibylline-labs/hera` on `main`:

```bash
git tag v0.2.1 && git push origin v0.2.1
```

A tag must match `^v[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`.
The `plan` job refuses any other tag before running verification.

To publish a pre-release from a ref without pushing a tag first, or to re-run an existing
release, dispatch the workflow:

```bash
gh workflow run release.yml --repo sibylline-labs/hera --ref main -f tag=v0.3.0-rc.1 -f prerelease=true
```

Dispatching over a tag that already exists is refused unless the dispatched ref is that
tag's commit (`--ref <tag>`), so one tag can never publish two different trees.

## What `release.yml` does

1. **`plan`** runs only when the repository is public (`!github.event.repository.private`),
   validates the tag grammar and existing-tag commit binding, and resolves `prerelease`.
2. **`verify`** checks out the commit, installs Bun `1.5.0`, Node `24`, and pinned
   `ast-grep` + `gitleaks` binaries (verified by SHA-256), then runs
   `bun install --frozen-lockfile`, `bun run typecheck`, `bun run lint`, `bun run test`,
   and `gitleaks dir` over `git archive HEAD`. Any failure blocks release and publish.
3. **`pack`** installs with `--ignore-scripts`, runs `bun run build:package`, packs `dist/npm`,
   uploads the tarball as a run artifact and outputs its SHA-256. It runs no tests, so nothing
   but the build touches what ships.
4. **`publish`** is the only job with `contents: write`. It runs no repository code and
   creates or updates the GitHub release for `$TAG`.
5. **`npm`** waits on `plan`, `verify`, `pack`, and `publish`. It is the only job with
   `id-token: write`, runs on `ubuntu-latest` with Node `24` (npm `>= 11.5.1`), checks
   whether `@sibylline-labs/hera@<version>` is already on npm (making re-runs idempotent),
   downloads the tarball, refuses it unless it matches `pack`'s digest, unpacks it,
   stamps `${TAG#v}` into its `package.json` with `--no-git-tag-version --ignore-scripts --allow-same-version`,
   runs `npm publish --dry-run --ignore-scripts --tag <dist>`, and publishes with
   `npm publish --access public --ignore-scripts --tag <dist>`.

Every action in `.github/workflows/*.yml` is pinned to a 40-hex commit SHA, no job reads
any secret, and no step in `npm` checks out the repository or runs `bun`, `node`, `npx`, or npm lifecycle scripts
(`test/hygiene/workflows.test.ts`).

## The npm package

Hera has two kinds of install, and each gets its own manifest:

- **From npm:** compiled JavaScript and declarations. Node refuses to strip types under
  `node_modules`, so a package that exports `.ts` loads only in bun or a bundler.
- **From a git SHA:** the tracked tree, whose `package.json` exports `./src/**/*.ts`. No build
  runs, so there is no `prepare` script and none may be added.

`bun run build:package` (`scripts/build-package.ts`) stages the npm package in `dist/npm`: it
copies the `"files"` allow-list (`src`, `docs`, `rules`, `skills`, `LICENSE`, `README.md`,
`CHANGELOG.md`), compiles the copied `src` into `dist/` with `tsconfig.build.json`, and writes a
manifest whose `exports` name the compiled files. `src` ships too, for the source maps. A
subpath added to the root `exports` needs nothing else. The build stops if an exported type
cannot be written to a declaration (TS4023, TS4094): name and export the type.

The root manifest is `"private": true`, which only the build removes, so `npm publish` from the
repository root is refused (`EPRIVATE`; `--dry-run` does not check it). To publish by hand,
build first and publish `./dist/npm`.

- `test/hygiene/package.test.ts` builds the package, runs `npm pack --dry-run --json --ignore-scripts --offline`
  and fails if any `exports` target or required doc/rule/skill is missing, or if tests,
  workflows, lockfiles, or maintainer configs leak into the tarball.
- `.github/workflows/ci.yml`'s `npm-pack` job builds and packs the tarball on every pull
  request, dry-run publishes it under a synthetic `0.0.0-ci-dry-run` version, and runs
  `scripts/check-consumers.sh`: plain Node imports every subpath of the installed tarball
  ([where each one loads](../README.md#where-each-subpath-loads)), the consumer type fixtures
  compile against its declarations, and an install of the same commit by git SHA loads in bun.
- `package.json` keeps `repository.url` in npm's normalized form
  (`git+https://github.com/sibylline-labs/hera.git`), because npm rejects OIDC trusted
  publishing when `repository.url` disagrees with the publishing repository.

## Trusted publishing setup and verification

The `npm` job holds no `NPM_TOKEN`. It uses
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers), which exchanges the
job's GitHub OIDC token for a short-lived publish credential and attaches a SLSA
provenance attestation automatically (no `--provenance` flag needed).

One-time setup on npmjs.com:

1. **Bootstrap publish** the package once by hand (only needed to create the package
   record before configuring trusted publishing).
2. **Configure Trusted Publisher** at npmjs.com -> `@sibylline-labs/hera` -> Settings ->
   Trusted publishing -> GitHub Actions:
   - Organization / user: `sibylline-labs`
   - Repository: `hera`
   - Workflow filename: `release.yml`
   - Environment: *(empty)*
   - Allowed actions: allow `npm publish`.
3. **Validate within 48 hours:** trigger the first OIDC publish by pushing a release tag
   within two days of saving the trusted-publisher configuration.
4. **Lock down publishing access:** once the first trusted publish succeeds, set Settings
   -> Publishing access to "Require two-factor authentication and disallow tokens".

Verify a published release and its provenance attestation:

```bash
npm view @sibylline-labs/hera version
npm view @sibylline-labs/hera dist --json
```

`dist.attestations.provenance.predicateType` should report
`https://slsa.dev/provenance/v1`.
