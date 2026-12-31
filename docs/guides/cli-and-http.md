# CLI Runtime, Process Runner, Atomic Filesystem & HTTP (`HeraCli`, `HeraHttp`)

Standalone CLI binaries (such as `eris`) import CLI host capabilities from `@sibylline-labs/hera/cli` (`src/cli/`) and share the runtime-agnostic HTTP client from `@sibylline-labs/hera/http` (`src/core/http/`).

`@sibylline-labs/hera/cli` contains zero `cloudflare:workers` imports so `bun build --compile` produces self-contained native executables. Its only hard dependency is `effect`: the agent plane's packages (`agents`, `@earendil-works/*`) are optional peers that a CLI never installs ([agent guide](agent.md) for the consumers that do).

A CLI that needs one module imports its subpath instead of the barrel: `@sibylline-labs/hera/cli/errors` (`ErisError`, `failureLines`, `scrubFreeText`), `/cli/manifest` (the pure verb declarations, help and completion), `/cli/fs` (`DirLock`, `AtomicPairWriter`, `writeFileAtomic`, `swapDirAtomic`), `/cli/process` (`Runner`), `/cli/pool` (`runPool`, which loads no `effect`) and `/cli/runtime` (`HeraCli.verb`'s building blocks, `forEachBounded`). The barrel also re-exports the core planes, so it loads more at start-up.

`scrubFreeText` covers the same 13 credential classes as eris's outbound scan (`REDACTION_CLASSES`: `pem`, `jwt`, `sib-token`, `sibdc-code`, `aws-key`, `github-token`, `slack-token`, `google-api-key`, `sk-key`, `auth-header`, `gcp-private-key`, `conn-string`, `assignment`). Scrubbing its output again changes nothing.

When a redacted run ends on a header or a governed name (`<token>API_TOKEN=…`, `Authorization: Bearer Authorization: Basic …`), the value after it is redacted with it, so a diagnostic can lose that name and the word that follows. A URL with a password is redacted whole, path included. `postgres`, `mysql`, `mongodb`, `redis` and `amqp` URLs keep their scheme, user and host, unless text is glued before the scheme or the password holds a `NAME=`.

Names that hold `auth`, `session`, `seed` or `cookie` are also English words. One spelled as a key (`SESSION`, `x-session`, `auth_header`: a `_`, a digit, an inner `-` or all upper case) redacts any value of 4 or more characters. One that reads as a word (`authorized: /pls`, `session: filing …`) redacts only a quoted value, or a bare one that looks like a secret: 16 or more characters, or 8 or more with a digit. `author` and `authority` are not governed. An unquoted recovery phrase of 12 to 24 words after a `mnemonic` or `seed` name goes whole.

A documentation placeholder after a name, `x-api-key:` or a known auth scheme (`Authorization: Bearer <token>`) is kept, so a fix hint such as `eris config set dev STRIPE_API_KEY=<value>` prints as written. A placeholder is one to six words of letters in angle brackets, joined by a space or `_`, `.`, `|`, `-`, each word at most 20 letters. Anything else in brackets (`<hunter2>`) is treated as a value and redacted, and so is a placeholder with text glued after it.

A scope literal is kept too, so `a secret:read root must be execute-only` prints as written. It is a name, a colon with nothing between, then one to four generic verbs (`read`, `write`, `list`, `delete`, `manage`, `execute` and a few more, lowercase) joined by `:`, with at most closing punctuation after. Any other word, a digit, a symbol, a space after the colon, an `=` or a tail glued to the verb (`secret:read1`, `secret: read`, `secret=read`) is a value and is redacted.

Hera does not know the tokens your CLI mints. Register their shape once at start-up, before any error can be built:

```ts
import { registerTokenPrefixes } from "@sibylline-labs/hera/cli/errors";

// acme_<26-character org id>_<43-character secret>: 70 characters after the prefix.
registerTokenPrefixes([{ prefix: "acme_", length: 70 }]);
```

Every later scrub in the process prints such a token as `<redacted:custom-token>` and reports `custom-token` in `redactions` (`ScrubClass`): in `ErisError`, the failure block, `Runner`'s spawn errors and authority refusals. `length` is the number of `[A-Za-z0-9_-]` characters every issued token has after the prefix (the shortest, if they vary), from 16 to 512; a shorter run is not matched, so `acme_service_token=...` is still read as a setting and its value redacted. A longer setting name that starts with the prefix is redacted as a token, and a value set on it with `=` is redacted too; text after a `:` is kept, so `<token>: not found` still reads. `prefix` is 3 to 32 characters and ends in `_` or `-`. A malformed entry throws a `TypeError` and the call registers nothing. Registration only adds: the built-in classes run first, so a token inside `API_TOKEN=...` or a `Bearer` header still prints under their marker, and there is no way to remove a rule.

---

## 1. Typed CLI Verbs & Failure Blocks (`@sibylline-labs/hera/cli`)

`HeraCli.verb` wraps a CLI subcommand with:
- Value-stripping `HeraSchema` argument decoding (automatically mapping schema failures to `ErisError.usage` with exit code `2`).
- Ambient `HeraCliCtx` (`cwd`, `env`, `stdout`, `stderr`, `isJson`, `clock`, `logger`, `erisHome`, `docsBase`, `docsPath`) and `Runner.live`.
- Deterministic exit code mapping (`0` success, `1` operational, `2` usage, `3` precondition, `124` timeout) and a stderr failure block with automatic credential scrubbing (`scrubFreeText`): `ERROR <what>`, `slug: <slug>`, one `fix: <line>` row per non-blank line of `fix` (none when `fix` is absent or blank), and two `docs:` lines.

`HeraCli.verb` is overloaded. With `handler` (and `args`, a schema) it builds a verb you can call, as in the examples of this section. With `load` (and `summary`, `flags`) it declares a lazy verb for a manifest that `HeraCli.program` runs, as in the plugin example further down; that value is a declaration, not a function.

**Eris conventions are the defaults, on purpose.** The CLI plane grew out of [eris](https://github.com/sibylline-labs/eris), its first consumer, and keeps eris's names: the error type is `ErisError`, the home directory resolves from `erisHome`, then `ERIS_HOME`, then `~/.eris`, the lock directory is `.eris-lock`, the staging prefix is `.eris-pull.`, a failure with no `fix` prints no `fix:` line, `docsBase` defaults to eris's public docs (`DEFAULT_ERIS_DOCS_BASE`), and an error with no `docs` links `docs/ERRORS.md#<slug>` (`DEFAULT_ERROR_DOCS_PATH`). Another CLI passes its own `erisHome` and sets `fix` on every error it raises. It names its docs once with `docs: { base, path }` on `HeraCli.verb`, which covers the errors the verb builds itself; a per-run `docsBase` or `docsPath` in `HeraCliCtxInput` wins over it.

The handler's error channel is `ErisError`. Build one with `ErisError.operational`, `usage`, `precondition`, or `timeout` (each takes a slug and `{ what, fix?, docs? }`), or map an HTTP failure with `ErisError.fromHttpError`. A verb called with raw args resolves to its exit code.

When a handler requires any Effect service beyond the ambient CLI services (`HeraCliCtx | Runner | HeraLoggerService`), `layer` (`Layer<Exclude<R, HeraCliCtx | Runner | HeraLoggerService>, ErisError, never>`) is required at compile time — omitting `layer` or passing a partial layer fails `tsc`. Verbs that use only ambient services omit `layer` (or pass an optional ambient override layer in tests).

```ts
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { EnvName, ErisError, HeraCli, fn } from "@sibylline-labs/hera/cli";

class DeployTarget extends Context.Service<DeployTarget, { readonly endpoint: string }>()(
  "example/DeployTarget",
) {}

export const verifyVerb = HeraCli.verb({
  name: "eris verify",
  slug: "verify-usage",
  args: Schema.Struct({
    env: EnvName,
  }),
  layer: Layer.succeed(DeployTarget, { endpoint: "https://api.example.test" }),
  handler: (args, ctx) =>
    fn("VerifyCli.verify")(function* () {
      const target = yield* DeployTarget;
      if (args.env === "prod" && !ctx.env.ERIS_TOKEN) {
        return yield* ErisError.precondition("missing-eris-token", {
          what: "eris verify: missing ERIS_TOKEN for prod environment",
          fix: "eris auth login",
        });
      }
      ctx.stdout(`Verified ${args.env} against ${target.endpoint}\n`);
    })(),
});
```

### Authority-Guarded Verbs (`authority`)

A verb that performs a privileged act declares `authority`. Hera then asks the `HeraAuthorityVerifier` port (`@sibylline-labs/hera/authority`) before the handler runs, and the handler receives a third parameter, `HeraAuthorityCtx<V>`, typed by the declared verb.

- `verb`: the authority verb, by convention `"domain:action"`. Hera does not parse it; the verifier does.
- `credential(args, ctx)`: the caller's bearer, from a flag or an env value. It is wrapped in `Redacted` and never rendered. `undefined` or empty exits `3` with slug `authority-credential-missing`, and the verifier is not called.
- `params(args)` (optional): string params the verifier matches against the grant.
- `verifier`: a `Layer<HeraAuthorityVerifier, ErisError>`, provided only to the one `verify` call. A product package implements it over its own service; tests pass `HeraTest.authority(spec).layer`.

The verifier answers a `HeraAuthorityGrant` (`{ id, attributes? }`) or fails. A `HeraAuthorityRefusal` (build one with `refuseAuthority(slug, { what, fix? })`) exits `3` with the verifier's code as the failure-block `slug:`. A transport failure (`HeraHttpError`, `RateLimitedError`) maps through `ErisError.fromHttpError` (`1`, or `124` on timeout). On every failure path the handler never runs. Text the verifier builds (a refusal's `what` / `fix` / code, a transport URL) is printed with the exact credential replaced by `[REDACTED]` (a code that contains it becomes `authority-refused`), and the error carries no `cause`.

```ts
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { type ErisError, type HeraAuthorityVerifier, HeraCli, fn } from "@sibylline-labs/hera/cli";

export const skipVerb = (verifier: Layer.Layer<HeraAuthorityVerifier, ErisError>) =>
  HeraCli.verb({
    name: "tool gate skip",
    args: Schema.Struct({ gate: Schema.String, grant: Schema.optional(Schema.String) }),
    authority: {
      verb: "gate:skip",
      credential: (args, ctx) => args.grant ?? ctx.env.TOOL_GRANT,
      params: (args) => ({ gate: args.gate }),
      verifier,
    },
    handler: (args, ctx, authority) =>
      fn("GateCli.skip")(function* () {
        // authority: HeraAuthorityCtx<"gate:skip">; authority.credential stays Redacted
        ctx.stdout(`skipped ${args.gate} (grant ${authority.grant.id})\n`);
      })(),
  });
```

A verb without `authority` keeps a two-parameter handler: a handler that asks for the ctx there does not compile, nor does a handler typed for another verb. The ctx carries a private brand, and no barrel exports its constructor, so an object literal cannot stand in for a grant.

---

### Declaring a CLI Once (`HeraCli.program`)

A binary with many verbs declares each one once. A verb's spec holds its summary, its flags (each with a summary, and optionally an alias, `repeatable`, `choices`, `maxLength` and `completeValue`), its positional operands, whether it accepts `--output json`, and a `load` thunk that resolves to its handler. Everything else derives from that spec:

- **Routing.** Leading words walk the group tree. A bare group, or `--help` / `-h` anywhere before `--`, prints help and exits `0`. A word no group holds exits `2` with slug `<group>-unknown-command`.
- **Strict argv.** `--flag value` or `--flag=value` for a value flag, `--flag` for a boolean, `-x` (or `-x=value`) for an alias, and `--` ends the flags. A repeatable flag collects its values in order, `-` alone and negative numbers are operands, and a dash-led value has to be joined (`--name=-x`). An unknown flag, a missing value, a duplicate flag, a boolean given `=x`, a missing required flag or operand, and an extra operand each exit `2` with a slug derived from the path's first word (`yak-unknown-flag`, `yak-flag-missing-value`, …), or from the verb's `slugPrefix`; rejected `--flag=value` and `-x=value` tokens omit `=value` from the diagnostic.
- **Decoding.** The tokenized line decodes against an Effect Schema derived from the same flag data (`maxLength`, `choices`, `int` included). A failure exits `2` with `<prefix>-invalid-args`.
- **Help.** Prose `--help`, and `--help --output json` as an `eris-help/1` document whose every flag carries its declared summary. `docs` prints every path's help (`--json` prints the documents).
- **Completion.** `completion bash` and `completion zsh` emit a deterministic script (bash 3.2 clean). A value or operand completes from its literal words, `@file`, or a `HeraCliCompletionDomain` shell helper `__<prog>_dom_<name>`, which composition checks.

The declarations live in `@sibylline-labs/hera/cli/manifest`, which imports only its own siblings: no handler, no `effect`. A binary's entry calls `runPure` first and imports the runtime only when a plugin verb runs, so `--help` and `completion` stay inside the cold-start budget (a spawned `completion bash` measures about 13 ms locally):

```ts no-check
// bin/tool.ts
import { runPure } from "@sibylline-labs/hera/cli/manifest";
import { program } from "./manifest.js";

const argv = process.argv.slice(2);
const outcome = runPure(program, argv, { stdout: (t) => void process.stdout.write(t), env: process.env });
if (outcome._tag === "Done") process.exit(0);
const { runProgram } = await import("@sibylline-labs/hera/cli/runtime");
process.exit(await runProgram(program, argv));
```

In the manifest module, keep a verb's args in their own `defineArgs` value: the verb spreads it, and the handler module types against it, so neither restates the other. `load` is normally `() => import("./issue.js").then((m) => m.issueHandler)`. A plugin may extend another plugin's verb: its flags join the target's help, help-json and completion, and its hooks receive only its own decoded flags. The base handler passes the value an extension may change through a typed hook point. With nothing registered the value comes back unchanged.

```ts
import * as Effect from "effect/Effect";
import { ErisError, HeraCli, fn } from "@sibylline-labs/hera/cli";

interface Submission {
  readonly summary: string;
  readonly project?: string;
}
const submission = HeraCli.hookPoint<Submission>("yak.submission");

const issueArgs = HeraCli.args({
  flags: {
    summary: HeraCli.flag.string({ summary: "One-line title", required: true }),
    repo: HeraCli.flag.string({ summary: "A repository it concerns", repeatable: true }),
    noRedact: HeraCli.flag.boolean({ summary: "Skip the redaction scan", alias: "-n" }),
  },
});
const projectArgs = HeraCli.args({
  flags: { project: HeraCli.flag.string({ summary: "Linear project to file into", maxLength: 200 }) },
});

// Handler module: typed by issueArgs, reached only through `load`.
const issueHandler = HeraCli.handler(issueArgs, (args, ctx) =>
  fn("YakCli.issue")(function* () {
    const body = yield* HeraCli.hook(submission, { summary: args.summary });
    ctx.stdout(`${JSON.stringify(body)}\n`);
  })(),
);

// Extension module: adds `project` to the submission.
const projectHooks = HeraCli.extensionHooks(projectArgs, [
  HeraCli.on(submission, (body, args) =>
    args.project === undefined
      ? Effect.succeed(body)
      : args.project.trim().length === 0
        ? Effect.fail(ErisError.usage("yak-project-empty", { what: "--project must not be empty" }))
        : Effect.succeed({ ...body, project: args.project.trim() }),
  ),
]);

export const cli = HeraCli.program(
  HeraCli.compose({
    name: "tool",
    version: "1.0.0",
    plugins: [
      HeraCli.plugin({
        name: "yak",
        commands: {
          yak: HeraCli.group({
            summary: "File harness feedback",
            commands: {
              issue: HeraCli.verb({
                summary: "File an issue",
                ...issueArgs,
                json: true,
                load: async () => issueHandler,
              }),
            },
          }),
        },
      }),
      HeraCli.plugin({
        name: "yak-project",
        commands: {},
        extends: {
          "yak issue": HeraCli.extension({ flags: projectArgs.flags, load: async () => projectHooks }),
        },
      }),
    ],
  }),
);
// await cli.run(["yak", "issue", "--summary", "x", "--project", "Hera"]) → 0
```

`HeraCli.handler(args, run, { layer })` provides a lazy verb's extra Effect services (with the same compile-time requirement as `HeraCli.verb` whenever `run` needs a service outside `HeraCliCtx | Runner | HeraLoggerService`), and `HeraCli.handler(args, { authority, layer?, run })` guards a lazy verb the way `authority` guards an eager one: the verifier runs after decoding and before the handler, which receives the grant. Composition throws `HeraCliManifestError` at build time for a duplicate path or plugin, a reserved flag (`--help`, `--output`, `--json`, `--version`), a non-camelCase flag key (a key's flag name is its kebab form: `noRedact` is `--no-redact`), a misplaced rest operand, an unsafe completion word, or an extension of a verb that does not exist. Never patch a global to change what a verb sends: `hera-no-global-fetch-mutation` refuses any assignment to `globalThis.fetch`.

