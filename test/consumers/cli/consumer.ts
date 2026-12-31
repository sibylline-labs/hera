export * as cli from "@sibylline-labs/hera/cli"
export * as core from "@sibylline-labs/hera/core"
export * as tui from "@sibylline-labs/hera/tui"
export * as objectStore from "@sibylline-labs/hera/object-store"
export * as cliErrors from "@sibylline-labs/hera/cli/errors"
export * as cliManifest from "@sibylline-labs/hera/cli/manifest"
export * as cliPool from "@sibylline-labs/hera/cli/pool"
export * as cliFs from "@sibylline-labs/hera/cli/fs"
export * as cliProcess from "@sibylline-labs/hera/cli/process"
export * as cliRuntime from "@sibylline-labs/hera/cli/runtime"

import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { HeraCli, fn, type DirLockOptions } from "@sibylline-labs/hera/cli"
import type { RedactionClass } from "@sibylline-labs/hera/cli/errors"
import type { DirLockOptions as FsDirLockOptions } from "@sibylline-labs/hera/cli/fs"

class ConsumerStore extends Context.Service<ConsumerStore, { readonly ok: boolean }>()(
  "consumer/Store"
) {}

export const layeredConsumerVerb = HeraCli.verb({
  name: "consumer-ok",
  layer: Layer.succeed(ConsumerStore, { ok: true }),
  handler: () => Effect.map(Effect.service(ConsumerStore), (s) => s.ok),
})

// @ts-expect-error a verb handler requiring ConsumerStore without a layer is refused at compile time
export const unlayeredConsumerVerb = HeraCli.verb({
  name: "consumer-missing-layer",
  handler: () => Effect.map(Effect.service(ConsumerStore), (s) => s.ok),
})

// A missing or extra key fails tsc: RedactionClass is exactly eris outbound-scan's 13 classes.
export const redactionClasses: Record<RedactionClass, true> = {
  pem: true,
  jwt: true,
  "sib-token": true,
  "sibdc-code": true,
  "aws-key": true,
  "github-token": true,
  "slack-token": true,
  "google-api-key": true,
  "sk-key": true,
  "auth-header": true,
  "gcp-private-key": true,
  "conn-string": true,
  assignment: true,
}

export const validDirLockOpts: FsDirLockOptions = {
  lockName: "daemon.lock",
  maxAgeMs: Number.MAX_SAFE_INTEGER,
  isHolderLive: (pid: number) => pid > 0,
}

export const undefinedPredicateDirLockOpts: DirLockOptions = {
  isHolderLive: undefined,
}

export const invalidDirLockOpts: FsDirLockOptions = {
  // @ts-expect-error isHolderLive must return boolean
  isHolderLive: () => "yes",
}

export const arglessConsumerFnVerb = HeraCli.verb({
  name: "consumer-fn-status",
  handler: fn("ConsumerCli.status")(function* (args, ctx) {
    // @ts-expect-error argless verb args is undefined, never any
    const badArgs: number = args
    // @ts-expect-error ctx is HeraCliCtxShape, never any
    const badCtx: number = ctx
    void [badArgs, badCtx]
    ctx.stdout("ok\n")
    return yield* Effect.void
  }),
})
