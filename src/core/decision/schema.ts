/**
 * What a decision request may hold and what it answers. The bounds sit inside the Decisions API's
 * own, so a request that decodes here is one the API accepts.
 */

import * as Schema from "effect/Schema"
import { closedRecord } from "../schema/index.js"

/** The model a client asks when its options name none. */
export const DECISION_DEFAULT_MODEL = "gemini-decision-1"
/** The deadline of one `ask`, everything included. */
export const DECISION_DEFAULT_TIMEOUT_MS = 1_200
/** The most UTF-8 bytes of `input`, counted after scrubbing. */
export const DECISION_INPUT_MAX_BYTES = 6 * 1024
export const DECISION_QUESTIONS_MAX = 20
export const DECISION_OPTIONS_MIN = 2
export const DECISION_OPTIONS_MAX = 255
export const DECISION_LEVELS_MAX = 10
const INSTRUCTIONS_MAX = 4_096
const DESCRIPTION_MAX = 1_024

/** A question id: the key its answer comes back under. */
const QuestionId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u))
/** An option id: printable ASCII with no space. */
const OptionId = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{1,128}$/u))
const Instructions = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(INSTRUCTIONS_MAX))
const Description = Schema.String.check(Schema.isMaxLength(DESCRIPTION_MAX))

/** Yes or no: answered with the probability of yes. */
export const HeraDecisionNoulQuestionSchema = Schema.Struct({
  type: Schema.Literal("noul"),
  instructions: Instructions,
  criteria: Schema.optionalKey(
    Schema.Struct({
      true_description: Schema.optionalKey(Description),
      false_description: Schema.optionalKey(Description),
    })
  ),
})

/** One of 2 to 255 exclusive options: `criteria` maps each option id to its description. */
export const HeraDecisionChoiceQuestionSchema = Schema.Struct({
  type: Schema.Literal("choice"),
  instructions: Instructions,
  criteria: closedRecord(OptionId, Description).check(
    Schema.isMinProperties(DECISION_OPTIONS_MIN),
    Schema.isMaxProperties(DECISION_OPTIONS_MAX)
  ),
})

/** A rating over 2 to 10 ordered levels: entry `i` of `criteria` describes score `i`. */
export const HeraDecisionScoreQuestionSchema = Schema.Struct({
  type: Schema.Literal("score"),
  instructions: Instructions,
  criteria: Schema.Array(Description.check(Schema.isMinLength(1))).check(
    Schema.isMinLength(DECISION_OPTIONS_MIN),
    Schema.isMaxLength(DECISION_LEVELS_MAX)
  ),
})

export const HeraDecisionQuestionSchema = Schema.Union([
  HeraDecisionNoulQuestionSchema,
  HeraDecisionChoiceQuestionSchema,
  HeraDecisionScoreQuestionSchema,
])
export type HeraDecisionQuestion = typeof HeraDecisionQuestionSchema.Type

export type HeraDecisionQuestions = Readonly<Record<string, HeraDecisionQuestion>>

/** 1 to 20 questions, each answered on its own over the shared input. */
export const HeraDecisionQuestionsSchema = closedRecord(QuestionId, HeraDecisionQuestionSchema).check(
  Schema.isMinProperties(1),
  Schema.isMaxProperties(DECISION_QUESTIONS_MAX)
)

export interface HeraDecisionNoulAnswer {
  readonly type: "noul"
  /** The calibrated probability of yes. */
  readonly probability: number
  readonly confidence: number
}

export interface HeraDecisionChoiceAnswer<Option extends string = string> {
  readonly type: "choice"
  /** The most probable option: always one of the question's own `criteria` keys. */
  readonly choice: Option
  readonly confidence: number
  readonly probabilities: Readonly<Record<string, number>>
}

export interface HeraDecisionScoreAnswer {
  readonly type: "score"
  /** The probability-weighted level, so it can fall between two. */
  readonly score: number
  readonly confidence: number
  readonly probabilities: Readonly<Record<string, number>>
}

export type HeraDecisionAnswer = HeraDecisionNoulAnswer | HeraDecisionChoiceAnswer | HeraDecisionScoreAnswer

/** The answer `Q` gets, a choice narrowed to that question's own option ids. */
export type HeraDecisionAnswerOf<Q extends HeraDecisionQuestion> = Q extends {
  readonly type: "choice"
  readonly criteria: infer Criteria
}
  ? HeraDecisionChoiceAnswer<Extract<keyof Criteria, string>>
  : Q extends { readonly type: "noul" }
    ? HeraDecisionNoulAnswer
    : HeraDecisionScoreAnswer

export type HeraDecisionAnswers<Qs extends HeraDecisionQuestions> = {
  readonly [Id in keyof Qs]: HeraDecisionAnswerOf<Qs[Id]>
}

/**
 * Why a decision failed open. A closed set that carries no input, upstream text or credential, so
 * it is safe to log.
 */
export type HeraDecisionFailOpenReason =
  | "unconfigured"
  | "invalid_request"
  | "input_too_large"
  | "input_redacted"
  | "timeout"
  | "rate_limited"
  | "blocked"
  | "refused"
  | "unavailable"
  | "invalid_answer"
  | "defect"

export interface HeraDecisionFailedOpen {
  readonly _tag: "FailedOpen"
  readonly reason: HeraDecisionFailOpenReason
}

export interface HeraDecisionDecided<Qs extends HeraDecisionQuestions> {
  readonly _tag: "Decided"
  /** One answer per question, under the question's id. */
  readonly answers: HeraDecisionAnswers<Qs>
  readonly inputTokens: number
}

export type HeraDecisionOutcome<Qs extends HeraDecisionQuestions> = HeraDecisionDecided<Qs> | HeraDecisionFailedOpen
