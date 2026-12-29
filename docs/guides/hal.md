# HAL Steering (`HeraHal`, `@sibylline-labs/hera/hal`)

`HeraHal` (`src/core/hal/`, exported from `@sibylline-labs/hera/hal`, `@sibylline-labs/hera/core` and `@sibylline-labs/hera`) is one `_links` contract for MCP tool results, HTTP responses and CLI `--json` output. A response tells its caller what to read (`self`, `docs`, `support`), what to do next (`next`), and where to get the credential that step needs (`auth`). The CLI half (`HeraCli.hal`, `src/cli/hal/`) turns a typed `next` link into an argv array, so an agent or a `next`-following verb can continue a chain without `jq` glue and without ever running shell text from a response.

| Rel | Shape | Meaning |
|---|---|---|
| `self` | `HalHrefLink` | this resource |
| `docs` | `HalHrefLink` | the reference for this response |
| `next` | `HalActionLink` | the step to take next: a `tool` or `verb` with `args`, or an `href` |
| `auth` | `HalAuthLink` | where to get a credential, with the `scopes` it must carry |
| `support` | `HalHrefLink` | where to ask for help |
| `<ns>:<name>` | `HalActionLink` or `HalHrefLink` | an extension rel, such as `acme:skill` |

A link is data, never a command string. `HalActionLink.verb` is space-separated words of letters, digits, `.`, `_`, `:` and `-` (`deploy`, `widget publish`); a verb holding any other character fails to decode.

---

## 1. Links budgets: `LinksMode`

Links cost tokens on every call. A caller picks a budget with `LinksMode`, from a `X-Links-Mode` header, a `--links` flag or a tool argument; `parseLinksMode` reads one.

| Mode | Success | Error (`isError: true`) |
|---|---|---|
| `full` (default) | every defined rel | every defined rel |
| `next` | `next` and `auth` only | `next` and `auth` only |
| `none` | no `_links` | `next` and `auth`; none with `suppressErrorLinks: true` |

When no link survives, the response carries no `_links` key at all, never `_links: {}`. In `next` mode a terminal call (no `next`, no `auth`) therefore costs nothing.

```ts
import { HeraHal, type HalLinks } from "@sibylline-labs/hera/hal"

const links: HalLinks = {
  self: { href: "/v1/widgets/w1" },
  docs: { href: "https://docs.example.com/widgets" },
  next: { verb: "widget publish", args: { id: "w1" }, why: "the draft is ready" },
  auth: { href: "https://auth.example.com/device", scopes: ["widgets:write"] },
  "acme:skill": { href: "https://docs.example.com/skills/widgets" },
}

// A caller's header: absent is "full"; an unknown value is undefined, so refuse it (400).
const mode = HeraHal.parseLinksMode(new Headers().get(HeraHal.LINKS_MODE_HEADER))
if (mode === undefined) throw new Error("unknown X-Links-Mode")

const body = HeraHal.shapeResponse({ id: "w1", status: "draft" }, links, { mode })
// mode "next" → { id, status, _links: { next, auth } }
```

`shapeHalResponse(payload, links, options)` and `shapeHalLinks(links, options)` are pure: they return new objects and mutate neither input. `_links` sits on the response itself, beside the payload fields. A `_links` already on `payload` is replaced.

## 2. Decoding untrusted links: `HeraHal.decodeLinks`

A response read from another service is `unknown` until decoded. `decodeLinks` checks every typed rel and every namespaced rel, refuses a bad link (a verb with shell characters, an extension rel that is not a link), and strips any other key, so an unrecognised rel can never be followed.

```ts
import { Result } from "effect"
import { HeraHal } from "@sibylline-labs/hera/hal"

const decoded = HeraHal.decodeLinks(JSON.parse('{"next":{"verb":"widget show"},"other":{}}'))
if (Result.isSuccess(decoded)) console.log(decoded.success) // { next: { verb: "widget show" } }
```

