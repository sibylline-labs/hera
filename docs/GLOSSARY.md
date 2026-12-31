# Glossary

The words Hera's docs and code use in a particular way, in plain terms. Each entry links to the page that covers it in full. For the big picture, read [Start here](START-HERE.md).

## Basics

- **Effect**: a value that describes work without doing it: what it returns, how it can fail and what it needs. Also the name of [the library](https://effect.website) Hera is built on.
- **`Hera.fn`**: how you write every function that does work, as `Hera.fn("Service.operation")(function* () { ... })`. The name appears in traces. In a CLI or a subpath import it is just `fn`.
- **Boundary**: the place where outside input enters and Hera starts your Effect: a route, an RPC method, a queue consumer, a Durable Object or a CLI verb. [More](ARCHITECTURE.md#why-boundary-only-effectrun)
- **Plane**: one of the four parts of the source, `core`, `server`, `cli` and `testing`, with strict rules about which may import which. [More](ARCHITECTURE.md#the-four-planes)
- **Subpath**: a narrower import such as `@sibylline-labs/hera/routes`. The plain `@sibylline-labs/hera` import is called the **root barrel**. [All of them](README.md#package-exports-matrix)
- **Worker, isolate**: a Worker is a program on Cloudflare's network. An isolate is one running copy of it, whose memory can vanish at any time.
- **workerd**: Cloudflare's open-source Worker runtime. Some tests run in it, through a tool called Miniflare.

## Who is calling

- **Context**: what a function can ask about the current call: request ID, caller, organisation and logger. It has three levels: public, authed and tenant. [More](ARCHITECTURE.md#compile-time-auth--tenancy-progression)
- **Tenant, org**: one customer organisation. Tenant context carries its `orgId` and gives access to its stored data.
- **Actor**: who is making the call, with an ID and a kind such as `user` or `service`.
- **Scope**: a permission a caller holds, such as `orders:write`. A route lists the scopes it requires.
- **Authority**: a second check on a route or verb that does something privileged. Your **verifier** decides whether this caller may do this act now. [More](guides/workers-and-routes.md#authority-guarded-routes-authority)

## Data and configuration

- **Schema**: a description of a data shape that both checks input and gives you the TypeScript type.
- **Decode**: check unknown input against a schema and get a typed value or an error. **Value-stripping** means the error names the field and the expected type, never the rejected value. [More](guides/schema-and-config.md#value-stripping-decoding-heraschemadecode-heraschemadecoderesult)
- **Branded ID**: a string type the compiler keeps apart from other strings, so an order ID cannot be passed as an org ID. [More](guides/schema-and-config.md#1-branded-identifiers--eris-primitives-sibylline-labsheraschema)
- **SRN**: a structured name for a resource, such as `srn:svc:billing`. The current format is the one the `/v1` building blocks and Pragma 2.0 use, linked here; `HeraSchema.Srn` and the legacy door descriptor use older forms. [More](guides/v1-boundaries.md#1-flat-8-scheme-srn-grammar-srnwire--srnobjhttpraw1)
- **3-state config**: a secret is `Unconfigured` (not set), `Invalid` (set but malformed) or `Valid`. [More](guides/schema-and-config.md#2-3-state-secret--keyring-configuration-sibylline-labsheraconfig)
- **Redacted**: a wrapper that keeps a secret from printing. You unwrap it at the point of use.
- **Keyring**: several numbered versions of one key, so that a key can be replaced while old data still opens.
- **Managed variable, dial**: a setting held in Logfire that changes behaviour without a deploy. Code always holds a default. [More](guides/schema-and-config.md#logfire-managed-variables-with-a-code-fallback-heraconfigmanagedvariables)
- **Feature flag**: an on or off setting read per organisation, with a fallback in code. [More](guides/flags.md)

## Errors

- **`HeraError`**: the error a service fails with. It carries a **code** from a fixed list, the **catalog**, and the code sets the HTTP status. [More](ERRORS.md)
- **Problem details**: the standard JSON format for an HTTP error (`application/problem+json`, RFC 7807). [More](ERRORS.md#2-error-envelope-wire-format)
- **Defect**: a failure nobody planned for, such as a thrown exception. The caller sees a fixed message, never the detail.
- **`ErisError`**: the error a CLI fails with. It is named after eris, the first CLI built on Hera.
- **Exit code**: `1` the operation failed, `2` wrong usage, `3` something needed first is missing, `124` timed out. [More](ERRORS.md#3-cli-error-taxonomy--exit-codes-eriserror-srcclierrors)
- **Failure block**: the lines a CLI prints on an error: `ERROR`, `slug:`, `fix:` and `docs:`. The **slug** is a short, stable name for the error.

## Services

- **Route**: one HTTP method and path with its checks and its handler. A **router** picks a route from a list. [More](guides/workers-and-routes.md)
- **Door**: a declared way into a service, such as an HTTP route, a webhook, a queue or a call from another Worker. The boundary is the code that runs there. The door is the statement, the **door descriptor**, of what it is and who may use it. [More](guides/workers-and-routes.md#declaring-a-door-heradefineentrypoint)
- **RPC**: one Worker calling a typed method on another, with no public HTTP request. [More](guides/workers-and-routes.md#2-typed-worker-to-worker-rpc-sibylline-labsherarpc)
- **Envelope**: the standard wrapper around a reply. A successful HTTP reply is `{ ok, data, request_id }`.
- **HAL links**: a `_links` field in a reply that tells the caller, often an AI agent, what it can do next. [More](guides/hal.md)
- **Telemetry**: traces and logs sent to Logfire. A small sample of calls is sent in full. For the rest, a healthy call's detail is dropped, and a failed or slow call sends it. [What is sent](guides/telemetry.md#what-exports)
- **Pragma**: `@sibylline-labs/pragma`, a tool that reads door and message declarations from source and checks them. The `/v1` import holds the building blocks it reads. [More](guides/v1-boundaries.md)

## Durable Objects

- **Durable Object**: a Cloudflare object with a name, its own small SQLite database and one running copy at a time.
- **Tenant object, keyed object**: a Durable Object named by an organisation (`TenantDurableObject`), or by any other key (`KeyedDurableObject`). [More](guides/durable-objects.md)
- **Stub**: the handle you use to call a Durable Object from elsewhere.
- **`SyncTx`**: a database transaction that cannot wait for anything outside the database, so all of it is saved or none of it is. [More](guides/durable-objects.md#3-why-synctx-forbids-async-yields)
- **Alarm**: a timer that wakes a Durable Object, one per object. The **composite alarm** shares that one timer between every kind of scheduled work. [More](guides/durable-objects.md#4-the-composite-alarm)
- **Outbox**: messages saved in the same transaction as your data, then sent by the alarm, with retries. [More](guides/durable-objects.md#4-the-composite-alarm)
- **Dead letter**: an outbox message that failed too many times and was set aside for a person to inspect and replay.
- **State outbox**: an outbox that sends only the latest value for each key. [More](guides/durable-objects.md#the-latest-state-of-a-key-txstagestate)
- **Job**: a piece of timed work that runs on the alarm. [More](guides/durable-objects.md#7-named-jobs-thisjobs-static-jobs)
- **Durable operation**: a chain of outside calls that the alarm runs until it finishes, keeping the result. [More](guides/durable-objects.md#12-durable-operations-txenqueueoperation-static-operations)
- **State machine**: a declared list of the states a row can be in and the moves allowed between them. [More](guides/durable-objects.md#9-state-machines-herastatemachinedefine)

## Agents

- **Workflow**: a Cloudflare job made of steps, each stored once it finishes, that can wait for days and carry on. [More](guides/workflows.md)
- **Agent**: an AI model that calls tools, hosted in a Durable Object and run by the Pi library. [More](guides/agent.md)
- **Model tier**: the size of model an agent asks for, `flash`, `general` or `frontier`, instead of a model's name.
- **Egress**: outgoing requests. Agent egress may only reach a listed gateway, and each request is measured.
- **Ambient agent**: an agent that watches a stream of events nobody addressed to it. A **burst** is a group of close events judged together. A **posture** is how much it may do on its own. [More](guides/ambient.md)

## Command-line tools

- **Verb**: one CLI command, such as `pull` in `eris pull`. [More](guides/cli-and-http.md#1-typed-cli-verbs--failure-blocks-sibylline-labsheracli)
- **Manifest**: one declaration of a CLI's commands and flags, from which parsing, help and shell completion are derived. [More](guides/cli-and-http.md#declaring-a-cli-once-heracliprogram)
- **Runner**: the part that starts other programs, limits their time and stops everything they started. [More](guides/cli-and-http.md#2-subprocess-supervision--process-tree-termination-heraclirunner)
- **`DirLock`**: a lock on a directory that stops two copies of a CLI from writing at once.

## Working on Hera

- **`HeraTest`**: the test toolkit. A **harness** runs a whole Durable Object in memory. A **double** stands in for another service and can be told to fail. [More](guides/testing.md)
- **Guardrail**: a lint rule in `rules/ast-grep/` that refuses a pattern Hera bans. The npm package ships them.
- **Hygiene tests**: tests in `test/hygiene/` that check the repository, such as file size, imports, links and names. [More](dev/CHANGING-HERA.md#what-stops-you-and-why)
- **Public tree**: the files that are published. [More](dev/LAYOUT.md#3-no-private-references-in-the-public-tree)
- **Git-SHA install**: a dependency pinned to a commit instead of an npm version. It carries TypeScript source. [More](README.md#where-each-subpath-loads)
