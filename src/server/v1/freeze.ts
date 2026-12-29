import type {
  ClientSpec,
  DoorMintsSpec,
  DoorSpec,
  TransitionSpec,
} from "../../core/v1/descriptors.js"
import { resolveWireSrn } from "../../core/v1/envelope.js"
import { isSrnKindV1, isValidEnvSlug } from "../../core/v1/srn.js"
import { freezeTrustAnchor } from "../../core/v1/types.js"

function freezeEnvScope(env: string | ReadonlyArray<string>): string | ReadonlyArray<string> {
  if (typeof env === "string") {
    if (!isValidEnvSlug(env)) {
      throw new TypeError(`Invalid environment slug "${env}"`)
    }
    return env
  }
  for (const item of env) {
    if (!isValidEnvSlug(item)) {
      throw new TypeError(`Invalid environment slug "${item}"`)
    }
  }
  return Object.freeze([...env])
}

/** Validates and deeply freezes a `TransitionSpec` for server runtime wrappers (`verifier`). */
export function freezeTransitionSpec<const T extends TransitionSpec>(spec: T): T {
  if (spec.name.trim().length === 0) {
    throw new TypeError("verifier: transition name must be a non-empty string")
  }
  if (spec.from.length === 0) {
    throw new TypeError(`verifier("${spec.name}"): from must declare at least one input SRN`)
  }
  const frozenAnchor = freezeTrustAnchor(spec.anchor)
  const frozenEnv = spec.env === undefined ? undefined : freezeEnvScope(spec.env)
  return Object.freeze({
    ...spec,
    from: Object.freeze([...spec.from]),
    anchor: frozenAnchor,
    ...(frozenEnv === undefined ? {} : { env: frozenEnv }),
  }) as T
}

function freezeDoorMint(doorName: string, mint: DoorMintsSpec): DoorMintsSpec {
  if (mint.from.length === 0) {
    throw new TypeError(`defineDoor("${doorName}"): mints.from must declare at least one input SRN`)
  }
  return Object.freeze({
    from: Object.freeze([...mint.from]),
    to: mint.to,
    anchor: freezeTrustAnchor(mint.anchor),
    ...(mint.env === undefined ? {} : { env: freezeEnvScope(mint.env) }),
  })
}

/** Validates and deeply freezes a `DoorSpec` for server runtime wrappers (`doorRouter`, `queueDoor`). */
export function freezeDoorSpec<const D extends DoorSpec>(spec: D): D {
  if (spec.door.trim().length === 0) {
    throw new TypeError("door: door name must be a non-empty string")
  }
  if (spec.open !== undefined && spec.open.because.trim().length === 0) {
    throw new TypeError(`door("${spec.door}"): open.because must be non-empty`)
  }
  const normalizedEnv =
    spec.envelope === undefined ? undefined : resolveWireSrn(spec.envelope)
  if (normalizedEnv !== undefined && !isSrnKindV1(normalizedEnv, "wire")) {
    throw new TypeError(`door("${spec.door}"): envelope "${normalizedEnv}" must be srn:wire:...`)
  }
  const frozenMints =
    spec.mints === undefined
      ? undefined
      : Array.isArray(spec.mints)
        ? Object.freeze(
            (spec.mints as ReadonlyArray<DoorMintsSpec>).map((m) => freezeDoorMint(spec.door, m))
          )
        : freezeDoorMint(spec.door, spec.mints as DoorMintsSpec)

  return Object.freeze({
    ...spec,
    accepts: Object.freeze([...spec.accepts]),
    ...(spec.returns === undefined ? {} : { returns: Object.freeze([...spec.returns]) }),
    ...(normalizedEnv === undefined ? {} : { envelope: normalizedEnv }),
    ...(spec.guards === undefined ? {} : { guards: Object.freeze([...spec.guards]) }),
    ...(spec.open === undefined ? {} : { open: Object.freeze({ ...spec.open }) }),
    ...(frozenMints === undefined ? {} : { mints: frozenMints }),
    ...(spec.calls === undefined ? {} : { calls: Object.freeze({ ...spec.calls }) }),
  }) as D
}

/** Validates and deeply freezes a `ClientSpec` for server runtime wrappers (`bffClient`, `rpcBoundary`, `queueClient`). */
export function freezeClientSpec<const C extends ClientSpec>(spec: C): C {
  if (spec.open !== undefined && spec.open.because.trim().length === 0) {
    throw new TypeError(`client("${spec.to}"): open.because must be non-empty`)
  }
  const normalizedEnv =
    spec.envelope === undefined ? undefined : resolveWireSrn(spec.envelope)
  if (normalizedEnv !== undefined && !isSrnKindV1(normalizedEnv, "wire")) {
    throw new TypeError(`client("${spec.to}"): envelope "${normalizedEnv}" must be srn:wire:...`)
  }
  return Object.freeze({
    ...spec,
    ...(normalizedEnv === undefined ? {} : { envelope: normalizedEnv }),
    ...(spec.guards === undefined ? {} : { guards: Object.freeze([...spec.guards]) }),
    ...(spec.open === undefined ? {} : { open: Object.freeze({ ...spec.open }) }),
    ...(spec.in === undefined ? {} : { in: Object.freeze([...spec.in]) }),
    ...(spec.out === undefined ? {} : { out: Object.freeze([...spec.out]) }),
    ...(spec.calls === undefined ? {} : { calls: Object.freeze({ ...spec.calls }) }),
  }) as C
}