## 3. Choosing `next` at run time: `HeraHal.resolveNext`

When the best next step depends on context, a model or a rule can pick it. `resolveNext` keeps that choice closed: you build every link it may answer, and `choose` answers the key of one.

```ts
import * as Effect from "effect/Effect"
import { HeraHal } from "@sibylline-labs/hera/hal"

const steer = (approved: boolean) =>
  HeraHal.resolveNext({
    candidates: {
      publish: { verb: "widget publish", args: { id: "w1" }, why: "The draft is approved." },
      show: { verb: "widget show", args: { id: "w1" }, why: "Read the draft again." },
    },
    fallback: "show",
    choose: () => Effect.succeed(approved ? ("publish" as const) : undefined),
  }).pipe(Effect.map((next) => HeraHal.shapeResponse({ id: "w1" }, { next: next.link })))
```

- `choose` receives `criteria`: each candidate's key with its `why` (or the key when it has none), never the link.
- Returning a link, a URL, arguments or another key does not compile (write a literal key `as const`, or `Effect.succeed` widens it to `string`). A key that gets past the types is checked with `Object.hasOwn`, so `constructor` is refused too.
- Put only links this caller may follow in `candidates`: authorise first, then choose.

The effect never fails. `source` is `"chosen"`, or `"fallback"` with a `reason`:

| `reason` | When |
|---|---|
| `timeout` | `choose` took longer than `timeoutMs` (default 1200) |
| `failed` / `defect` | `choose` failed, or threw |
| `declined` | `choose` answered `undefined` |
| `unknown_key` | the answer is not a key of `candidates` |
| `no_candidates` | `candidates` is empty; `choose` is not called |

Without a `fallback`, or with one that is not a candidate, `link` is `undefined` and the shaped response has no `next`. To let a model choose, see [Decisions](decision.md#2-choosing-a-hal-link).

## 4. CLI `--json` steering: `HeraCli.hal`

`HeraCli.hal.respond(ctx, payload, links, options)` shapes links only when the verb runs with `--json` (`ctx.isJson`); human output gets the bare payload.

`HeraCli.hal.resolveAction(body, { verbs, rel? })` follows `_links.next` (or the named `rel`) in a parsed `--json` response and returns the argv to run. It runs nothing itself. It resolves only when:

- the link decodes and names a `verb` (an `href`-only or `tool`-only link is refused as `not_verb`);
- the verb is in `verbs`, the caller's allowlist (otherwise `verb_not_allowed`);
- every argument renders as an argv word (otherwise `invalid_arg`).

Arguments render as `--key=value` for a string or finite number, bare `--key` for `true`, nothing for `false`, and the flag repeated for an array. `_` holds operands, placed after the verb words; an operand starting with `-` is refused, since a parser would read it as a flag. `null`, objects and nested arrays are refused.

```ts
import { Result } from "effect"
import { HeraCli } from "@sibylline-labs/hera/cli"

const response: unknown = JSON.parse(
  '{"id":"w1","_links":{"next":{"verb":"widget publish","args":{"_":["w1"],"dry":true}}}}',
)
const next = HeraCli.hal.resolveAction(response, { verbs: ["widget publish", "widget show"] })
if (Result.isSuccess(next)) {
  console.log(next.success.argv) // ["widget", "publish", "w1", "--dry"]
} else {
  console.error(next.failure.reason, next.failure.detail) // e.g. "verb_not_allowed"
}
```

Pass the argv to your CLI's own router or to a spawn as an array. Never join it into a string for a shell.

| Refusal | When |
|---|---|
| `no_links` | the body is not an object or has no `_links` |
| `invalid_links` | `_links` fails to decode |
| `no_rel` | the rel is absent |
| `not_verb` | the link names no `verb` |
| `verb_not_allowed` | the verb is not in `verbs` |
| `invalid_arg` | an argument cannot be an argv word |
