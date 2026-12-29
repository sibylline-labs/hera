import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { DECISION_INPUT_MAX_BYTES, Hera, type HeraDecisionOptions, HeraHal } from "../src/index"

const URL_ = "https://decisions.test/v1beta/decisions"
const KEY = "test-key"
// Assembled at run time, so no source line holds a whole token.
const TOKEN = ["ghp", "a".repeat(36)].join("_")

const QUESTIONS = {
  ready: { type: "noul", instructions: "Is the draft ready?" },
  next: { type: "choice", instructions: "Which step is next?", criteria: { publish: "Publish it.", show: "Read it." } },
  quality: { type: "score", instructions: "How complete is it?", criteria: ["empty", "partial", "complete"] },
} as const

const ANSWERS = {
  ready: { type: "noul", noul: 0.9, confidence: 0.9 },
  next: { type: "choice", choice: "publish", confidence: 0.8, probabilities: { publish: 0.8, show: 0.2 } },
  quality: { type: "score", score: 1.7, confidence: 0.7, probabilities: { "0": 0, "1": 0.3, "2": 0.7 }, legend: {} },
}

type Fetch = typeof globalThis.fetch

const replying = (body: unknown, status = 200): Fetch =>
  (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as Fetch

/** Never settles and never looks at its signal; `signals` keeps each one for the test. */
function deafFetch() {
  const signals: AbortSignal[] = []
  const fetch = ((_url: string, init: RequestInit) => {
    if (init.signal) signals.push(init.signal)
    return new Promise<Response>(() => {})
  }) as unknown as Fetch
  return { fetch, signals }
}

const client = (options: Partial<HeraDecisionOptions>) =>
  Hera.decision({ url: URL_, apiKey: Redacted.make(KEY), ...options })

const askWith = (options: Partial<HeraDecisionOptions>, input = "The draft is approved.") =>
  Effect.runPromise(client(options).ask({ input, questions: QUESTIONS }))

describe("Hera.decision ask", () => {
  // admits: boundary-io: the upstream JSON is untyped, and the documented body, header and answer
  // shapes meet only here.
  it("posts the documented body and reads back all three answer types", async () => {
    const calls: Array<{ url: string; key: string | null; redirect: unknown; body: unknown }> = []
    const fetch = (async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers)
      calls.push({ url, key: headers.get("x-goog-api-key"), redirect: init.redirect, body: JSON.parse(String(init.body)) })
      return Response.json({ answers: ANSWERS, usage: { total_input_tokens: 191 } })
    }) as unknown as Fetch

    const outcome = await askWith({ fetch })

    expect(calls).toEqual([
      {
        url: URL_,
        key: KEY,
        redirect: "manual",
        body: { model: "gemini-decision-1", input: "The draft is approved.", questions: QUESTIONS },
      },
    ])
    expect(outcome).toEqual({
      _tag: "Decided",
      inputTokens: 191,
      answers: {
        ready: { type: "noul", probability: 0.9, confidence: 0.9 },
        next: ANSWERS.next,
        quality: { type: "score", score: 1.7, confidence: 0.7, probabilities: ANSWERS.quality.probabilities },
      },
    })
  })

  // admits: boundary-io: what leaves the process. The size check must count the scrubbed text, so
  // an input over the cap only because of a credential still goes, without it.
  it("scrubs input and question text before the size check and the request", async () => {
    let sent = ""
    const fetch = (async (_url: string, init: RequestInit) => {
      sent = String(init.body)
      return Response.json({ answers: { a: ANSWERS.ready } })
    }) as unknown as Fetch
    const filler = "x".repeat(DECISION_INPUT_MAX_BYTES - 20)
    const outcome = await Effect.runPromise(
      client({ fetch }).ask({
        input: `${filler} ${TOKEN}`,
        questions: { a: { type: "noul", instructions: `Is ${TOKEN} live?`, criteria: { true_description: TOKEN } } },
      })
    )
    expect(outcome._tag).toBe("Decided")
    expect(sent).not.toContain(TOKEN)
    expect(sent.match(/\[REDACTED\]/g)).toHaveLength(3)
  })

  // admits: algorithmic: each status, decode and pre-flight branch picks its own closed reason.
  it.each<[string, Partial<HeraDecisionOptions>, string]>([
    ["unconfigured", { apiKey: undefined }, "x"],
    ["unconfigured", { url: undefined }, "x"],
    ["unconfigured", { url: "http://decisions.test" }, "x"],
    ["invalid_request", {}, ""],
    ["input_too_large", {}, "é".repeat(DECISION_INPUT_MAX_BYTES / 2 + 1)],
    ["rate_limited", { fetch: replying("", 429) }, "x"],
    ["blocked", { fetch: replying({ error: { code: "safety", message: "m" } }, 400) }, "x"],
    ["blocked", { fetch: replying({ prompt_feedback: { block_reason: "SAFETY" } }) }, "x"],
    ["refused", { fetch: replying({ error: { code: "invalid_request" } }, 400) }, "x"],
    ["refused", { fetch: replying("", 403) }, "x"],
    ["unavailable", { fetch: replying("", 503) }, "x"],
    ["unavailable", { fetch: replying("", 302) }, "x"],
    ["invalid_answer", { fetch: replying("<html>") }, "x"],
    ["invalid_answer", { fetch: replying({ answers: { ready: ANSWERS.ready } }) }, "x"],
    ["invalid_answer", { fetch: replying({ answers: { ...ANSWERS, next: ANSWERS.ready } }) }, "x"],
    ["invalid_answer", { fetch: replying({ answers: { ...ANSWERS, next: { ...ANSWERS.next, choice: "toString" } } }) }, "x"],
    ["invalid_answer", { fetch: replying({ answers: { ...ANSWERS, ready: { ...ANSWERS.ready, noul: 2 } } }) }, "x"],
  ])("fails open as %s (%o)", async (reason, options, input) => {
    expect(await askWith({ fetch: replying("unexpected call", 500), ...options }, input)).toEqual({ _tag: "FailedOpen", reason })
  })

  // admits: algorithmic: 0 and 21 questions, a one-option choice and a bad id are all refused before
  // any request; effect's own record decoder would drop the bad id silently.
  it("refuses a question set the API would refuse, without calling it", async () => {
    let called = 0
    const ask = client({ fetch: (async () => (called++, new Response("{}"))) as unknown as Fetch }).ask
    const yes = { type: "noul", instructions: "Yes?" } as const
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`q${i}`, yes]))
    const one = { a: { type: "choice", instructions: "Pick.", criteria: { only: "" } } } as const
    for (const questions of [{}, many, one, { ok: yes, "not ok": yes }]) {
      expect(await Effect.runPromise(ask({ input: "x", questions }))).toEqual({ _tag: "FailedOpen", reason: "invalid_request" })
    }
    expect(called).toBe(0)
  })

  // admits: boundary-io: the deadline has to hold against a fetch that ignores its signal.
  it("answers at the deadline when fetch never settles, and aborts it", async () => {
    const { fetch, signals } = deafFetch()
    expect(await askWith({ fetch, timeoutMs: 30 })).toEqual({ _tag: "FailedOpen", reason: "timeout" })
    expect(signals.map((s) => s.aborted)).toEqual([true])
  })
})

