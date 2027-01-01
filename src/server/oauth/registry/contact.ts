/**
 * The code that proves an app's contact address.
 *
 * Invariants:
 *  - It is stored as an HMAC over the object's name and the code, under the consumer's key.
 *  - It is spent in the transaction that makes the app active, and belongs to the address it was sent to.
 *  - Five wrong guesses end it, and an hour holds only so many codes, so making a new one earns no more.
 */
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { constantTimeEqual, HeraMac } from "../../../core/crypto/index.js"
import { HeraError } from "../../../core/errors/index.js"
import { SyncTx } from "../../durable-object/sql/sync-tx.js"
import { ClientAccessCodes } from "../codes.js"
import { APPS } from "./lifecycle.js"
import { type LiveApp, ownApp, type Scene, type Tx } from "./rows.js"

const HOUR_MS = 3_600_000
const CODE_TTL_MS = 300_000
const GUESSES_PER_CODE = 5
const MIN_KEY_LENGTH = 32
const CODES = 1_000_000
/** The largest multiple of `CODES` under 2^32. A draw at or above it would favour the low codes. */
const DRAW_LIMIT = Math.floor(2 ** 32 / CODES) * CODES

/** A uniform 6-digit code. */
export function drawCode(): string {
  for (;;) {
    const [draw = DRAW_LIMIT] = crypto.getRandomValues(new Uint32Array(1))
    if (draw < DRAW_LIMIT) return String(draw % CODES).padStart(6, "0")
  }
}

/** The hash of `code` for the object named `subject`. Fails with a 503 when the key is unset or short. */
export const hashCode = (key: Redacted.Redacted<string> | undefined, subject: string, code: string): Effect.Effect<string, HeraError> =>
  key === undefined || Redacted.value(key).length < MIN_KEY_LENGTH
    ? Effect.fail(HeraError.serviceUnavailable("Required secret is unconfigured", { code: "secret_unconfigured" }))
    : HeraMac.sign(key, `${subject}:${code}`)

/** Keeps a new code in place of the last, and answers the app it is for. */
export const keepCode = <Details>(
  tx: Tx,
  scene: Scene<Details>,
  input: { readonly owner: string; readonly id: string; readonly codeHash: string; readonly codesPerHour: number }
) =>
  SyncTx.gen(function* () {
    const { now } = scene
    const app = yield* ownApp(tx, scene.details, input.owner)
    if (app.status !== "pending_contact") return yield* ClientAccessCodes.make("contact_confirmed")
    yield* tx.exec("DELETE FROM code_sends WHERE at <= ?", [now - HOUR_MS])
    const sent = yield* tx.query<{ at: number }>("SELECT at FROM code_sends ORDER BY at")
    const [oldest] = sent
    if (oldest !== undefined && sent.length >= input.codesPerHour) {
      return yield* HeraError.rateLimited("Too many codes were sent for this app", {
        retryAfter: Math.max(1, Math.ceil((oldest.at + HOUR_MS - now) / 1000)),
      })
    }
    yield* tx.exec("INSERT INTO code_sends (id, at) VALUES (?, ?)", [input.id, now])
    yield* tx.exec(
      "INSERT OR REPLACE INTO contact_code (id, issue_id, code_hash, guesses, expires_at) VALUES (1, ?, ?, 0, ?)",
      [input.id, input.codeHash, now + CODE_TTL_MS]
    )
    return app
  })

/** Forgets a code that was never sent, and that it was made. */
export const withdrawCode = (tx: Tx, id: string) =>
  SyncTx.gen(function* () {
    yield* tx.exec("DELETE FROM contact_code WHERE issue_id = ?", [id])
    yield* tx.exec("DELETE FROM code_sends WHERE id = ?", [id])
    return { withdrawn: true as const }
  })

/**
 * Spends the code and answers the app, now active, or counts a wrong guess. A wrong guess is an answer
 * and not a failure, which would roll its count back.
 */
export const guess = <Details>(tx: Tx, scene: Scene<Details>, owner: string, codeHash: string) =>
  SyncTx.gen(function* () {
    const app = yield* ownApp(tx, scene.details, owner)
    const [held] = yield* tx.query<{ code_hash: string; guesses: number; expires_at: number }>(
      "SELECT code_hash, guesses, expires_at FROM contact_code WHERE id = 1"
    )
    if (held === undefined || held.expires_at <= scene.now) return "refused" as const
    if (!constantTimeEqual(codeHash, held.code_hash)) {
      if (held.guesses + 1 >= GUESSES_PER_CODE) {
        yield* tx.exec("DELETE FROM contact_code")
        return "locked" as const
      }
      yield* tx.exec("UPDATE contact_code SET guesses = guesses + 1 WHERE id = 1")
      return "refused" as const
    }
    yield* tx.exec("DELETE FROM contact_code")
    const { matched } = yield* APPS.transition(tx, 1, {
      from: ["pending_contact"],
      to: "active",
      set: { contact_verified_at: scene.now },
    })
    if (!matched) return "refused" as const
    yield* scene.jobs.schedule("settle", scene.now)
    return { ...app, status: "active" } satisfies LiveApp<Details>
  })
