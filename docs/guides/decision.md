# Decisions (`Hera.decision`)

`Hera.decision` (`src/core/decision/`, exported from `@sibylline-labs/hera/core` and `@sibylline-labs/hera`) asks a Gemini Decision model typed questions about a short text and answers calibrated probabilities. Use it to route, classify or rank where a fixed rule already gives a safe answer. It holds no state between calls.

---

## 1. Asking

```ts
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import { Hera } from "@sibylline-labs/hera"

const triage = (apiKey: Redacted.Redacted<string> | undefined, message: string) =>
  Hera.decision({ url: "https://generativelanguage.googleapis.com/v1beta/decisions", apiKey })
    .ask({
      input: message,
      questions: {
        urgent: { type: "noul", instructions: "Does the sender need an answer today?" },
        queue: {
          type: "choice",
          instructions: "Which queue should take this message?",
          criteria: { billing: "Payments and refunds.", general: "Anything else." },
        },
      },
    })
    .pipe(
      Effect.map((outcome) =>
        outcome._tag === "Decided" && outcome.answers.queue.confidence >= 0.7
          ? outcome.answers.queue.choice // "billing" | "general"
          : "general",
      ),
    )
```

| Question | `criteria` | Answer |
|---|---|---|
| `noul` | optional `true_description`, `false_description` | `probability` of yes |
| `choice` | 2 to 255 options, id to description | `choice`, one of those ids, and `probabilities` |
| `score` | 2 to 10 level descriptions, lowest first | `score`, the expected level, and `probabilities` |

Every answer has a `confidence` from 0 to 1. Pick your own floor for it: a low-confidence answer is still `Decided`.

| Option | Default | |
|---|---|---|
| `url` | required | the full https URL of the `decisions` endpoint, direct or through a gateway |
| `apiKey` | required | `Redacted`, sent as `x-goog-api-key` to `url` only; redirects are refused |
| `headers` | none | extra headers, such as a gateway token |
| `model` | `gemini-decision-1` | `gemini-decision-2` takes the same requests; check your confidence floors when you change it |
| `timeoutMs` | 1200 | the deadline of the whole call |
| `secretShapes` | none | more credential patterns to scrub |

A request holds 1 to 20 questions. `input` is at most 6 KiB of UTF-8, counted after scrubbing; it is refused when longer, never cut. `instructions` is at most 4096 characters and each description 1024.

### What is sent

`input`, `instructions` and descriptions are scrubbed of credentials (Hera's shapes and `GITLEAKS_SHAPES`). Question ids and option ids are sent as written, so keep them neutral. Scrubbing removes credentials, not names, addresses or other personal data: leave those out of `input` yourself.

## 2. Choosing a HAL link

[`HeraHal.resolveNext`](hal.md#3-choosing-next-at-run-time-herahalresolvenext) hands `choose` the criteria of a `choice` question, so the two fit together. The model picks a key; the link is always one you built.

```ts
import * as Effect from "effect/Effect"
import type { HeraDecisionClient } from "@sibylline-labs/hera"
import { HeraHal } from "@sibylline-labs/hera/hal"

const nextStep = (decision: HeraDecisionClient, summary: string) =>
  HeraHal.resolveNext({
    candidates: {
      publish: { verb: "widget publish", args: { id: "w1" }, why: "The draft is approved." },
      show: { verb: "widget show", args: { id: "w1" }, why: "Read the draft again." },
    },
    fallback: "show",
    choose: (criteria) =>
      decision
        .ask({ input: summary, questions: { next: { type: "choice", instructions: "Which step comes next?", criteria } } })
        .pipe(Effect.map((outcome) => (outcome._tag === "Decided" ? outcome.answers.next.choice : undefined))),
  })
```

A choice needs two options. With one candidate `ask` answers `invalid_request`, and `resolveNext` takes the fallback.

## 3. Failing open

`ask` never fails and never retries. Anything but a full set of valid answers is `{ _tag: "FailedOpen", reason }`, and your fixed rule decides. `reason` holds no input and no upstream text, so it is safe to log.

| `reason` | When |
|---|---|
| `unconfigured` | no `apiKey`, or `url` is missing or not https |
| `invalid_request` | empty `input`, or questions outside the bounds above |
| `input_too_large` | `input` is over 6 KiB once scrubbed |
| `input_redacted` | scrubbing replaced the whole `input` |
| `timeout` | no answer within `timeoutMs` |
| `rate_limited` | HTTP 429 |
| `blocked` | the model's content filter refused the input |
| `refused` | another 4xx, such as a bad key or an unknown model |
| `unavailable` | a 5xx, a redirect, a network failure or a reply over 1 MiB |
| `invalid_answer` | a reply that is not JSON, misses a question or names an option you did not offer |
| `defect` | an unexpected throw, such as from a `questions` getter |

The first four are decided before any request is made. Do not use a decision to grant access or to spend: a caller that must refuse on doubt needs a rule that fails closed.
