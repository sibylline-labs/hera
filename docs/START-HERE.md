# Start here

This page is for an engineer who has never used Hera. It says what Hera is, why it exists, and the few ideas the rest of the documentation assumes.

## What Hera is

Hera (`@sibylline-labs/hera`) is a TypeScript library for building backend services and command-line tools. Services run on [Cloudflare Workers](https://developers.cloudflare.com/workers/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/). Command-line tools run on Bun or Node, or compile to a single binary.

It is built on [Effect](https://effect.website) v4. An Effect is a value that describes work: what it returns, how it can fail, and what it needs in order to run. You write the work, and Hera runs it at the edge of your program.

Hera is a library, not a service. Nothing is deployed when you install it, and it has no server of its own.

## Why it exists

Every Worker and every CLI needs the same plumbing: check who is calling, validate the input, read secrets, log without leaking them, turn failures into good errors, and test all of it. Written by hand, each project does this slightly differently, and the differences become bugs.

Hera does the plumbing once, and makes the wrong version hard to write:

| Problem | What Hera does |
|---|---|
| A handler forgets to check the caller | A handler that needs a tenant does not compile on a public route |
| An error message repeats a secret or a user's input | Rejected values are left out of validation errors, and credential shapes are redacted from logs and errors |
| A missing secret shows up as a strange failure later | A secret is `Unconfigured`, `Invalid` or `Valid`, and a handler that reads a bad one fails at once with a named error |
| A database write succeeds but its message is never sent | Both go into one Durable Object transaction, and an alarm sends the message, retrying if delivery fails |
| Tests need a running Worker | Test doubles run routes and Durable Objects in memory, with a clock the test controls |

## The mental model

```
   HTTP request · RPC call · queue batch · alarm · command line
                            │
                            ▼
   Boundary      checks the caller, decodes the input,
                 builds the context, runs your function
                            │
                            ▼
   Your code     Hera.fn("Orders.create")(function* () { ... })
                 reads the context, calls other functions,
                 returns a value or fails with a typed error
                            │
                            ▼
   Boundary      turns the result into a response, an error
                 document or an exit code, and exports the trace
```

Four ideas cover most of it:

1. **Boundaries run things; your code describes them.** A route, an RPC method, a queue consumer, a Durable Object and a CLI verb are boundaries. Only a boundary starts an Effect. Your functions never call `Effect.runPromise`, and a lint rule stops them.
2. **Your own functions share one form.** `Hera.fn("Service.operation")(function* () { ... })` gives you a function whose name appears in traces. Calling that function gives you an Effect, which is why some examples end in `})()`. Inside it, `yield*` waits for another Effect, much as `await` waits for a promise.
3. **Context says who is calling.** It comes in three levels: public (anyone), authed (a known caller and their organisation) and tenant (the same, plus access to that organisation's stored data). In practice you choose between two routes: `publicRoute` gives the public level, and `authedRoute` gives the tenant level. No route gives the authed level on its own ([which context a handler gets](guides/workers-and-routes.md#which-context-a-handler-gets)). The compiler checks that a route provides what its function asks for.
4. **Failures are values with a code.** A service fails with a `HeraError`, which becomes an HTTP status and a JSON error document. A CLI fails with an `ErisError`, which becomes an exit code and a short message that says how to fix it.

## Where the code lives

The source has four parts, called planes. They are kept apart so that a Worker never bundles Node code and a CLI never bundles Worker code.

| Plane | Holds | You import it from |
|---|---|---|
| `src/core/` | schemas, config, errors, logging, HTTP client, flags, caching, telemetry | `@sibylline-labs/hera`, or a subpath such as `/schema` |
| `src/server/` | routes, RPC, queues, Durable Objects, agents | `@sibylline-labs/hera`, or a subpath such as `/routes` |
| `src/cli/` | verbs, argument parsing, subprocesses, file locks, prompts | `@sibylline-labs/hera/cli` |
| `src/testing/` | the test runner, fakes and in-memory Durable Objects | `@sibylline-labs/hera/testing` |

The root import, `@sibylline-labs/hera`, includes the Durable Object classes, so it loads only in a Worker or beside a test stub. A subpath such as `/routes` loads anywhere ([which path loads where](README.md#where-each-subpath-loads)).

`server`, `cli` and `testing` build on `core`. `core` imports none of them. [Architecture](ARCHITECTURE.md) has the diagrams and the full rules.

## What sits around it

- **Your service or CLI** installs Hera and owns its routes, its tables and its business rules.
- **Shared message formats** between services belong in a package of their own, not in Hera ([why](guides/schema-and-config.md#3-wire-contracts-live-outside-the-framework)).
- **[eris](https://github.com/sibylline-labs/eris)** is a public CLI built on Hera, and was the first. Hera's CLI names, such as `ErisError`, come from it.
- **Cloudflare** runs the Workers, Durable Objects and queues. **Logfire** receives traces and logs and serves feature flags, if you configure it.

## Where to go next

| Page | Read it when |
|---|---|
| [Day-1 setup](DAY-ONE-SETUP.md) | you want a working route, test and CLI in a few minutes, or a checkout of Hera itself |
| [Glossary](GLOSSARY.md) | a word such as door, outbox, plane or tenant is not clear |
| [Architecture](ARCHITECTURE.md) | you want to know how the parts fit and why the boundaries are strict |
| [Errors](ERRORS.md) | you have an error code or an exit code to look up |
| [Changing Hera](dev/CHANGING-HERA.md) | you are about to edit this repository |
| [Documentation index](README.md) | you want every import path and every guide |
