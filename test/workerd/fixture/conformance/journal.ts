import * as Effect from "effect/Effect"

/** What the steps of each instance did, in order. It lives in the isolate, so a body run twice shows twice. */
const entries = new Map<string, Array<string>>()

export const append = (id: string, entry: string) =>
  Effect.sync(() => void entries.set(id, [...(entries.get(id) ?? []), entry]))

export const read = (id: string): ReadonlyArray<string> => entries.get(id) ?? []