describe("Hera.decision as a HAL chooser", () => {
  const candidates = {
    publish: { verb: "widget publish", args: { id: "w1" }, why: "The draft is ready." },
    show: { verb: "widget show", args: { id: "w1" }, why: "Read it again." },
  }
  const nextWith = (options: Partial<HeraDecisionOptions>) => {
    const decision = client(options)
    return Effect.runPromise(
      HeraHal.resolveNext({
        candidates,
        fallback: "show",
        choose: (criteria) =>
          decision
            .ask({ input: "Draft w1 is approved.", questions: { next: { type: "choice", instructions: "Which step?", criteria } } })
            .pipe(Effect.map((outcome) => (outcome._tag === "Decided" ? outcome.answers.next.choice : undefined))),
      })
    )
  }

  // admits: integration: the two modules meet only in a caller; a slow or failing model must still
  // yield the caller's static link, and a working one the link it hydrated.
  it("answers the chosen link, and the static fallback on a timeout or an error", async () => {
    const chosen = await nextWith({ fetch: replying({ answers: { next: ANSWERS.next } }) })
    expect(chosen).toEqual({ source: "chosen", key: "publish", link: candidates.publish })
    for (const options of [{ fetch: deafFetch().fetch, timeoutMs: 30 }, { fetch: replying("", 503) }]) {
      const next = await nextWith(options)
      expect(next).toEqual({ source: "fallback", key: "show", link: candidates.show, reason: "declined" })
    }
  })
})