## 2. Subprocess Supervision & Process Tree Termination (`HeraCli.Runner`)

`HeraCli.Runner` (`Runner`) executes child processes from a `cmd` plus an `args` array (no shell), with a child environment built by `buildChildEnv`, captured `stdout` / `stderr`, and full descendant process-tree termination on timeout or fiber interrupt (`SIGTERM` -> grace period -> `SIGKILL` across a dedicated POSIX process group plus `psSnapshot` / `signalTree`, polling until all target process groups and tracked PIDs are reaped from the OS process table before resolving). `runner.run(spec)` takes `{ cmd, args?, cwd?, env?, stdin?, timeoutMs?, killGraceMs?, streamStdout?, streamStderr? }` and returns an `Effect` of `{ exitCode, signal?, stdout, stderr, timedOut, ... }`. A command that signal `n` ended resolves with `exitCode: 128 + n` and the signal's name, so a SIGKILL reads as `137` and `"SIGKILL"`. A timed-out command resolves with `timedOut: true` and `exitCode: 124`, and no `signal`. Neither fails the Effect.

```ts
import { HeraCli, fn } from "@sibylline-labs/hera/cli";

export const runGitCheck = fn("Git.check")(function* () {
  const runner = yield* HeraCli.Runner;
  const res = yield* runner.run({
    cmd: "git",
    args: ["status", "--porcelain"],
    timeoutMs: 5_000,
  });
  return res.stdout.trim();
});
```

