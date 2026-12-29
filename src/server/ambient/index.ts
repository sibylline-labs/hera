import { defineBurstWindow } from "./burst-window/define.js"
import { AMBIENT_BACKOFF_DEFAULTS, calibrateFloors } from "./permit/calibrate.js"
import { defineAmbientPermit } from "./permit/define.js"
import { defineAmbientParams } from "./params/define.js"
import { paramsToolContracts } from "./params/tool-contracts.js"

export type {
  AmbientConsumer,
  AmbientContextualiser,
  AmbientDecider,
  AmbientDecision,
  AmbientEscalator,
  AmbientEvent,
} from "./contracts.js"
export type {
  HeraBurstClaim,
  HeraBurstClaimed,
  HeraBurstEvent,
  HeraBurstMessage,
  HeraBurstStaged,
  HeraBurstWindowDefinition,
  HeraBurstWindowOptions,
  HeraClaimedBurst,
} from "./burst-window/types.js"
export type {
  HeraAmbientBackoff,
  HeraAmbientFeedback,
  HeraAmbientFloors,
  HeraAmbientPermitDefinition,
  HeraAmbientPermitOptions,
  HeraAmbientPolicy,
  HeraAmbientPostKind,
  HeraAmbientPosture,
  HeraAmbientPostureChange,
  HeraAmbientRange,
  HeraAmbientReserve,
  HeraAmbientReserved,
  HeraAmbientScope,
  HeraAmbientStep,
  HeraAmbientTrust,
  HeraClaimedProposal,
  HeraProposalOutcome,
  HeraProposalStatus,
} from "./permit/types.js"
export type {
  HeraAmbientParamDeclaration,
  HeraAmbientParamResolved,
  HeraAmbientParamsDefinition,
  HeraAmbientParamsOptions,
  HeraAmbientParamSpec,
  HeraAmbientParamState,
  HeraAmbientParamTarget,
  HeraAmbientParamValues,
} from "./params/types.js"
export { HeraAmbientParamError } from "./params/errors.js"
export { defineAmbientParams, paramsToolContracts }
export { HeraAmbientConfigError } from "./options.js"
export type { HeraAmbientReader, HeraAmbientTx } from "./types.js"

/** Event dedup, once-only claims and burst coalescing with lease-and-purge payloads. */
export const HeraBurstWindow = { define: defineBurstWindow } as const

/** Per-scope posture, daily budgets, once-only proposals and social backoff. */
export const HeraAmbientPermit = {
  define: defineAmbientPermit,
  calibrateFloors,
  BACKOFF_DEFAULTS: AMBIENT_BACKOFF_DEFAULTS,
} as const

/** Closed numeric control settings: org defaults, scope overrides, prompt block and tool contracts. */
export const HeraAmbientParams = {
  define: defineAmbientParams,
  toolContracts: paramsToolContracts,
} as const

/** The ambient primitives under one name: `HeraAmbient.burstWindow`, `.permit` and `.params`. */
export const HeraAmbient = {
  burstWindow: defineBurstWindow,
  permit: defineAmbientPermit,
  params: defineAmbientParams,
} as const
