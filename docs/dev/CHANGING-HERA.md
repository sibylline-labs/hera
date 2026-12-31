# Changing Hera

How to make one change, from the first edit to a pull request. This page is for maintainers: Hera does not take outside contributions ([CONTRIBUTING.md](../../CONTRIBUTING.md)). For a checkout that works, see [Day-1 setup](../DAY-ONE-SETUP.md#work-on-hera-itself).

## Before you edit

1. **Pick the plane.** Code that works anywhere goes in `src/core/`. Worker code goes in `src/server/`, command-line code in `src/cli/` and test helpers in `src/testing/` ([layout](LAYOUT.md)).
2. **Check that it belongs in Hera.** Hera holds plumbing that several projects need. Business rules and the message formats of one product belong in that product.
3. **Read a neighbour.** Find the closest existing module and its test, and copy their shape.

## Make the change

1. Branch from `main`.
2. Edit the source. Keep each file under 300 lines, and put small pure helpers in their own file.
3. Export anything public from the module's `index.ts`, from its plane's `index.ts`, and from `src/index.ts` if Workers use it ([adding a module or subpath](LAYOUT.md#4-adding-a-new-module-or-subpath)).
4. Add or change a test in `test/`. A test that needs the real Worker runtime goes in `test/workerd/`.
5. Update the guide that covers the feature. Every `ts` example in `docs/` is type-checked, so an example that no longer compiles fails the build. Mark a deliberate fragment ` ```ts no-check `.
6. If a user would notice, add a new file `changelog.d/<slug>.<category>.md` holding the `- ` bullet ([naming](../../changelog.d/README.md)). Do not edit [CHANGELOG.md](../../CHANGELOG.md): parallel pull requests conflict there, and the hygiene test refuses an entry under `[Unreleased]`.

## Check it

While you work, run only what your change touches:

```bash
bunx vitest run test/routes.test.ts    # one test file
bun run typecheck:docs                 # the examples in the docs
bunx vitest run test/hygiene/repo-layout.test.ts test/hygiene/public-tree.test.ts
```

Then run the three gates:

```bash
bun run typecheck
bun run lint
bun run test
```

[CONTRIBUTING.md](../../CONTRIBUTING.md) asks for all three before every commit. `bun run test` runs the whole suite and is heavy. If your machine cannot take it, run the test files you touched, and do not merge until CI has passed.

CI runs three jobs, and all must pass: `test` (every gate in `scripts/ci.ts`, including `pragma lint` over Hera itself), `secrets` (a scan for anything shaped like a credential) and `npm-pack` (builds the package and installs it the way a user does).

## What stops you, and why

| You see | Why | Do this |
|---|---|---|
| `error[hera-no-raw-effect-run]` | application code started an Effect itself, which loses the context and the error handling | return the Effect, and let a boundary run it |
| `error[hera-callback-answer-via-helper]` | code sorted a callback's answer with `Effect.isEffect` or `instanceof Promise`, which a Workers RPC promise answers wrongly on workerd only | use `isThenable`, `isEffectResult` or `liftCallbackResult` from `src/core/fn/callback-result.ts` |
| `error[hera-no-step-race]` | code raced workflow steps, or put a timeout around one, and a replay can settle that differently | race inside one step, or use the step's own `timeout` ([guide](../guides/workflows.md#race-inside-one-step)) |
| another `error[hera-…]` | a pattern in [`rules/ast-grep/`](../../rules/ast-grep/) is banned; the message says what to use | follow the message; change a rule only with its test in `rule-tests/` |
| `effect(apiStabilityLeak)` or `effect(unstableApiUsage)` | a public type exposes, or code calls, an Effect API that may change in a minor release | use a stable API; for a deliberate use, wrap it in one module, answer in Hera's own types, and name it in `allowedUnstableApis` under `overrides` for that path in [`tsconfig.effect.json`](../../tsconfig.effect.json) |
| another `effect(…)` finding | an Effect rule set to `error` or `warning` in `tsconfig.effect.json` | follow the message; for a real exception, put `// @effect-diagnostics-next-line <rule>:off` and the reason above the line |
| `effect-lint-policy: <rule>: shipped but not configured` | an `@effect/tsgo` upgrade added a rule | give it a severity in `tsconfig.effect.json`, with a reason if it is `off` |
| `(core) must not import from cli` | an import crosses planes | move the shared part to `src/core/` |
| a file over 300 lines | `repo-layout.test.ts` caps every source file | split it by responsibility |
| `docs/x.md:12 [tracker-label]` or `[internal-name]` | a published file names something private | remove the name; the reason for a change belongs in the pull request |
| a finding from `secrets` | a test value looks like a real credential | build it from parts at run time, as [`provider-tokens.ts`](../../test/fixtures/provider-tokens.ts) does |

## Change it without breaking users

- **Projects pin a version, so nothing reaches them until they upgrade.** That is when a breaking change bites, so say what to change in the changelog.
- **Adding is safe; renaming and removing are not.** While the version is `0.x`, a breaking change needs a new minor version ([stability policy](RELEASING.md#0x-stability-policy)).
- **Stored and sent data outlives a release.** Table layouts in Durable Objects, error codes, exit codes and reply formats are read by older code. Add to them; do not change their meaning.
- **Reads create nothing.** Constructing or reading a Durable Object must not write to its storage. Keep it that way.
- **Never log a rejected value or a secret.** If you add an error or a log line, name the field, not its content.

## Release

A release is a version tag on the public repository. A workflow then checks the code, builds the package and publishes it to npm. [Releasing](RELEASING.md) has the steps.
