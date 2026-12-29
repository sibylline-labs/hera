/**
 * `Hera.decision`: a stateless client for the Gemini Decisions API. One `ask` is one POST that
 * answers 1 to 20 typed questions over a shared input.
 *
 * Invariants:
 *  - It fails open: `ask` has no error channel. Every way a call can go wrong is a `FailedOpen` with
 *    a closed `reason`, so the caller's deterministic path is a branch it has to write.
 *  - One attempt under one deadline (`timeoutMs`), held even when `fetch` ignores its signal.
 *  - `input`, instructions and criteria are scrubbed of credentials before the size check and before
 *    anything is sent. Question and option ids go as written.
 *  - The key goes only to `url`, which must be https, and a redirect is refused.
 *  - The client holds no state between calls and logs nothing.
 */

import type * as Redacted from "effect/Redacted"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { HttpHeaderValue } from "../http/body-reader.js"
import { request } from "../http/client.js"
import type { HeraHttpError, RateLimitedError } from "../http/errors.js"
import { GITLEAKS_SHAPES } from "../logger/gitleaks.js"
import { scrubLogString } from "../logger/redaction.js"
import { REDACTED_VALUE } from "../logger/types.js"
import { decodeResult } from "../schema/index.js"
import {
  DECISION_DEFAULT_MODEL,
  DECISION_DEFAULT_TIMEOUT_MS,
  DECISION_INPUT_MAX_BYTES,
  type HeraDecisionAnswers,
  type HeraDecisionFailedOpen,
  type HeraDecisionFailOpenReason,
  type HeraDecisionOutcome,
  type HeraDecisionQuestions,
  HeraDecisionQuestionsSchema,
} from "./schema.js"
import { isBlockedBody, readReply, requestBody } from "./wire.js"

/** Holds 20 questions of 255 options with their probabilities. */
const MAX_REPLY_BYTES = 1024 * 1024

export interface HeraDecisionOptions {
  /** The full https URL of the `decisions` endpoint, direct or through a gateway. */
  readonly url: string | undefined
  /** Sent as `x-goog-api-key`. Absent, every `ask` fails open as `unconfigured`. */
  readonly apiKey: Redacted.Redacted<string> | undefined
  /** Extra headers, such as a gateway's own token. */
  readonly headers?: Readonly<Record<string, HttpHeaderValue | undefined>> | undefined
  /** Default `gemini-decision-1`. */
  readonly model?: string | undefined
  /** Default 1200. */
  readonly timeoutMs?: number | undefined
  /** Credential shapes to scrub, on top of Hera's own and `GITLEAKS_SHAPES`. */
  readonly secretShapes?: ReadonlyArray<RegExp> | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
}

export interface HeraDecisionRequest<Qs extends HeraDecisionQuestions> {
  /** The context every question reads: at most 6 KiB of UTF-8 once scrubbed. */
  readonly input: string
  readonly questions: Qs
}

export interface HeraDecisionClient {
  readonly ask: <const Qs extends HeraDecisionQuestions>(
    request: HeraDecisionRequest<Qs>
  ) => Effect.Effect<HeraDecisionOutcome<Qs>>
}

const failOpen = (reason: HeraDecisionFailOpenReason): HeraDecisionFailedOpen => ({ _tag: "FailedOpen", reason })

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:"
  } catch {
    return false
  }
}

function reasonOf(error: HeraHttpError | RateLimitedError): HeraDecisionFailOpenReason {
  if (error._tag === "RateLimitedError") return "rate_limited"
  if (error.reason === "Timeout") return "timeout"
  if (error.reason !== "HttpStatusError") return "unavailable"
  const status = error.status ?? 0
  if (status === 400 && isBlockedBody(error.body)) return "blocked"
  return status >= 400 && status < 500 ? "refused" : "unavailable"
}

export function decision(options: HeraDecisionOptions): HeraDecisionClient {
  const { apiKey, headers, fetch } = options
  const url = options.url?.trim() ?? ""
  const model = options.model ?? DECISION_DEFAULT_MODEL
  const timeoutMs = options.timeoutMs ?? DECISION_DEFAULT_TIMEOUT_MS
  const secretShapes = [...GITLEAKS_SHAPES, ...(options.secretShapes ?? [])]
  const scrub = (text: string): string => scrubLogString(text, { secretShapes })

  const attempt = <Qs extends HeraDecisionQuestions>(
    asked: HeraDecisionRequest<Qs>
  ): Effect.Effect<HeraDecisionOutcome<Qs>> => {
    if (apiKey === undefined || !isHttps(url)) return Effect.succeed(failOpen("unconfigured"))
    const decoded = decodeResult(HeraDecisionQuestionsSchema, asked.questions)
    if (decoded._tag === "Failure" || asked.input === "") return Effect.succeed(failOpen("invalid_request"))
    const questions = decoded.success
    const input = scrub(asked.input)
    // Scrubbed whole: nothing is left to decide on.
    if (input === REDACTED_VALUE) return Effect.succeed(failOpen("input_redacted"))
    if (new TextEncoder().encode(input).byteLength > DECISION_INPUT_MAX_BYTES) {
      return Effect.succeed(failOpen("input_too_large"))
    }
    return request({
      url,
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "x-goog-api-key": apiKey },
      body: requestBody(model, input, questions, scrub),
      timeoutMs,
      maxBytes: MAX_REPLY_BYTES,
      redirect: "refuse",
      fetch,
    }).pipe(
      Effect.map((res): HeraDecisionOutcome<Qs> => {
        const reply = readReply(res.text, questions)
        return reply.ok
          ? { _tag: "Decided", answers: reply.answers as HeraDecisionAnswers<Qs>, inputTokens: reply.inputTokens }
          : failOpen(reply.reason)
      }),
      Effect.catch((error) => Effect.succeed(failOpen(reasonOf(error))))
    )
  }

  return {
    ask: (asked) =>
      Effect.suspend(() => attempt(asked)).pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.map(Option.getOrElse(() => failOpen("timeout"))),
        Effect.catchDefect(() => Effect.succeed(failOpen("defect")))
      ),
  }
}
