/** The Decisions API wire: the scrubbed request body, and a reply read back against its questions. */

import * as Schema from "effect/Schema"
import { decodeResult } from "../schema/index.js"
import type { HeraDecisionAnswer, HeraDecisionQuestion, HeraDecisionQuestions } from "./schema.js"

/** A question with every free-text field passed through `scrub`; ids are left as written. */
function scrubQuestion(question: HeraDecisionQuestion, scrub: (text: string) => string): HeraDecisionQuestion {
  const instructions = scrub(question.instructions)
  const scrubValues = (record: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(record).map(([key, text]) => [key, scrub(text)]))
  switch (question.type) {
    case "noul":
      return question.criteria === undefined
        ? { type: "noul", instructions }
        : { type: "noul", instructions, criteria: scrubValues(question.criteria) }
    case "choice":
      return { type: "choice", instructions, criteria: scrubValues(question.criteria) }
    case "score":
      return { type: "score", instructions, criteria: question.criteria.map(scrub) }
  }
}

/** The request body. `input` arrives scrubbed; question text is scrubbed here. */
export function requestBody(
  model: string,
  input: string,
  questions: HeraDecisionQuestions,
  scrub: (text: string) => string
): string {
  const scrubbed = Object.entries(questions).map(([id, question]) => [id, scrubQuestion(question, scrub)] as const)
  return JSON.stringify({ model, input, questions: Object.fromEntries(scrubbed) })
}

const Probability = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
const Probabilities = Schema.Record(Schema.String, Probability)

const WireAnswer = Schema.Union([
  Schema.Struct({ type: Schema.Literal("noul"), noul: Probability, confidence: Probability }),
  Schema.Struct({
    type: Schema.Literal("choice"),
    choice: Schema.String,
    confidence: Probability,
    probabilities: Probabilities,
  }),
  Schema.Struct({
    type: Schema.Literal("score"),
    score: Schema.Finite,
    confidence: Probability,
    probabilities: Probabilities,
  }),
])

const WireReply = Schema.Struct({
  answers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  usage: Schema.optionalKey(Schema.Struct({ total_input_tokens: Schema.optionalKey(Schema.Finite) })),
  prompt_feedback: Schema.optionalKey(Schema.Struct({ block_reason: Schema.optionalKey(Schema.String) })),
})

const WireError = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })

const BLOCKED_CODES: ReadonlySet<string> = new Set([
  "safety",
  "prohibited_content",
  "blocklist",
  "image_safety",
  "content_blocked",
])

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** True when a 400's body names a content block, not a malformed request. */
export function isBlockedBody(body: string | undefined): boolean {
  const decoded = decodeResult(WireError, parseJson(body ?? ""))
  return decoded._tag === "Success" && BLOCKED_CODES.has(decoded.success.error.code)
}

/** The answer `question` asked for, or `undefined` for another type or an option it never offered. */
function answerTo(question: HeraDecisionQuestion, raw: unknown): HeraDecisionAnswer | undefined {
  const decoded = decodeResult(WireAnswer, raw)
  if (decoded._tag === "Failure") return undefined
  const answer = decoded.success
  switch (answer.type) {
    case "noul":
      return question.type === "noul"
        ? { type: "noul", probability: answer.noul, confidence: answer.confidence }
        : undefined
    case "choice":
      return question.type === "choice" && Object.hasOwn(question.criteria, answer.choice) ? answer : undefined
    case "score":
      return question.type === "score" ? answer : undefined
  }
}

export type ReadReply =
  | { readonly ok: true; readonly answers: Readonly<Record<string, HeraDecisionAnswer>>; readonly inputTokens: number }
  | { readonly ok: false; readonly reason: "blocked" | "invalid_answer" }

/** A 2xx reply against the questions it answers: every question answered as asked, or none. */
export function readReply(text: string, questions: HeraDecisionQuestions): ReadReply {
  const reply = decodeResult(WireReply, parseJson(text))
  if (reply._tag === "Failure") return { ok: false, reason: "invalid_answer" }
  if (reply.success.prompt_feedback?.block_reason !== undefined) return { ok: false, reason: "blocked" }
  const raw = reply.success.answers ?? {}
  const answers: Array<readonly [string, HeraDecisionAnswer]> = []
  for (const [id, question] of Object.entries(questions)) {
    const answer = Object.hasOwn(raw, id) ? answerTo(question, raw[id]) : undefined
    if (answer === undefined) return { ok: false, reason: "invalid_answer" }
    answers.push([id, answer])
  }
  return {
    ok: true,
    answers: Object.fromEntries(answers),
    inputTokens: Math.max(0, Math.trunc(reply.success.usage?.total_input_tokens ?? 0)),
  }
}