`Runner` has two more modes, for the children `run` cannot serve. Both take `{ cmd, args?, cwd?, env? }`, build the child's environment with `buildChildEnv` as `run` does, and fail with `runner-spawn-failed` when the command cannot be started.

| Mode | Child's stdio | Waits | Deadline and teardown | Answers |
|---|---|---|---|---|
| `run` | piped and captured | yes | `timeoutMs`; the whole tree is stopped on timeout, interrupt or a signal to the CLI | `{ exitCode, signal?, stdout, stderr, timedOut, ... }` |
| `spawnDetached` | none | no | none: the child outlives the CLI | `{ pid }` |
| `runInteractive` | the CLI's own | yes | no deadline; stopped on interrupt or a signal to the CLI | `{ exitCode, signal? }` |

### Leaving a child running (`runner.spawnDetached`)

`spawnDetached` starts a child in its own process group and returns once it has started. The CLI exits without waiting for it, and a caller that captures the CLI's output is not held up, because the child has none of its pipes. Nothing in the CLI signals the child afterwards, so give it its own deadline, and a lock (`HeraCli.withDirLock`) if only one should run.

```ts
import { HeraCli, fn } from "@sibylline-labs/hera/cli";

export const warmCache = fn("Cache.warm")(function* () {
  const runner = yield* HeraCli.Runner;
  yield* runner.spawnDetached({ cmd: "mytool", args: ["cache", "rebuild"] });
});
```

### Handing the child the terminal (`runner.runInteractive`)

`runInteractive` runs a login prompt, an editor or a TUI on the CLI's own stdin, stdout and stderr, and answers its exit status. A child ended by signal `n` answers `exitCode: 128 + n` and the signal's name.

```ts
import { HeraCli, fn } from "@sibylline-labs/hera/cli";

export const login = fn("Auth.login")(function* () {
  const runner = yield* HeraCli.Runner;
  const { exitCode } = yield* runner.runInteractive({ cmd: "gcloud", args: ["auth", "login"] });
  return exitCode === 0;
});
```

The CLI gets the terminal back however the child ends: the modes it had before (a child killed in raw mode leaves echo off) and the foreground.

