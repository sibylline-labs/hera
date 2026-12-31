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

import { HeraCli } from "@sibylline-labs/hera/cli"
import * as Effect from "effect/Effect"
import { onProcessExit, onProcessSignal } from "../../../src/cli/process/process-events.js"

export const shadowConsumerVerb = HeraCli.verb({
  name: "bun-shadow-consumer-ok",
  handler: () => Effect.succeed(true),
})

type IsAny<T> = 0 extends 1 & T ? true : false

export const verifyShadowSignature = () => {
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

// @ts-expect-error exit listener parameter stays strictly number under shadowed Process.on
export const rejectShadowExitParam = () => onProcessExit((code: string) => void code)

// @ts-expect-error signal listener parameter stays strictly NodeJS.Signals under shadowed Process.on
export const rejectShadowSignalParam = () => onProcessSignal("SIGTERM", (sig: number) => void sig)

// @ts-expect-error unknown signal name is rejected at compile time under shadowed Process.on
export const rejectShadowSignalName = () => onProcessSignal("NOT_A_SIGNAL", () => {})
