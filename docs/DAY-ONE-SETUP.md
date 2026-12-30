# Day-1 setup

Two paths. [Use Hera](#use-hera-in-a-project) if you are building a service or a CLI. [Work on Hera](#work-on-hera-itself) if you are changing this repository. New to both? Read [Start here](START-HERE.md) first.

## Before you start

You need [Bun](https://bun.sh). CI uses version 1.5.0. To work on Hera itself you also need Node 24 and [ast-grep](https://ast-grep.github.io), which runs the lint rules.

```bash
bun --version
node --version
ast-grep --version
```

## Use Hera in a project

### 1. Create the project

```bash
mkdir hello-hera && cd hello-hera
bun init -y
bun add @sibylline-labs/hera effect
```

In the new `tsconfig.json`, change `lib` to `["ESNext", "DOM"]`. Some versions of Hera need it to type-check, and it does no harm with the others.

### 2. Write a route

Save this as `greet.ts`:

```ts
import * as Schema from "effect/Schema";
import { HeraTenantCtx } from "@sibylline-labs/hera/context";
import { fn } from "@sibylline-labs/hera/fn";
import { authedRoute } from "@sibylline-labs/hera/routes";

const greet = fn("Greeter.greet")(function* (name: string) {
  const ctx = yield* HeraTenantCtx.current;
  yield* ctx.logger.info("greeter.greeting", { name });
  return { greeting: `Hello, ${name}`, orgId: ctx.orgId };
});

export const greetRoute = authedRoute({
  method: "POST",
  path: "/v1/greetings",
  scopes: ["greetings:write"],
  body: Schema.Struct({ name: Schema.NonEmptyString }),
  handler: ({ body }) => greet(body.name),
});
```

- `authedRoute` checks the caller and the scope, and decodes the body, before `greet` runs.
- `greet` asks for the tenant context, so it does not compile on a `publicRoute`. This check needs a version newer than 0.3.1; `bun.lock` shows which one you have.
- These imports use subpaths because they load anywhere. The root import, `@sibylline-labs/hera`, also holds the Durable Object classes, so it needs a Worker runtime or a test stub ([which paths load where](README.md#where-each-subpath-loads)).

### 3. Test it

Save this as `greet.test.ts`:

```ts no-check
import { expect, it } from "bun:test";
import { HeraTest } from "@sibylline-labs/hera/testing";
import { greetRoute } from "./greet";

const post = (body: unknown) =>
  HeraTest.makeTestRouteRequest({ method: "POST", path: "/v1/greetings", body });
const tenant = (scopes: ReadonlyArray<string>) => HeraTest.makeTestTenantCtx({ scopes });

it("greets a caller who holds the scope", async () => {
  const res = await greetRoute.handle(post({ name: "Ada" }), { tenant: tenant(["greetings:write"]) });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, data: { greeting: "Hello, Ada" } });
});

it("refuses a caller without the scope", async () => {
  const res = await greetRoute.handle(post({ name: "Ada" }), { tenant: tenant([]) });
  expect(res.status).toBe(403);
});

it("rejects a bad body", async () => {
  const res = await greetRoute.handle(post({ name: "" }), { tenant: tenant(["greetings:write"]) });
  const problem = await HeraTest.parseProblemDetailsResponse(res);
  expect(problem.code).toBe("invalid_request_body");
});
```

```bash
bun test
bun check
```

`bun check` type-checks the project. Expect `3 pass`, one JSON log line from `greet`, and no type errors. The test says who is calling by passing `tenant`. Hera's own tests use Vitest; the helpers work in either.

### 4. Run it

A running route has to work out who is calling. That is the job of `resolveAuth`: it reads the request and returns the caller, or `null` to refuse with a `401`. Save this as `auth.ts`:

```ts
import * as Option from "effect/Option";
import type { HeraAuthResolver } from "@sibylline-labs/hera/routes";
import { ActorId, decodeUnknownSync, OrgId } from "@sibylline-labs/hera/schema";

const orgId = decodeUnknownSync(OrgId)("org_01HZY3N8Q2W5K7M9P1R3T5V7X9");
const actorId = decodeUnknownSync(ActorId)("act_01HZY3N8Q2W5K7M9P1R3T5V7X9");

// For this demo only. A real resolver verifies a signed token or looks up a session.
export const resolveAuth: HeraAuthResolver = (request, base) =>
  request.headers.get("authorization") === "Bearer letmein"
    ? {
        requestId: base.requestId,
        service: base.service,
        orgId,
        actorId: Option.some(actorId),
        actorKind: "user",
        scopes: ["greetings:write"],
      }
    : null;
```

In `greet.ts`, import it and add it to the route:

```ts no-check
import { resolveAuth } from "./auth";

export const greetRoute = authedRoute({
  // ...as before
  resolveAuth,
});
```

Save this as `serve.ts`:

```ts no-check
import { greetRoute } from "./greet";

Bun.serve({ port: 8787, fetch: (request) => greetRoute.handle(request) });
```

```bash
bun serve.ts
```

Then, in another terminal:

```bash
curl -s localhost:8787/v1/greetings \
  -H 'authorization: Bearer letmein' \
  -H 'content-type: application/json' \
  -d '{"name":"Ada"}'
```

The reply holds `"greeting":"Hello, Ada"`. Change the token and it is a `401` with `"code":"unauthorized"`.

A Worker does the same thing with `export default { fetch: (request) => greetRoute.handle(request) }`. For complete Workers that you can run locally and deploy, copy one of the [Hera examples](https://github.com/sibylline-labs/hera-examples); `01-simple-api` is the smallest.

### 5. Write a CLI command

Save this as `hello.ts`:

```ts
import * as Schema from "effect/Schema";
import { ErisError, fn, HeraCli } from "@sibylline-labs/hera/cli";

const hello = HeraCli.verb({
  name: "hello",
  slug: "hello-usage",
  args: Schema.Struct({ name: Schema.NonEmptyString }),
  handler: (args, ctx) =>
    fn("Hello.greet")(function* () {
      if (args.name === "nobody") {
        return yield* ErisError.operational("hello-nobody", {
          what: "nobody to greet",
          fix: "Pass a real name.",
        });
      }
      ctx.stdout(`Hello, ${args.name}\n`);
    })(),
});

process.exitCode = await hello({ name: process.argv[2] ?? "" });
```

```bash
bun hello.ts Ada       # Hello, Ada
bun hello.ts nobody    # an ERROR block on stderr, exit code 1
bun hello.ts           # invalid arguments, exit code 2
bun build --compile hello.ts --outfile hello
./hello Ada            # the same command as one file
```

The error block ends with `docs:` links that point at eris by default. Your own CLI sets its `docs` option ([CLI guide](guides/cli-and-http.md#1-typed-cli-verbs--failure-blocks-sibylline-labsheracli)). A CLI with several commands and flags declares them once with [`HeraCli.program`](guides/cli-and-http.md#declaring-a-cli-once-heracliprogram).

## Work on Hera itself

From a clone of this repository:

```bash
bun install
bun run typecheck
bun run lint
bunx vitest run test/routes.test.ts
```

`bunx vitest run <file>` runs one test file in a few seconds. `bun run test` runs all of them, including tests against a local Worker runtime, and is heavy on a small laptop. CI runs the full set on every pull request.

Then read [Changing Hera](dev/CHANGING-HERA.md).

## How do I…

| I want to | Go to |
|---|---|
| run or deploy a complete Worker | [Hera examples](https://github.com/sibylline-labs/hera-examples) |
| serve several routes from one Worker | [Routing a route table](guides/workers-and-routes.md#routing-a-route-table-herarouter) |
| call another Worker | [Typed RPC](guides/workers-and-routes.md#2-typed-worker-to-worker-rpc-sibylline-labsherarpc) |
| check a signed webhook | [Signed webhooks](guides/workers-and-routes.md#verifying-signed-webhooks-herawebhookverifyhmac) |
| read a queue | [Queue consumers](guides/workers-and-routes.md#3-queue-consumers-heraqueueconsumer) |
| read a secret | [Secrets and keyrings](guides/schema-and-config.md#reading-secrets-32-byte-hex-keys--keyrings) |
| define an ID type such as `ord_…` | [Custom branded IDs](guides/schema-and-config.md#custom-branded-ids-heraschemabrandedid) |
| add my own error | [Domain errors](ERRORS.md#defining-domain-errors-heraerrordefine) |
| store data per organisation | [Durable Objects](guides/durable-objects.md#2-subclassing-tenantdurableobject--synchronous-synctx) |
| send a message only if a write commits | [The composite alarm](guides/durable-objects.md#4-the-composite-alarm) and [the queue sink](guides/durable-objects.md#5-sending-the-outbox-to-a-queue-heraoutboxqueuesink) |
| call an HTTP API with a timeout | [HTTP client](guides/cli-and-http.md#4-whole-exchange-timeout-http-client-sibylline-labsherahttp) |
| turn a feature on for one organisation | [Feature flags](guides/flags.md) |
| limit how often a caller can act | [Rate limiting](guides/rate-limiting.md) |
| test a Durable Object | [In-memory Durable Objects](guides/testing.md#3-testing-tenantdurableobject-in-memory-maketesttenantdoharness) |
| send traces and logs to Logfire | [Telemetry](guides/telemetry.md) |
| host an AI agent | [Agents](guides/agent.md) |
| run a multi-step job that survives restarts | [Workflows](guides/workflows.md) |

## When something goes wrong

| You see | It means |
|---|---|
| `Cannot find name 'BodyInit'` inside `node_modules/@sibylline-labs/hera` | the install carries TypeScript source, and `lib` in `tsconfig.json` has no `"DOM"` |
| `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` | plain Node is loading an install that carries TypeScript source; use Bun, a bundler or a compiled npm version |
| `Cannot find package 'cloudflare:workers'` | the import path needs a Worker runtime; use a narrower subpath, or [the test stub](guides/testing.md#3-testing-tenantdurableobject-in-memory-maketesttenantdoharness) |
| `No overload matches this call` on a `publicRoute` | often, the handler needs a tenant or a known caller; use `authedRoute` |
| an error response with a `code` | the code names what went wrong, and [Errors](ERRORS.md) lists the common ones with their HTTP status |
