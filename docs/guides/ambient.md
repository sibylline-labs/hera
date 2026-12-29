# Ambient Agents (`HeraAmbient`, `@sibylline-labs/hera/ambient`)

An ambient agent watches a stream of events it was not asked about and, now and then, acts. `@sibylline-labs/hera/ambient` (`src/server/ambient/`, also exported from `@sibylline-labs/hera` and `@sibylline-labs/hera/server`) holds the stateful parts every such agent needs, over the SQLite of your own Durable Object:

| Export | What it keeps |
|---|---|
| `HeraAmbient.burstWindow` (`HeraBurstWindow.define`) | event dedup, once-only claims, bursts of messages, and raw text only until it has been judged |
| `HeraAmbient.permit` (`HeraAmbientPermit.define`) | each scope's posture and daily budgets, proposals that are confirmed at most once at a time, and floors that rise on bad feedback |
| `HeraAmbient.params` (`defineAmbientParams`) | closed numeric control settings from 0 to 100, an org default and per-scope overrides, a prompt block and tool contracts |
| `AmbientConsumer`, `AmbientContextualiser`, `AmbientDecider`, `AmbientEscalator` | types only: the shape of the pipeline around them |

No primitive opens a transaction, calls a model or arms an alarm. Each operation is a `SyncEffect` on your `db.transactSync` handle, so it commits with your own writes. `now` is always an argument, in epoch milliseconds. The subpath imports neither `cloudflare:workers` nor any optional peer.

---

## 1. Declaring the tables

Each primitive gives its tables as one `HeraMigration`, at the version you choose in your object's sequence. `tablePrefix` (default `ambient_burst` and `ambient_permit`) keeps two windows or permits of one object apart.

```ts
import type * as Effect from "effect/Effect";
import {
  Hera,
  HeraAmbient,
  type HeraBurstEvent,
  type HeraClaimedBurst,
  type HeraJobRegistry,
  type HeraJobScheduler,
} from "@sibylline-labs/hera";

const WINDOW = HeraAmbient.burstWindow({ quiescenceMs: 20_000, maxWindowMs: 120_000 });
const PERMIT = HeraAmbient.permit();

export class Watcher extends Hera.TenantDurableObject.configure({
  service: "watcher",
  migrations: [WINDOW.migration(1), PERMIT.migration(2)],
}) {
  static readonly jobs = {
    flush: (now: number, self: Watcher) => flush(self, now),
    expire: (now: number, self: Watcher) =>
      self.db.transactSync(function* (tx) {
        yield* PERMIT.expire(tx, now);
        return yield* PERMIT.nextExpiryAt(tx);
      }),
  } satisfies HeraJobRegistry<Watcher>;
  declare readonly jobs: HeraJobScheduler<keyof typeof Watcher.jobs>;

  /** One delivered event: staged, and the flush armed, in one transaction. */
  stage(event: HeraBurstEvent) {
    const { jobs } = this;
    const now = this.now();
    return this.db.transactSync(function* (tx) {
      const staged = yield* WINDOW.stage(tx, event, now);
      if (staged.status === "buffered") {
        yield* jobs.schedule("flush", staged.flushAt);
      }
      return staged;
    });
  }
}

/** One burst per pass: claimed, judged outside any transaction, then settled. */
const flush = Hera.fn("Watcher.flush")(function* (self: Watcher, now: number) {
  const { burst, purged } = yield* self.db.transactSync((tx) => WINDOW.claimDue(tx, now));
  if (purged > 0) {
    yield* self.logger.warn("watcher.burst_purged", { purged });
  }
  if (burst !== null) {
    yield* judge(burst);
    yield* self.db.transactSync((tx) => WINDOW.settle(tx, burst));
  }
  return yield* WINDOW.nextFlushAt(self.db);
});

declare const judge: (burst: HeraClaimedBurst) => Effect.Effect<void, Error>;
```

A job never moves later through `schedule`, so the first message's quiet time is when the job wakes. If the burst has been extended since, `claimDue` answers `null` and the job's answer, `nextFlushAt`, re-arms it. Hera's [composite alarm](durable-objects.md#4-the-composite-alarm) does the rest.

