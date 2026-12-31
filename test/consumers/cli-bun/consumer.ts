export * as cli from "@sibylline-labs/hera/cli"
export * as core from "@sibylline-labs/hera/core"
export * as schema from "@sibylline-labs/hera/schema"
export * as tui from "@sibylline-labs/hera/tui"
export * as cliErrors from "@sibylline-labs/hera/cli/errors"
export * as cliManifest from "@sibylline-labs/hera/cli/manifest"
export * as cliPool from "@sibylline-labs/hera/cli/pool"
export * as cliFs from "@sibylline-labs/hera/cli/fs"
export * as cliProcess from "@sibylline-labs/hera/cli/process"
export * as cliRuntime from "@sibylline-labs/hera/cli/runtime"

import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { HeraCli } from "@sibylline-labs/hera/cli"
import { onProcessExit, onProcessSignal } from "../../../src/cli/process/process-events.js"

class BunConsumerStore extends Context.Service<BunConsumerStore, { readonly ok: boolean }>()(
  "bun-consumer/Store"
) {}

export const layeredBunConsumerVerb = HeraCli.verb({
  name: "bun-consumer-ok",
  layer: Layer.succeed(BunConsumerStore, { ok: true }),
  handler: () => Effect.map(Effect.service(BunConsumerStore), (s) => s.ok),
})

// @ts-expect-error a verb handler requiring BunConsumerStore without a layer is refused at compile time
export const unlayeredBunConsumerVerb = HeraCli.verb({
  name: "bun-consumer-missing-layer",
  handler: () => Effect.map(Effect.service(BunConsumerStore), (s) => s.ok),
})

type IsAny<T> = 0 extends 1 & T ? true : false

export const verifyExitSignature = () => {
  onProcessExit((code) => {
    const notAny: IsAny<typeof code> = false
    const numeric: number = code
    void notAny
    void numeric
  })
  onProcessSignal("SIGTERM", (sig) => {
    const notAny: IsAny<typeof sig> = false
    const signal: NodeJS.Signals = sig
    void notAny
    void signal
  })
}

// @ts-expect-error exit listener parameter stays strictly number (no cast hiding signature changes)
export const rejectBadExitParam = () => onProcessExit((code: string) => void code)

// @ts-expect-error signal listener parameter stays strictly NodeJS.Signals
export const rejectBadSignalParam = () => onProcessSignal("SIGTERM", (sig: number) => void sig)

// @ts-expect-error unknown signal name is rejected at compile time
export const rejectBadSignalName = () => onProcessSignal("NOT_A_SIGNAL", () => {})