- **Ctrl-C and Ctrl-\\** go to the child, from the terminal itself. The CLI keeps running and answers the child's exit status, so check for `signal: "SIGINT"` if Ctrl-C should end the CLI too. This holds when the CLI sees the child exit before its own signal: `runInteractive` returns 100 ms after the child ends, and a Ctrl-C after it returns is the CLI's, including one still pending as it returns ([late signals](#a-signal-that-arrives-late)). While a `writePair`, `stagePair` or `swapDirAtomic` stage is live, either key removes the stage and ends the CLI.
- **SIGTERM or SIGHUP sent to the CLI** stops the child and its descendants (`SIGTERM`, then `SIGKILL` after `killGraceMs`, default 2 s), restores the terminal, and then ends the CLI by the same signal, unless the CLI has its own listener for it. Interrupting the fiber stops the child the same way. A signal that the CLI's own listener handles leaves supervised children covered for the next one.
- **`process.exit` while the child runs** sends it `SIGTERM`.

A mode the child sets on purpose, such as `stty -echo`, is undone too. Taking the foreground back from a job-control shell that was killed needs `perl` on the machine. Run one interactive child at a time.

#### Learning the child's pid while it runs (`onStart`)

`runInteractive` answers only once the child has ended. A CLI that records the child, so that a later command can find and end a build the CLI left behind, needs the pid sooner: `onStart(pid)` is called once, right after the child has started and before it ends, with or without `ownGroup` (under `ownGroup` the pid is the group leader's, which `process.kill(-pid)` signals as a group).

```ts
import { writeFileSync } from "node:fs";
import { HeraCli, fn } from "@sibylline-labs/hera/cli";

export const build = fn("Build.run")(function* () {
  const runner = yield* HeraCli.Runner;
  const { exitCode } = yield* runner.runInteractive({
    cmd: "make",
    args: ["all"],
    ownGroup: true,
    onStart: (pid) => writeFileSync(".build.json", JSON.stringify({ pid })),
  });
  return exitCode;
});
```

- **Never called** for a command that cannot be started: that run fails with `runner-spawn-failed`, as before.
- **A callback that throws ends the run.** The child and its descendants are stopped, the terminal is restored, and the run fails with `runner-spawn-failed` whose `what` says the callback threw. The thrown error is not carried, as its message may name a path or a secret. This is the right answer for a record that must exist while the child runs: a failed write leaves no child behind.
- **Keep it short and synchronous.** It runs before the CLI looks at the child again, and a returned promise is not awaited.

#### Wrapping a build or a test run (`ownGroup`)

A CLI that wraps a user's own command wants everything that command started to end with it. By default the child shares the CLI's process group, and a descendant whose own parent has exited is out of reach. `ownGroup: true` starts the child in a session and process group of its own, and stopping it ends the whole group.

```ts
import { HeraCli, fn } from "@sibylline-labs/hera/cli";

export const build = fn("Build.run")(function* () {
  const runner = yield* HeraCli.Runner;
  const { exitCode } = yield* runner.runInteractive({
    cmd: "make",
    args: ["all"],
    ownGroup: true,
  });
  return exitCode;
});
```

- **Same stdio.** The child still reads and writes the CLI's stdin, stdout and stderr, whether that is a terminal or a pipe.
- **Ctrl-C and Ctrl-\\** reach only the CLI, which passes them on to the group. The CLI keeps running and answers the child's exit status. One that arrives after the child ended is the CLI's, and there is no 100 ms wait.
- **Leave it off for a login, an editor or a TUI.** The child cannot open `/dev/tty`, where `ssh` and `sudo` ask for a password, and Ctrl-Z and window-size changes do not reach it.
- **A child that exits by itself** leaves its background processes running.
- On Windows the option does nothing.

A verb's `run()`, and `HeraCli.program(...).run(argv)`, answer only the CLI's own codes (0 to 3, and 124). To exit with the wrapped command's code, keep it and set `process.exitCode` after the run:

```ts
import { HeraCli, fn } from "@sibylline-labs/hera/cli";

let wrapped = 0;

const buildVerb = HeraCli.verb({
  name: "tool build",
  handler: () =>
    fn("Tool.build")(function* () {
      const runner = yield* HeraCli.Runner;
      const child = yield* runner.runInteractive({ cmd: "make", args: ["all"], ownGroup: true });
      wrapped = child.exitCode;
    })(),
});

process.exitCode = (await buildVerb.run()) || wrapped;
```

A test provides `HeraTest.runner()` instead of starting processes: see [testing](testing.md#6-faking-the-process-runner-heratestrunner).

---

## 3. Atomic File Writes & Directory Locks (`writeFileAtomic`, `AtomicPairWriter`, `swapDirAtomic`, `DirLock`)

A mid-write crash, a signal or a concurrent CLI invocation must never leave a half-written file or a readable secret:

- **`HeraCli.writeFileAtomic(file, data, opts?)`**: Replaces one file atomically. It writes a crypto-random sibling temp (`.<name>.<12 hex>.tmp`, opened `wx`), fsyncs it, gives it its final mode and renames it over the target. `mode` is `"preserve"` by default (the existing target's mode, or the umask default for a new file) or an explicit number such as `0o600`. `mkdir: true` (or `{ mode }`) creates the parent first, and `encoding` applies to string data. On any thrown step the temp is removed, the target is untouched and the original error is rethrown. The call is synchronous, so only SIGKILL can leave a temp behind.
- **`HeraCli.writePair(dir, env, secret, opts?, devVars?)` / `HeraCli.stagePair(dir, opts?)` (`AtomicPairWriter`)**: Writes `.env`, `.secret.env` and, when bytes are given, `.dev.vars` as one set: either every new file lands, or the previous set stays byte-identical (bytes, mode, mtime). Files are staged in `<dir>/.eris-pull.XXXXXX/` under their final basenames, so a stage left by SIGKILL is hidden by the bare `.env` / `.secret.env` / `.dev.vars` patterns a `.gitignore` already carries. `.env` gets the umask default and the secret files `0600`. The existing set is snapshotted into the stage's `prev/` and the renames run synchronously; a failed rename rolls the earlier ones back. The result is `{ ok: true, envPath, secretPath, devVarsPath? }` or `{ ok: false, message, critical, stage? }`; `critical` means a rollback failed and the stage was kept so the operator can recover from `prev/`. SIGINT, SIGQUIT (Ctrl-\\), SIGTERM and SIGHUP remove the stage and still end the process by the signal. A signal sent during the synchronous rename set does not stop it: the set is written, then the process ends by the signal ([late signals](#a-signal-that-arrives-late)). `stagePair` creates the stage first and returns `{ commit, discard }`, so a caller can fetch the contents after the stage exists. `opts.faults` fails a named step (tests only). `HeraCli.writePairEffect({ dir, env, secret, devVars?, options? })` (also `AtomicPairWriter.write`) is the Effect form; it fails with an `ErisError` whose slug is `pair-writer-failed`, or `pair-writer-rollback-failed` for a critical result.
- **`HeraCli.swapDirAtomic({ target, files, verify })`**: Replaces a whole directory as one unit; see [below](#replacing-a-directory-swapdiratomic).
- **`HeraCli.withDirLock` (`DirLock`)**: Takes `<dir>/.eris-lock`, a directory holding a `pid` file, and releases it when the wrapped Effect succeeds, fails, or is interrupted. A lock is reclaimed when its holder PID is dead (`isPidAlive`), fails an optional `isHolderLive?: (pid: number) => boolean` predicate on `DirLockOptions` (so a crashed daemon whose PID was recycled by the OS to an unrelated live process is treated as stale even under a large `maxAgeMs`; throwing from `isHolderLive` propagates without breaking the lock), or the lock is older than `maxAgeMs` (default 30 s). Breaking a stale lock and releasing one remove the lock only while it is still the lock observed (same directory inode, same `pid`): every removal runs under a sibling `<lock>.break` mutex, re-checks that identity before moving the directory aside, and re-reads both the moved directory's inode and `pid` file afterwards (restoring the directory on any mismatch), so a contender acting on an old observation never removes another holder's lock, and a release never removes a lock taken since. A `.break` mutex left by a process that died inside it is cleared by the next remover. Contention fails with an `ErisError` whose slug is `lock-held`.
- **`forEachBounded` deadlines**: `deadlineMs` and `defaultDeadlineMs` are milliseconds; `deadlineEnvVar` names an env var read as integer seconds, as eris's `ERIS_BATCH_TIMEOUT` is (`60` is 60 000 ms). An unset, non-integer, zero or negative value falls back to the default (60 s).

#### A pool on the start-up path (`runPool`)

`forEachBounded` is an Effect, so importing it loads `effect`. A module that every start of your CLI loads can import `runPool` from `@sibylline-labs/hera/cli/pool` instead, which loads three small files and no package. Its workers answer Promises. It runs at most `concurrency` of them at a time and answers in input order, and it takes the concurrency options of `forEachBounded` (`concurrency`, `envVar`, `defaultConcurrency`, `maxConcurrency`, with the same default of 8 and cap of 64).

The first worker to fail rejects the pool with its own error, and no further item starts. A Promise cannot be interrupted, so workers already running carry on and their answers are dropped. For a deadline, interruption or a report of every item's outcome, use `forEachBounded`.

```ts
import { runPool } from "@sibylline-labs/hera/cli/pool";

declare const packageDirs: ReadonlyArray<string>;
declare function readVersion(dir: string): Promise<string>;

export const versions = await runPool(packageDirs, (dir) => readVersion(dir), {
  envVar: "TOOL_CONCURRENCY",
  defaultConcurrency: 4,
});
```

#### A signal that arrives late

A signal that arrives while synchronous code runs is read on a later turn of the event loop. The writers keep their listeners for two turns after they finish, so such a signal is not dropped: with no listener of your own, the process ends by it. The write is not undone. `run`, `runPromise` and `runInteractive` do the same as they release their listeners, after the last child closes or a spawn throws. One case still loses it: calling `process.exit()` within those two turns, for example straight after `await writePair(...)` or a command, or as `process.exit(await runProgram(...))` around a verb that ends on a write or a command. Set `process.exitCode` and let the process end by itself where that signal matters.

```ts
import { HeraCli } from "@sibylline-labs/hera/cli";

const targetDir = "/path/to/repo";

export const program = HeraCli.withDirLock(
  targetDir,
  HeraCli.writePairEffect({
    dir: targetDir,
    env: "SERVICE_ENV=dev\n",
    secret: "API_SECRET=super_secret\n",
  }),
);

HeraCli.writeFileAtomic(`${targetDir}/state.json`, "{}\n", { mode: 0o600, mkdir: true });
```

### Replacing a Directory (`swapDirAtomic`)

Use it for a directory whose files only make sense together, such as a pulled policy bundle. A reader, a failed run or a crash sees the whole old directory or the whole new one.

```ts
import * as Effect from "effect/Effect";
import { ErisError, swapDirAtomic } from "@sibylline-labs/hera/cli";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const pull = (target: string, manifest: string, policy: string) =>
  swapDirAtomic({
    target,
    files: { "manifest.json": manifest, "loops/default.md": policy },
    // Runs on the staged tree. A failure here leaves the old directory live.
    verify: (tree) =>
      Effect.tryPromise({
        try: async () => JSON.parse(await readFile(join(tree, "manifest.json"), "utf8")),
        catch: (cause) => ErisError.precondition("bad-manifest", { what: "The pulled manifest is not JSON", cause }),
      }),
  });
```

**After a swap, `target` is a symlink** to a sibling directory `.<name>.tree.<12 hex>`. That is what makes the swap one `rename`: no single rename can replace a directory that has files in it. The answer is `{ target, tree }`, where `tree` is the directory now live.

- **Files**: keys are `/`-separated paths relative to the directory. Directories are created `0700` and files `0600`. The new directory holds exactly `files`; nothing is carried over from the old one.
- **Reading several files**: resolve `target` once (`realpathSync`) and read below the result, or a swap between two reads can mix old and new. A replaced tree stays for `graceMs` (default 10 minutes) for such a reader. A later swap removes it.
- **The first swap over a real directory** moves it aside, then renames the link in, back to back. SIGKILL or a power cut between the two leaves nothing at `target`. The next `swapDirAtomic` on that `target` puts the old directory back before it does anything else, even if it then fails. Later swaps have no such moment.
- **Failure, interruption, SIGINT, SIGQUIT, SIGTERM and SIGHUP** before the swap remove the staged tree and leave `target` as it was. What SIGKILL leaves behind, a later swap clears; an abandoned tree waits out `graceMs` first. A synchronous `verify` can finish before the signal is read: the swap then happens, and the process ends by the signal afterwards ([late signals](#a-signal-that-arrives-late)).
- **One run at a time**: the run holds a `DirLock` named `.<name>.swap-lock` in the parent directory, `verify` included. A second run on the same `target` fails with `lock-held`. A lock whose holder is alive is honoured for an hour.
- **Deletes**: only `.<name>.tree.<12 hex>` entries beside `target`, and their `.link` and `.prev` forms. Do not use those names for anything else.

`verify`'s own error passes through. The other failures are `ErisError`s with the slugs `dir-swap-failed`, `dir-swap-refused` and `dir-swap-rollback-failed` ([errors](../ERRORS.md)).

---

## 4. Whole-Exchange Timeout HTTP Client (`@sibylline-labs/hera/http`)

`HeraHttp` wraps `fetch` for both Workers and CLIs with:
- **Single Whole-Exchange Timeout**: `AbortController` timer spans TCP/TLS connect, response headers, streaming body read, and `HeraSchema` JSON decode (`timeoutMs`, default `10_000` ms).
- **Bounded Streaming Body Reader**: Enforces `maxBytes` (default 64 KiB) via `readTextBounded` so an oversized upstream response cannot exhaust Worker or CLI memory.
- **RFC 9110 `Retry-After` Parsing**: On `429 Too Many Requests`, parses both delta-seconds and HTTP-date `Retry-After` headers (or JSON body `retry_after`) into `RateLimitedError` without blind auto-retries.
- **Binary Bodies (`HeraHttp.requestBytes`)**: Same exchange, timeout and errors, but the body comes back as the exact `bytes` read (`readBytesBounded`), never decoded as text. Use it to hash or relay a binary payload.
- **Live Replies (`HeraHttp.stream`)**: answers the `Response` as soon as its headers are in and leaves the body to you, with separate header and idle deadlines. See [below](#streaming-replies-herahttpstream).
- **GraphQL (`HeraHttp.graphql`) and OAuth 2.0 (`HeraOAuth2.client`)**: built on the same exchange; see the two sections below.
- **Route Replies (`HeraHttp.raw`, `HeraHttp.toProblemResponse`)**: server-side builders, not exchange calls. `raw` answers a route success as the bare JSON value; see [workers-and-routes.md](workers-and-routes.md#success-replies-envelope-or-raw). `HeraHttp.sse` answers with a Server-Sent Events stream; see [below](#server-sent-events-herahttpsse). To read one from an upstream, use [`HeraHttp.sseRead`](#reading-server-sent-events-herahttpsseread). To read a refusal, use [`HeraHttp.readRefusal`](#reading-a-refusal-back-herahttpreadrefusal-herahttpreadreply).
- **Redirect Refusal & Manual Redirects (`redirect`, `allowRedirect`)**: Under `redirect: "refuse"`, `"error"` (its portable alias), or `"manual"`, `HeraHttp` passes `"manual"` to `fetch` — so edge runtimes such as `workerd` that reject `fetch(..., { redirect: "error" })` never throw — cancels any 3xx (or `opaqueredirect`) body unread, and fails closed by default with a typed `HeraHttpError` (`reason: "RedirectRefused"`, `slug: "http-redirect-refused"`, `status`) for both schemaless and schema-bearing requests. Only `redirect: "manual"` paired with `allowRedirect: true` (disallowed when `schema` is set) resolves a 3xx as a response with an empty, unread body so a caller that pins a credential to one host can inspect `headers.get("location")`, re-check it, and follow it itself.
- **Immediate `1xx` / `101 Switching Protocols` Teardown**: On any `1xx` (`100`..`199`) response, `HeraHttp` cancels `res.body` unread, closes any runtime `res.webSocket` handle, aborts the exchange controller, and fails immediately with `HeraHttpError` (`reason: "HttpStatusError"`, `slug: "http-status-error"`, `status`, `body: ""`) instead of reading the upgraded socket stream until `timeoutMs`.

```ts
import * as Schema from "effect/Schema";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

const StatusResponseSchema = Schema.Struct({
  status: Schema.Literals(["ok", "degraded"]),
});

export const fetchUpstreamStatus = Hera.fn("Upstream.fetchStatus")(function* (url: string) {
  const response = yield* HeraHttp.get(url, {
    timeoutMs: 3_000,
    redirect: "refuse",
    schema: StatusResponseSchema,
  });
  return response.data;
});

// Digest a binary asset, following redirects only to the pinned host.
export const digestAsset = Hera.fn("Upstream.digestAsset")(function* (url: string) {
  const response = yield* HeraHttp.requestBytes({
    url,
    redirect: "manual",
    allowRedirect: true,
    maxBytes: 25 * 1024 * 1024,
  });
  if (response.status >= 300 && response.status < 400) {
    return { redirectTo: response.headers.get("location") };
  }
  return { bytes: response.byteLength };
});
```

### Logfire SQL Query (`HeraHttp.logfireQuery`)

`logfireQuery` runs one SQL query against Logfire's `GET /v1/query` with a read key and answers the column-major reply as rows.

```ts
import * as Redacted from "effect/Redacted";
import { HeraHttp } from "@sibylline-labs/hera";

export const recentServices = (readKey: string) =>
  HeraHttp.logfireQuery({
    base: "https://logfire-us.pydantic.dev",
    token: Redacted.make(readKey),
    sql: "SELECT DISTINCT service_name FROM records",
    minTimestamp: new Date("2026-01-01T00:00:00Z"),
    limit: 100,
  });
```

- `base` has no default, and one [`bearerOrigin`](#may-a-bearer-go-here-herahttpbearerorigin) refuses fails before anything is sent. A redirect is refused.
- `timeoutMs` covers the whole exchange (default 10,000). A reply over `maxBytes` (default 2,000,000) fails, so no partial result comes back.
- Logfire applies its own row limit, so set `limit` when you need more than a few rows.
- `sql` is sent as written, in the query string: escape any value you put in it, and keep secrets out of it.
- Every failure is one `HeraError` (`upstream_error`, 502) with no cause, so the key, the SQL and the reply body are never in it. To find out why a query failed, run it in Logfire.

### May a Bearer Go Here (`HeraHttp.bearerOrigin`)

`bearerOrigin(url)` answers `Result<URL, HeraBearerOriginRefusal>`. It accepts `https:` on any host, and `http:` only when the WHATWG `URL.hostname` is `localhost`, `127.0.0.1` or `[::1]`. So `127.1`, `[0:0:0:0:0:0:0:1]` and `LOCALHOST` pass, because the parser rewrites them to those names, while `localhost.`, `0.0.0.0` and `[::ffff:127.0.0.1]` do not.

The refusal is `"unparseable"`, `"protocol"` (not `http:` or `https:`) or `"host"` (`http:` off loopback). It is not applied to `HeraHttp.request` for you: call it before you attach a token, send to the `URL` it returns, and pass `redirect: "refuse"`. `HeraFlags.ofrep`, `HeraConfig.managedVariables` and telemetry export run it on their configured base; `HeraHttp.graphql` (with a credential) and `HeraOAuth2` run it on their own URLs.

```ts
import * as Result from "effect/Result";
import { HeraHttp } from "@sibylline-labs/hera";

export const originFor = (configured: string): URL | undefined =>
  Result.getOrUndefined(HeraHttp.bearerOrigin(configured));
```

### Relaying a Request to Another Origin (`HeraHttp.forward`)

`HeraHttp.forward(request, options)` is a reverse proxy in one call: it sends the client's request to `origin` with your credentials and answers with the `Response` to return. HTTP, Server-Sent Events and WebSocket upgrades all go through it, and no body is buffered or capped. For a proxy that needs a unix socket or an idle deadline and filters headers itself, use [`HeraHttp.stream`](#streaming-replies-herahttpstream) with `relay`; it refuses a `101`.

```ts
import type * as Redacted from "effect/Redacted";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

export const relayToSandbox = Hera.fn("Sandbox.relay")(function* (
  request: Request,
  sandbox: { readonly origin: string; readonly path: string; readonly token: Redacted.Redacted<string> },
) {
  return yield* HeraHttp.forward(request, {
    origin: sandbox.origin,
    path: sandbox.path,
    dropHeaders: ["x-internal-*"],
    setHeaders: { "x-sandbox-token": sandbox.token },
    allowResponseHeaders: ["etag", "last-modified", "location"],
    forceResponseHeaders: {
      "cache-control": "no-store, no-transform",
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
});
```

**Where it goes.** `origin` is one bare origin that [`HeraHttp.bearerOrigin`](#may-a-bearer-go-here-herahttpbearerorigin) accepts. For an upstream with several hosts, pick the origin and its credential together, per call. `path` and `search` default to the request's own. The path is sent exactly as given or not at all: one with a dot segment (`%2e%2e` included), a backslash, a raw `?` or `#`, or no leading `/` is refused, so a path you checked is the path that is sent. `//host/x` stays a path on `origin`.

**What the upstream sees.** The client's headers, less `authorization`, `cookie`, `proxy-authorization`, `host`, `cf-*`, `x-forwarded-*`, `forwarded`, `x-real-ip`, `true-client-ip`, `accept-encoding`, `content-length`, `transfer-encoding`, your `dropHeaders` and every name in `setHeaders`; then `setHeaders`. A name whose value is `undefined` is still dropped, so an unset value never lets the client's own header through. `referer` does cross, and can hold a first-party URL: drop it when the upstream should not see one. To compress the upstream leg, set `accept-encoding: gzip`. The body is the client's stream, or `body` when you read the start of the stream and put it back in front of the rest.

**What the client sees.** Every response is rebuilt, a `101` included, because an upstream header served from your origin acts as your origin:

| Header | Relayed |
|---|---|
| in `allowResponseHeaders` | yes, by exact name; none by default |
| `set-cookie`, `access-control-*`, `www-authenticate` | never, even when allowed; send your own through `forceResponseHeaders` |
| `content-encoding`, `content-length`, `transfer-encoding` | never: the runtime decoded the body and frames it again. An encoding it cannot decode, which the upstream was not asked for, arrives as raw bytes |
| `content-type` | as an `allowContentTypes` media type (default JSON, `text/event-stream`, `text/plain`, octet-stream), else `application/octet-stream`; none when the upstream sent none |
| `location` | only when allowed, and only as an origin-relative path; an absolute one is dropped |
| `sec-websocket-protocol` | always on a `101` |
| `x-content-type-options: nosniff` | always set |
| `forceResponseHeaders` | always, last |

- **Statuses are answers.** A 4xx, 5xx or 3xx from the upstream is relayed, and a redirect is never followed. The upstream's reason phrase is not relayed.
- **Metering or rewriting a body.** `transformBody({ status, headers })` sees the unfiltered headers and answers a `TransformStream`, or `undefined` to relay the body unchanged. It is not called for a `101`, `204`, `205` or `304`, or when `fetch` gives no body. If it throws, that is a defect.
- **Failures.** A `HeraHttpError`: `NetworkError` when `fetch` threw (`cause` is the error's `name` and `code` only), or when an option was refused and nothing was sent (then `cause` starts `HeraHttp.forward:`); `HttpStatusError` for a `101` with no `webSocket`, or a status over 599. It never holds the query.
- **Time limits.** There is none by default. `Effect.timeout` around the call aborts a slow upstream until its headers arrive. `signal` also ends a body that is already streaming, for a revoked grant or a deadline.
- **Ending a WebSocket.** workerd stops running a request's code once it answers a `101`, so on its own `signal` does not close a relayed socket. Hold the request open until the signal aborts:

```ts
import { HeraHttp } from "@sibylline-labs/hera";

export const relaySocket = (request: Request, ctx: ExecutionContext, revoked: AbortSignal) => {
  ctx.waitUntil(new Promise((resolve) => revoked.addEventListener("abort", resolve, { once: true })));
  return HeraHttp.forward(request, { origin: "https://sandbox.example", signal: revoked });
};
```

### Outbound WebSockets (`HeraWebSocket.session`)

Opens a socket from a Worker with a `fetch` upgrade, runs your effect over it, and closes it on every way out.

```ts
import * as Effect from "effect/Effect";
import { HeraWebSocket } from "@sibylline-labs/hera/http";

export const runCommand = (endpoint: string, token: string, start: Uint8Array) =>
  HeraWebSocket.session(
    {
      url: endpoint,
      protocols: ["vendor.v2", `vendor.token.${token}`],
      acceptProtocols: ["vendor.v2"],
      allowUrl: (url) => url.hostname.endsWith(".vendor.example"),
      timeoutMs: 120_000,
      maxBytes: 1024 * 1024,
    },
    (socket) =>
      Effect.gen(function* () {
        yield* socket.send(start);
        for (;;) {
          const frame = yield* socket.receive;
          if (frame === "done") return;
        }
      })
  );
```

- **Done** means your effect returned. A close it observes first, whatever the code, fails with `ws-closed-early`, after the frames that preceded it; `cause.closeCode` holds the code.
- **Frames**: text as `string`; binary (`Blob` on workerd, `ArrayBuffer` elsewhere) as `Uint8Array`. Read with `receive`, or with the `messages` stream, which never ends on its own.
- **URL**: `wss:` or `https:`, `ws:` or `http:` on loopback only ([`bearerOrigin`](#may-a-bearer-go-here-herahttpbearerorigin)), no userinfo, and `allowUrl` when you give one. A refused URL sends nothing. No redirect is followed.
- **Subprotocols**: the reply must select one of `acceptProtocols` (default: every requested one), and none when none was requested.
- **Bounds**: `handshakeTimeoutMs` (default 10 s), `timeoutMs` for the whole session (default 60 s), `maxBytes` of inbound frames in total (default 64 KiB, an empty frame counting as one byte).
- **Errors** are `HeraHttpError` (`RateLimitedError` on a `429` upgrade), told apart by `slug` ([table](../ERRORS.md#4-outbound-http-errors-srccorehttp)). They carry the URL's origin and path only.
- One attempt: there is no reconnect or ping. Pass `fetch` to go through a service binding or a test double.

### Bounded gzip Decode (`HeraHttp.gunzipBounded`)

`gunzipBounded(bytes, limit)` decodes gzip through `DecompressionStream` and `readBytesBounded`,
so the decoder is cancelled the moment its output would pass `limit` bytes: a 16 KiB gzip bomb
that inflates to 16 MiB costs one decoder chunk, not 16 MiB. It resolves `null` past the limit
(exactly `limit` bytes is accepted) and rejects on corrupt gzip, so `null` means only "too big".
`gunzipBase64Bounded(base64, limit)` takes standard base64 of gzip, the `gzip+base64` encoding of
an eris artifact copy. A `limit` that is not a non-negative safe integer throws `RangeError`.

```ts
import { HeraHttp } from "@sibylline-labs/hera/http";

// Decode an eris artifact copy, refusing one that inflates past its declared size.
export async function decodeCopy(content: string, bytes: number): Promise<string | null> {
  try {
    const decoded = await HeraHttp.gunzipBase64Bounded(content, bytes);
    return decoded === null || decoded.byteLength !== bytes ? null : new TextDecoder().decode(decoded);
  } catch {
    return null; // invalid base64 or corrupt gzip
  }
}
```

### Reading a Capped Request Body in a Handler (`HeraHttp.readBody`)

A route's `maxBodyBytes` refuses an oversized body at the boundary, before the handler runs, with
Hera's own `413 payload_too_large` / `400 invalid_json`. A handler that must run its own gates
first (rate limit, `Origin`, a guess gate) or answer its own wire error leaves the route's `body`
schema off and calls `HeraHttp.readBody(request, { maxBytes, format })` after those gates.

- It is the same reader the route option runs: a declared `content-length` over `maxBytes` is
  refused before a byte is read, and the stream is read only up to the cap.
- `format: "json"` parses JSON whatever the `content-type`; `"json-or-form"` also decodes an
  `application/x-www-form-urlencoded` body to a flat string record (see
  [workers-and-routes.md](workers-and-routes.md#capping-and-decoding-the-request-body-maxbodybytes-bodyformat)).
- It succeeds with a `Record<string, unknown>` and fails with a typed `HeraBodyReadError` whose
  `reason` is `too_large` or `malformed` (not JSON, empty, an array, a scalar or `null`). It writes
  no response: the caller maps the reason to its own wire.
- `maxBytes` must be a positive integer; anything else is a defect.

```ts
import * as Effect from "effect/Effect";
import { Hera, HeraError, HeraHttp } from "@sibylline-labs/hera";

export const DecisionRoute = Hera.publicRoute({
  method: "POST",
  path: "/device/decision",
  handler: ({ request }) =>
    Hera.fn("Device.decide")(function* () {
      if (request.headers.get("origin") !== "https://dash.example") {
        return yield* Effect.fail(HeraError.forbidden());
      }
      const body = yield* HeraHttp.readBody(request, { maxBytes: 4096, format: "json-or-form" }).pipe(
        Effect.mapError(() => HeraError.badRequest("Invalid request", { code: "invalid_request" }))
      );
      return { user_code: String(body["user_code"] ?? "") };
    })(),
});
```

### Server-Sent Events (`HeraHttp.sse`)

A route that streams, such as an OpenAI-compatible `stream: true` completion, returns `HeraHttp.sse(source, options?)`. This is a route reply like `HeraHttp.raw`, not an exchange call. It is an `Effect<Response>` whose body is `200 text/event-stream; charset=utf-8` with `cache-control: no-store`, and the route boundary passes it through and adds `x-request-id`. The source is an `AsyncIterable`, an Effect `Stream`, or a factory `(signal) => either`. Map and filter values before the writer: it frames each value it receives.

| Frame | Wire | When |
|---|---|---|
| data | `data: <JSON.stringify(value)>\n\n` | one per source value (`sseDataFrame`) |
| keepalive | `: <comment>\n\n` | `keepalive: { interval, comment? }`: on each tick of `interval` with no frame since the last tick (`comment` defaults to `keepalive`) |
| sentinel | `data: <sentinel>\n\n` | `sentinel: "[DONE]"`: only when the source completes |
| error | `data: {"error":{"code":"…","message":"…"}}\n\n` | the source fails or `signal` aborts after headers flushed; written instead of the sentinel, then the stream closes |

- **Error text is static.** `errors: { messages, classify }` declares a public message per code; `classify(cause)` picks the code, and the cause itself never reaches the wire. The default is one code, `stream_failed` (`Stream failed`). A failure before the handler returns is still the route's problem+json ([ERRORS.md](../ERRORS.md#2-error-envelope-wire-format)).
- **Upstream deadline.** Aborting `signal` (a deadline, a lost lease) fails the stream with `signal.reason`, so `classify` sees it.
- **Client disconnect.** Pass the route's `request.signal` as `disconnect`. On Workers a client disconnect does not cancel the response body: it aborts `request.signal`, and only when the Worker sets the `enable_request_signal` compatibility flag. Cancelling the body (other runtimes, tests) ends the stream the same way.
- **Stopping upstream work.** A cancelled or failed stream aborts the signal the source factory received; a completed one does not. Use that signal to cancel the upstream fetch. An async generator's `finally` is not a prompt cancel channel: `iterator.return()` waits for the `await` the generator is suspended in.
- **`onEnd(outcome)`** runs once, with `{ _tag: "done" }`, `{ _tag: "cancelled" }` or `{ _tag: "failed", code }`; the first outcome wins.
- **Timing** follows the fiber's `Clock`, so under `HeraTest.layer()` (`TestClock`) `advanceClock` drives keepalives with no real wait.
- A `sentinel` or `comment` holding a CR or LF throws a `TypeError` when `HeraHttp.sse` runs, since it would split a frame. A source value with no JSON form (`undefined`, a `bigint`) ends the stream with the error frame; `sseDataFrame` called directly throws a `TypeError`.
- The error frame's code is always a row of `messages`: a `classify` that throws or returns another code falls back to the first row. A throw from `onEnd` is ignored.

```ts
import * as Effect from "effect/Effect";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

declare function upstreamChunks(signal: AbortSignal): AsyncIterable<Record<string, unknown>>;

export const Completions = Hera.publicRoute({
  method: "POST",
  path: "/v1/chat/completions",
  service: "gateway",
  handler: ({ request }) =>
    HeraHttp.sse((signal) => upstreamChunks(signal), {
      sentinel: "[DONE]",
      keepalive: { interval: "15 seconds", comment: "queued" },
      disconnect: request.signal,
      errors: {
        messages: { upstream_failed: "Upstream request failed", upstream_timeout: "Upstream timed out" },
        classify: (cause) =>
          cause instanceof Error && cause.name === "TimeoutError" ? "upstream_timeout" : "upstream_failed",
      },
      onEnd: (outcome) => {
        if (outcome._tag === "failed") console.warn("stream failed", outcome.code);
      },
    }).pipe(Effect.withSpan("Completions.stream")),
});
```

### Reading Server-Sent Events (`HeraHttp.sseRead`)

`HeraHttp.sseRead(response, options)` reads an upstream's `text/event-stream` body as an `AsyncIterable<string>`: one string per event, its `data:` lines joined with a line feed. Comments and the other fields (`event`, `id`, `retry`) are skipped. Lines may end with CRLF, LF or CR, and a chunk may end anywhere, inside a UTF-8 character included.

| Option | Meaning |
|---|---|
| `maxFrameBytes` | required; the most bytes held for one event: its `data:` lines so far plus the line being read, field names included |
| `maxBytes` | required; the most bytes read over the whole stream. Events that end inside it are yielded before the read fails |
| `sentinel` | the payload that ends the stream, such as `[DONE]`. It is not yielded, and nothing after it is read |
| `signal` | aborting it cancels the body and throws `signal.reason`, even while the reader waits for the next chunk |

- **Failures** throw a `HeraSseReadError` with a `reason` and a `slug`: `FrameTooLarge`, `BodyTooLarge`, `Incomplete` or `ReadFailed` ([ERRORS.md](../ERRORS.md)). The error holds nothing the upstream sent. `ReadFailed` keeps only the `errorName` of what was thrown.
- **A cut-off stream is a failure.** A body that ends inside an event is `Incomplete`. A stream cut between two events looks complete unless you set `sentinel`, so set it whenever the upstream sends one.
- **Check the response first.** `sseRead` looks at neither the status nor the `content-type`.
- **Stopping.** Leaving the loop cancels the body. To stop while the reader is waiting, abort `signal`.
- A cap that is not a positive safe integer throws a `RangeError`.

This source relays an upstream completion, and fits the `upstreamChunks` slot in the example above. Pass the same `signal` to `fetch` and to `sseRead`:

```ts
import { HeraHttp } from "@sibylline-labs/hera";

export async function* completionChunks(url: string, signal: AbortSignal): AsyncGenerator<unknown> {
  const response = await fetch(url, { headers: { accept: "text/event-stream" }, signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`upstream answered ${response.status}`);
  }
  const events = HeraHttp.sseRead(response, {
    maxFrameBytes: 1024 * 1024,
    maxBytes: 64 * 1024 * 1024,
    sentinel: "[DONE]",
    signal,
  });
  for await (const data of events) yield JSON.parse(data);
}
```

### Streaming Replies (`HeraHttp.stream`)

`HeraHttp.request` reads the whole body under one deadline, which suits a JSON call. For an event stream, a long poll or a proxy, `HeraHttp.stream(options)` answers the live `Response` once its headers are in. Its body arrives chunk by chunk and has no size cap.

| Option | Meaning |
|---|---|
| `url`, `method`, `headers`, `fetch`, `nowMs` | as for `HeraHttp.request` |
| `body` | as for `HeraHttp.request`, or a `ReadableStream` that is sent as it is read |
| `headerTimeoutMs` | from the call to an accepted reply, default `10_000`. It covers connect, the headers and a refused reply's error body, never the live body |
| `idleTimeoutMs` | the longest wait for the next chunk, default `60_000`. It runs only while a read is waiting, so a slow reader never trips it. Set it above the upstream's keepalive interval |
| `signal` | aborting it ends the exchange at any point |
| `redirect` | `"refuse"`, `"error"` and `"manual"` all fail a 3xx with `RedirectRefused`. By default the runtime follows it |
| `relay` | for a proxy: answers every status from 200 up live, a 3xx unfollowed |
| `unix` | Bun only: the unix socket to connect to |

- **Before the body**, it fails like `HeraHttp.request`: `Timeout`, `NetworkError`, `RedirectRefused`, `HttpStatusError` (error body capped at 64 KiB) or `RateLimitedError`. It never retries. An aborted `signal` is a `NetworkError` whose `cause` is the signal's reason.
- **During the body**, the failure reaches whoever reads it. A silent upstream is a `HeraHttpError` with `reason: "Timeout"` and the slug `http-idle-timeout`, a cut connection is a `NetworkError`, and an aborted `signal` is its own reason. `HeraHttp.sseRead` reports the first two as `ReadFailed`; pass it the same `signal` and an abort keeps its reason.
- **You own the reply.** Read the body to its end, cancel it, or abort `signal`; each frees the connection. Interrupting the Effect stops the exchange only until it has answered.
- **`relay`** asks Bun for the body's bytes as sent. Other runtimes may have decoded a compressed body, so drop `content-encoding` and `content-length` there before you forward the headers. Hop-by-hop headers are yours to drop on every runtime.
- **`unix`** needs Bun. Other runtimes ignore the option and would send the request to the URL's host, so there it fails with a `NetworkError` and sends nothing. With your own `fetch`, the option is passed on as it is.
- A deadline that is not an integer from 1 to 2147483647 is a defect (`RangeError`), since `setTimeout` fires at once for a longer one.

This reads a daemon's events over its unix socket:

```ts
import * as Effect from "effect/Effect";
import { HeraHttp } from "@sibylline-labs/hera";

export async function* daemonEvents(socketPath: string, signal: AbortSignal): AsyncGenerator<unknown> {
  const response = await Effect.runPromise(
    HeraHttp.stream({
      url: "http://daemon/events",
      unix: socketPath,
      headerTimeoutMs: 2_000,
      idleTimeoutMs: 45_000,
      signal,
    }),
  );
  const events = HeraHttp.sseRead(response, { maxFrameBytes: 1024 * 1024, maxBytes: 1024 ** 3, signal });
  for await (const data of events) yield JSON.parse(data);
}
```

A route can return the `Response` as it is: see [streaming from a public door](workers-and-routes.md#streaming-from-a-public-door).

### Reading a Refusal Back (`HeraHttp.readRefusal`, `HeraHttp.readReply`)

`HeraHttp.request` fails with the refused body as text. When you hold the `Response` yourself, from a service binding or your own `fetch`, these two read it:

- `HeraHttp.readRefusal(response, { maxBytes? })` turns a non-2xx response into a `HeraRefusal`. `maxBytes` defaults to 64 KiB. Check the status first: it does not.
- `HeraHttp.readReply(response, { schema, maxBytes })` answers `{ ok: true, value }` for a 2xx body that decodes, or the `HeraRefusal`. `maxBytes` is required, since it also caps the success body. An empty 2xx body decodes as `undefined`.

Both read the problem+json a Hera route writes and the older `{ "error": { "code", "message" } }` body.

| `HeraRefusal` | Where it comes from |
|---|---|
| `ok` | always `false` |
| `status` | the response's status, never the body's |
| `code` | `error.code`, else the top-level `code`, as sent; `unexpected_response` when the body names none |
| `reason` | the problem's `reason` member, which is how a Hera error field named `reason` is written |
| `requestId` | `request_id`, else the `x-request-id` header |
| `retryAfterSeconds` | the `Retry-After` header, else `retry_after` rounded up |
| `detail` | `Redacted`: the problem's `detail`, or the older body's `message` |
| `issues` | `Redacted`: the schema issues sent, without entries of another shape. For a 2xx that fails `schema`, the issues of that decode |

- **No response throws.** A body that is over `maxBytes`, not JSON, cut off, already read or without a code is `unexpected_response`, and the status and headers are still there. Only a `maxBytes` that is not a positive safe integer rejects, with a `RangeError`.
- **A code is never guessed.** One that Hera's catalog does not list is kept as it came, typed `string`. `isHeraErrorCode(refusal.code)` or your registry's `has` narrows it. A `code`, `reason` or request id must look like an identifier (letters, digits, `_`, `.`, `:`, `-`, at most 128 characters), or it counts as absent.
- **The upstream's text stays closed.** `detail` and `issues` print as `<redacted>` and do not type-check as a `publicMessage`. `Redacted.value` opens them where you mean to show another service's words.
- **Time.** Neither has a timeout. The `signal` you pass to `fetch` ends the body read too, and the read then answers `unexpected_response`.

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Hera, HeraError, HeraHttp } from "@sibylline-labs/hera";

const Org = Schema.Struct({ id: Schema.String, seats: Schema.Number });

export const readOrg = Hera.fn("Accounts.readOrg")(function* (accounts: Fetcher, id: string) {
  const response = yield* Effect.tryPromise({
    try: () => accounts.fetch(`https://accounts.internal/v1/orgs/${id}`, { signal: AbortSignal.timeout(5_000) }),
    catch: () => HeraError.serviceUnavailable(),
  });
  const reply = yield* Effect.promise(() => HeraHttp.readReply(response, { schema: Org, maxBytes: 256 * 1024 }));
  if (reply.ok) return reply.value;
  if (reply.code === "org_not_found") return yield* HeraError.notFound();
  return yield* HeraError.badGateway(undefined, { requestId: reply.requestId, retryAfter: reply.retryAfterSeconds });
});
```

### GraphQL (`HeraHttp.graphql`)

`HeraHttp.graphql({ url, query, variables, operationName, schema, auth })` POSTs one operation through the same exchange (timeout, `maxBytes`, `429`, non-2xx). A 2xx is not success on its own:

- `errors` that is a non-empty list, or present and not a list, fails `HeraHttpError` with `reason: "GraphqlError"` and the bounded entries on `graphqlErrors` (`{ message, path?, code? }`, at most 20, messages cut to 500 chars), even when partial `data` came back. The error's `message` carries the count only, because an upstream message can echo a variable value.
- A body that is not a JSON object, or `data` that does not decode against `schema`, fails with `reason: "DecodeError"`.
- A non-2xx (other than `429`) stays `reason: "HttpStatusError"` with its `status` and bounded `body`. When that body is a JSON object with a non-empty `errors` list (Linear answers `RATELIMITED` with a 400 this way), the same bounded entries are on `graphqlErrors`, so branch on `graphqlErrors?.some((e) => e.code === "RATELIMITED")` instead of re-parsing `body`.
- `auth` is `{ bearer: Redacted<string> }` (sent as `Authorization: Bearer <token>`) or `{ authorization: Redacted<string> }` (sent as the raw value, for example a Linear personal API key). The value is unwrapped only when the request is built, and it replaces any `authorization` in `headers`.
- Redirects are never followed: a 3xx fails `HttpStatusError`, so the credential never reaches, and `data` never comes from, an origin other than `url`.
- With `auth`, or an `authorization` header, a `url` that [`HeraHttp.bearerOrigin`](#may-a-bearer-go-here-herahttpbearerorigin) refuses (`http:` off loopback, say) fails `reason: "NetworkError"` with no `status`, and nothing is sent. A call with neither is not checked, and a credential under another header name is yours to check.
- `graphqlErrors[].message` is the upstream's own text. It can echo a variable value, so log it only where that value may appear.

The success value is `{ data, status, headers }`.

```ts
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

const Viewer = Schema.Struct({ viewer: Schema.Struct({ id: Schema.String, email: Schema.String }) });

export const readViewer = Hera.fn("Linear.viewer")(function* (accessToken: Redacted.Redacted<string>) {
  const { data } = yield* HeraHttp.graphql({
    url: "https://api.linear.app/graphql",
    auth: { bearer: accessToken },
    query: "query Viewer { viewer { id email } }",
    schema: Viewer,
  });
  return data.viewer;
});
```

### Create Once Under a Client-Chosen Id (`HeraHttp.createOnce`)

A create can land and lose its reply (a timeout, a 5xx after the write), and a retry then either writes twice or trips the API's duplicate-id check. When the API takes a client-chosen id (Linear's `issueCreate` and `commentCreate` take `input.id`), `HeraHttp.createOnce({ create, find, owns?, definitive? })` makes the create safe to retry:

- `create` succeeds: `{ _tag: "Created", value }`.
- `create` fails and `definitive(error)` holds: the error, with no read-back. Unset, a rate limit is definitive (`RateLimitedError`, a `HeraHttpError` carrying a `RATELIMITED` GraphQL error, a `HeraError` with status 429).
- Otherwise `find` reads the id back. Nothing there re-raises the create's own error, so an unverified create never reads as success. An entity `owns(found)` accepts answers `{ _tag: "Found", value: found }`. One it rejects fails `HeraError` `conflict` (409): the id is held by another write. Unset, `owns` accepts any entity under the id.
- A failing `find` fails with its own error.

`Created` and `Found` let a route answer `201` for a fresh write and `200` for a replay. The id must be fixed before the first attempt (stored, or derived from the request), so every retry sends the same one.

```ts
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

const Comment = Schema.Struct({ id: Schema.String, body: Schema.String });
const url = "https://api.linear.app/graphql";

export const postComment = Hera.fn("Linear.postComment")(function* (
  token: Redacted.Redacted<string>,
  input: { readonly id: string; readonly issueId: string; readonly body: string },
) {
  const auth = { bearer: token };
  return yield* HeraHttp.createOnce({
    create: HeraHttp.graphql({
      url,
      auth,
      query: "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id body } } }",
      variables: { input },
      schema: Schema.Struct({ commentCreate: Schema.Struct({ comment: Comment }) }),
    }).pipe(Effect.map(({ data }) => data.commentCreate.comment)),
    find: HeraHttp.graphql({
      url,
      auth,
      query: "query($id: String!) { comment(id: $id) { id body } }",
      variables: { id: input.id },
      schema: Schema.Struct({ comment: Schema.NullOr(Comment) }),
    }).pipe(Effect.map(({ data }) => data.comment)),
    owns: (found) => found.body === input.body,
  });
});
```

### Every Page of a Connection (`HeraHttp.connectionPages`)

A GraphQL connection (`nodes` + `pageInfo { hasNextPage endCursor }`) answers one page at a time. A loop that stops at the first error, or at a page cap, and returns the rows read so far presents part of the list as all of it. `HeraHttp.connectionPages({ page, maxPages })` answers every node, in page order, or fails:

- `page(after, index)` reads one page after `after` (`null` first) and runs once per page, so a lease or token taken inside it is fresh for each page. Its own error fails the whole read, unchanged, so a caller's catch by `code` still matches.
- A page with no `pageInfo.hasNextPage` fails `HeraError` `upstream_error` (502), `fields.reason: "missing_page_info"`; `hasNextPage` with a missing, null or empty `endCursor` fails `"missing_end_cursor"`. Neither can prove the connection ended.
- `maxPages` pages that still report `hasNextPage` fail `"truncated"` (`fields.maxPages`), and no page past the cap is requested. A `maxPages` that is not a positive integer fails `internal_error` (500, `"invalid_max_pages"`) before any page.

Map the failure to your own error with `code` and `fields.reason` (e.g. `truncated` to a `thread_too_long`).

```ts
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Hera, HeraHttp } from "@sibylline-labs/hera";

declare const leaseToken: Effect.Effect<Redacted.Redacted<string>, never>;

const ProjectsPage = Schema.Struct({
  projects: Schema.Struct({
    nodes: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
  }),
});

export const allProjects = Hera.fn("Linear.allProjects")(function* (maxPages: number) {
  return yield* HeraHttp.connectionPages({
    maxPages,
    page: (after) =>
      Effect.flatMap(leaseToken, (token) =>
        HeraHttp.graphql({
          url: "https://api.linear.app/graphql",
          auth: { bearer: token },
          query:
            "query($first: Int!, $after: String) { projects(first: $first, after: $after) { nodes { id name } pageInfo { hasNextPage endCursor } } }",
          variables: { first: 50, after },
          schema: ProjectsPage,
        }),
      ).pipe(Effect.map(({ data }) => data.projects)),
  });
});
```

### OAuth 2.0 Client (`HeraOAuth2.client`)

`HeraOAuth2.client({ tokenUrl, revokeUrl, clientId, clientSecret })` returns `exchangeCode`, `refresh` and `revoke`, each over the `HeraHttp` exchange with client credentials sent as form body params (`client_secret_post`). `clientSecret` is `Redacted<string>` (resolve it with `HeraConfig.secret`), and the returned `HeraOAuth2TokenPair` holds `accessToken` and `refreshToken` as `Redacted<string>`, `expiresAt` (epoch ms) and `scopes`.

- **Failures** are `HeraOAuth2Error` with `reason`: `invalid_grant` (HTTP 400 with `error=invalid_grant`: the user must connect again), `invalid_client` (HTTP 400/401 with `error=invalid_client`: our client id or secret is wrong, which must never disconnect anyone), or `upstream` (everything else, with `upstream` naming the `HeraHttpError` reason, `"RateLimited"` with `retryAfterMs`, or `"DecodeError"` for a 2xx without both tokens and a positive `expires_in`). The error carries the status and a bare RFC 6749 code only, never the response body, a form field or a token.
- **Refresh rotates.** A refresh may return a new refresh token. Persist the returned `refreshToken` before you use `accessToken`.
- **Revoke** answers `"revoked"` on 2xx and `"already_invalid"` on 400/401 (the token no longer works, so a retry loop on it would never end). A 400/401 with `error=invalid_client` stays an `invalid_client` failure, because the endpoint rejected the client and the token may still be live. Revoke sends no client credentials unless `revokeClientAuth: true`.
- **Redirects are never followed.** A 3xx from the token or revoke endpoint fails `upstream`, so the client secret, code and tokens are only ever sent to the configured URLs.
- **Cleartext is refused.** A `tokenUrl` or `revokeUrl` that [`HeraHttp.bearerOrigin`](#may-a-bearer-go-here-herahttpbearerorigin) refuses (`http:` off loopback, say) fails `upstream` with `upstream: "NetworkError"` and no `status`, and nothing is sent.
- `oauthCode` is kept only when it is a registered RFC 6749 / RFC 7009 code; any other `error` string is dropped.

```ts
import * as Redacted from "effect/Redacted";
import { Hera, HeraOAuth2 } from "@sibylline-labs/hera";

declare const clientSecret: Redacted.Redacted<string>;
declare function persistRefreshToken(token: Redacted.Redacted<string>): void;

const linear = HeraOAuth2.client({
  tokenUrl: "https://api.linear.app/oauth/token",
  revokeUrl: "https://api.linear.app/oauth/revoke",
  clientId: "linear-client-id",
  clientSecret,
});

export const rotate = Hera.fn("Linear.rotate")(function* (refreshToken: Redacted.Redacted<string>) {
  const pair = yield* linear.refresh(refreshToken);
  persistRefreshToken(pair.refreshToken);
  return pair.accessToken;
});
```