---

## 2. The burst window

`stage(tx, event, now)` answers one of:

| `status` | Meaning |
|---|---|
| `duplicate` | the `eventId` was seen before (`by: "event"`), or the claim it asked for is held (`by: "claim"`) |
| `buffered` | the message joined a burst that is due at `flushAt` |
| `accepted` | the event is new and carried no message; handle it now |

- **Dedup.** An event id is remembered for `dedupTtlMs` (default 1 day). Set it past your source's last redelivery. If your transaction rolls back, so does the dedup row, and the redelivery is processed.
- **Claims.** One message can arrive as several events with different ids. `event.claim` (`{ key, kind }`) or `claimOnce` grants each `(scope, key, kind)` once, also for `dedupTtlMs`.
- **Coalescing.** Messages join one burst per `(scope, thread)`. It flushes `quiescenceMs` after the last message, never past `maxWindowMs` after the first. The `maxMessages`th message flushes it at once, as does `message.immediate: true`, for a direct summon. A burst that is already due is never pushed back, and a full one takes no more messages: the next opens a new burst.
- **Lease and purge.** `claimDue` closes the oldest due burst and leases it for `leaseMs`. `settle` deletes it with its payloads. If the claimer dies, the lease lapses and the next `claimDue` hands the burst out again with a higher `attempt`. After `maxAttempts` leases it is deleted unsettled and counted in `purged`.
- **Fencing.** `settle` checks `id` and `attempt`. It answers `false` when the burst was re-leased or purged, so drop whatever that attempt decided.

Payloads are opaque strings, and Hera never parses, logs or truncates them. Bound their length where you read the source. `nextFlushAt` counts a leased burst at the end of its lease, so as long as the job runs at that time no payload outlives its window and `maxAttempts` leases.

---

## 3. The permit

Each scope (a channel, a repository, a project) has a posture:

| Posture | Allows |
|---|---|
| `shadow` (the default) | nothing nobody asked for; decide, and record what you would have done |
| `propose` | uninvited posts, and proposals that wait for a confirmation |
| `autonomous_safe` | also `autonomous` work, which you limit to what is safe without one |

A post somebody asked for needs no posture: see [Posts somebody asked for](#posts-somebody-asked-for).

### The trust boundary

Every decision takes `trust`: `internal`, `untrusted` or `external`. You classify it, because only the consumer knows what makes a scope external on its source, and Hera never stores it. Anything but `internal` reads `shadow`, whatever posture is stored: `policy` reports it, `reserve` refuses every kind with `reason: "trust"`, and `claimProposal` and `proposalStatus` answer `null`. When you cannot tell, pass `external`.

### Reserve, post, confirm, settle

```ts
import * as Effect from "effect/Effect";
import {
  Hera,
  HeraAmbient,
  type HeraAmbientTrust,
  type HeraClaimedProposal,
  type HeraSqlClient,
} from "@sibylline-labs/hera";

const PERMIT = HeraAmbient.permit({ defaults: { dailyUninvitedBudget: 2, dailyProposalBudget: 5 } });

declare const post: (scope: string, text: string) => Effect.Effect<{ readonly messageId: string }, Error>;
declare const runWork: (claim: HeraClaimedProposal) => Effect.Effect<{ readonly receipt: string }, Error>;

export const propose = Hera.fn("Ambient.propose")(function* (
  db: HeraSqlClient,
  scope: string,
  trust: HeraAmbientTrust,
  now: number,
) {
  const reserved = yield* db.transactSync((tx) =>
    PERMIT.reserve(tx, { scope, trust, kind: "proposal", workKind: "ticket", payload: "File the flaky test" }, now),
  );
  if (!reserved.granted) return reserved.reason;

  const sent = yield* Effect.result(post(scope, "Shall I file the flaky test?"));
  if (sent._tag === "Failure") {
    yield* db.transactSync((tx) => PERMIT.release(tx, reserved.id));
    return "not_posted" as const;
  }
  yield* db.transactSync((tx) => PERMIT.markPosted(tx, reserved.id, sent.success.messageId));
  return "posted" as const;
});

/** Someone confirmed the message `ref`. */
export const confirm = Hera.fn("Ambient.confirm")(function* (
  db: HeraSqlClient,
  scope: string,
  trust: HeraAmbientTrust,
  ref: string,
  now: number,
) {
  const claim = yield* db.transactSync((tx) => PERMIT.claimProposal(tx, { scope, trust, ref }, now));
  if (claim === null) return false; // another confirmation has it, or it is settled or expired

  const ran = yield* Effect.result(runWork(claim));
  const outcome = ran._tag === "Success" ? ran.success : null;
  return yield* db.transactSync((tx) => PERMIT.settleProposal(tx, claim, outcome));
});
```

- **`reserve`** re-reads the posture and the day's spend in the transaction that records the post, so nothing uninvited is granted after a mute commits. Budgets count per scope and UTC day: `uninvited` posts against `dailyUninvitedBudget`, `proposal` and `autonomous` against `dailyProposalBudget`. The invited kinds count against neither.
- **`markPosted`** records the id a reaction will name (`ref`, unique in its scope) and opens a proposal. **`release`** forgets a post that never went up and gives its budget back.
- **`claimProposal`** leases the proposal for `leaseMs`. Of any number of concurrent confirmations, one gets the claim and the rest get `null`. A lease that lapses may be claimed again, so a crashed run can be confirmed a second time: pass `claim.id` to the work as its idempotency key.
- **`proposalStatus`** reads the message `ref` without claiming it: `"open"` when a confirmation now would get the claim, `"claimed"` while another confirmation holds the lease, and `null` when it is no proposal, is settled or has expired. It writes nothing, so use it to tell a reaction on a live proposal from any other reaction, and still act only on a claim.
- **`settleProposal`** with a receipt deletes the payload; with `null` it re-opens the proposal. It answers `false` to a claimer whose lease was taken over.
- **`expire`** deletes the payload of every proposal left unsettled for `proposalTtlMs` (default 7 days), sparing a live claim. `reserve` and `claimProposal` run it too, but a quiet scope calls neither, so arm the `expire` job of §1 when you reserve: `jobs.schedule("expire", at)`, with `at` from `nextExpiryAt` in the same transaction.

### Posts somebody asked for

Two kinds answer a request from a person in the scope. `reserve` grants them in any posture, `shadow` included, with no budget, as long as the scope is `internal`:

| Kind | Use it for | After `markPosted` |
|---|---|---|
| `invited_proposal` | a proposal somebody asked the agent for; takes `workKind` and `payload` | waits for a confirmation, claimed and settled as any proposal |
| `invited_reply` | an answer to somebody who spoke to the agent | done; feedback on it still moves the scope |

```ts
import { Hera, HeraAmbient, type HeraAmbientTrust, type HeraSqlClient } from "@sibylline-labs/hera";

const WINDOW = HeraAmbient.burstWindow();
const PERMIT = HeraAmbient.permit();

/** A message as your source delivered it, its signature already checked. */
interface Delivery {
  readonly scope: string;
  readonly messageId: string;
  readonly authorIsPerson: boolean;
  readonly mentionsAgent: boolean;
}

export const reserveReply = Hera.fn("Ambient.reserveReply")(function* (
  db: HeraSqlClient,
  asked: Delivery,
  trust: HeraAmbientTrust,
  now: number,
) {
  if (!asked.authorIsPerson || !asked.mentionsAgent) return null; // nobody asked: reserve it as `uninvited`
  return yield* db.transactSync((tx) =>
    tx.gen(function* () {
      const claim = { scope: asked.scope, key: asked.messageId, kind: "invited" };
      if (!(yield* WINDOW.claimOnce(tx, claim, now))) return null; // this request already has its post
      return yield* PERMIT.reserve(tx, { scope: asked.scope, trust, kind: "invited_reply" }, now);
    }),
  );
});
```

Hera cannot check that anybody asked. An invited kind skips the posture and both budgets, so on a post nobody asked for it is a way around them. Before you reserve one, prove all of this from the event your source delivered, never from a model's output or from the text of the message:

- **A person asked.** The author is a member of the scope: not a bot, not the agent itself, not a schedule.
- **They asked the agent.** They mentioned it, wrote to it directly or replied to its post. A message the agent only overheard is `uninvited`, however much it reads like a question.
- **They asked here.** The request came from the scope you are posting to, and that scope is `internal` now.
- **This post is the answer, once.** One request gets one post. `claimOnce` on the request's message id, in the transaction that reserves, holds a redelivered event to that. It remembers a request for `dedupTtlMs`.

If any of these is missing, reserve `uninvited` or `proposal` and let the posture decide. A confirmation still guards the work: an invited proposal does nothing until somebody confirms it.

An invited post is recorded like any other, so `markPosted`, `release`, `recordFeedback` and `expire` work on it. `mute` does not stop one, since a muted scope reads `shadow`. An agent that must stay silent there even when spoken to reads `policy` first and stops on `posture: "shadow"`.

### Posture, mute and social backoff

`setPosture` stores a posture with its `actor` and resets the scope's floors and budgets, or sets the ones you pass, clamped to the bounds. `mute` puts the scope in `shadow` and keeps its floors. Run it in the transaction that receives the request.

The permit holds two floors for your decider to compare its scores with, `replyFloor` and `workFloor`. `recordFeedback` moves them once per post:

| Feedback | Floors | Daily uninvited budget |
|---|---|---|
| `positive` | −0.01 | unchanged |
| `negative` | +0.07 | −1 |
| `ignored` | +0.05 | −1 |

Every post moves `replyFloor` and the uninvited budget, invited ones included; only a proposal of either kind or autonomous work also moves `workFloor`. Feedback keeps the posture and its `actor`. In a scope nobody has set, it starts from the permit's defaults and leaves the scope in `shadow`. Nothing leaves its bounds (by default `replyFloor` 0.75 to 0.98, `workFloor` 0.8 to 0.98, the budget 0 to 10). With the default steps a budget that has reached 0 stays there until `setPosture`. `steps` and `bounds` change all of this, and a step that would loosen on bad feedback is refused. `HeraAmbientPermit.calibrateFloors` is the same arithmetic as a pure function.

A bad option throws `HeraAmbientConfigError` when the module loads.

---

## 4. Control settings

`HeraAmbient.params` declares a closed set of settings, each a whole number from 0 to 100: how chatty, how dry, how brief. A person can tune them in conversation or in a dashboard, and none of them is free text. A prompt receives only declared keys, whole numbers and the descriptions written in code, so there is nothing to inject.

```ts
import { Hera, HeraAmbient, type HeraAmbientTrust, type HeraSqlClient } from "@sibylline-labs/hera";

export const SETTINGS = HeraAmbient.params({
  chattiness: { default: 30, max: 80, description: "How often to speak unprompted" },
  humor: { default: 40, untrusted: 10, description: "How often a reply jokes" },
  brevity: { default: 60, min: 20, untrusted: 100, description: "How short replies are" },
});

/** The block that opens every model turn in `scope`. */
export const promptBlock = Hera.fn("Settings.prompt")(function* (
  db: HeraSqlClient,
  scope: string,
  trust: HeraAmbientTrust,
) {
  const values = yield* db.transactSync((tx) => SETTINGS.getAll(tx, { scope, trust }));
  return SETTINGS.formatPromptBlock(values);
});

/** "Turn the jokes down a bit", from a member of `scope`. */
export const lessHumor = (db: HeraSqlClient, scope: string, actor: string, now: number) =>
  db.transactSync((tx) =>
    SETTINGS.adjust(tx, { scope, trust: "internal" }, { key: "humor", delta: -10, actor }, now),
  );
```

`formatPromptBlock` writes one line per setting, sorted by key, so the same values always give the same bytes and the prompt cache holds:

```text
Control settings (0% to 100%):
- brevity: 60% (How short replies are)
- chattiness: 30% (How often to speak unprompted)
- humor: 40% (How often a reply jokes)
```

- **Resolution.** A scope reads its own override, else the org default (target `"org"`), else the declared `default`, rounded and held to `min` and `max`. A write to a scope changes that scope only; the org default moves only through `"org"`.
- **The untrusted ceiling.** A scope whose `trust` is not `internal` never reads above the setting's `untrusted` value (default 0), even below `min`, whichever level the value comes from. A write there is stored under the ceiling too, so the scope does not jump to that value if it later becomes `internal`.
- **Writes.** `set`, `adjust` (by `delta`, from the value in force) and `reset` (inherit again) each record `actor` and `now` and answer the value in force. `inspect` adds each value's source and last writer, for a dashboard. An undeclared key, `constructor` among them, or a number that is not finite fails with `HeraAmbientParamError` (`unknown_key`, `not_a_number`) and writes nothing.
- **Tools.** `paramsToolContracts(SETTINGS)` (`HeraAmbientParams.toolContracts`) gives `get_settings` and `set_setting`: names, descriptions and Effect Schema inputs whose `key` is closed to the declared keys. It has no handler and imports no agent host. Pass each to your host's tool builder (`Hera.agentTool` from `@sibylline-labs/hera/agent`, say) with a handler that takes the scope, its trust and the actor from the conversation, never from the model's input.

How a setting changes behaviour is yours to decide: map `chattiness` onto the permit's budget or floors, or leave a setting as prompt text alone.

---

## 5. The pipeline types

The types name the steps between an event and an action, cheapest first. Tier 0 is a decision gate that every burst passes. Tier 1 is a short turn that replies or words a proposal. Tier 2 is the confirmed work. They are types only: any model, queue or agent host can stand behind them.

```ts
import * as Effect from "effect/Effect";
import type {
  AmbientConsumer,
  AmbientContextualiser,
  AmbientDecider,
  AmbientEscalator,
} from "@sibylline-labs/hera/ambient";

interface ChatDelivery {
  readonly id: string;
  readonly room: string;
  readonly guests: number | undefined;
  readonly text: string;
}
interface Context {
  readonly transcript: string;
  readonly notes: ReadonlyArray<string>;
}
type Action = "reply" | "file_ticket";

declare const score: (context: Context) => Effect.Effect<{ readonly reply: number; readonly work: number }>;
declare const internalNotes: () => ReadonlyArray<string>;

export const consumer: AmbientConsumer<ChatDelivery> = {
  normalise: (raw) =>
    Effect.succeed({
      eventId: raw.id,
      scope: raw.room,
      trust: raw.guests === 0 ? "internal" : "external", // unknown is external
      message: { payload: raw.text },
    }),
};

export const contextualiser: AmbientContextualiser<Context> = {
  contextualise: (burst, trust) =>
    Effect.succeed({
      transcript: burst.messages.map((message) => message.payload).join("\n"),
      notes: trust === "internal" ? internalNotes() : [], // withheld here, not by a prompt
    }),
};

export const decider: AmbientDecider<Context, Action> = {
  decide: (context, policy) =>
    Effect.map(score(context), (scores) => {
      const action: Action | null =
        scores.work >= policy.workFloor ? "file_ticket" : scores.reply >= policy.replyFloor ? "reply" : null;
      return action === null || policy.posture === "shadow"
        ? { tier: 0, wouldHave: action }
        : { tier: 1, action };
    }),
};

export const escalator: AmbientEscalator<Context, Action, string> = {
  respond: (_context, action) => Effect.succeed(action === "reply" ? "Seen this before." : "Shall I file it?"),
  dispatch: (claimed) => Effect.succeed({ receipt: `ticket-${claimed.id}` }),
};
```

Trust and privacy stay with you. The consumer classifies the scope, and the contextualiser leaves out what that scope may not see before any model is called. `dispatch` takes a `HeraClaimedProposal`, which only `claimProposal` produces, so work starts from a confirmation.

---

## 6. Testing

Every primitive runs on the in-memory SQLite harness. Build the object with `makeTestDurableObjectState` from `@sibylline-labs/hera/testing/durable-object`, pass `now` explicitly, and drive the job with `setClock` and `alarm()` ([testing guide](testing.md)).
