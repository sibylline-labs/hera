/**
 * Flat Surface Resource Name (SRN) grammar for Pragma 1.0.0-alpha1.
 *
 * Eight flat schemes (owned by `@sibylline-labs/pragma`; synchronized here):
 *   srn:svc:<service>
 *   srn:door:<service>/<door>
 *   srn:res:<provider>/<type>[/<id>]
 *   srn:obj:<owner>/<name>[#<state>][@<ver>]
 *   srn:wire:<owner>/<name>[@<ver>]
 *   srn:secret:<owner>/<name>
 *   srn:flag:<owner>/<name>
 *   srn:config:<owner>/<name>
 */

export const V1_SRN_MAX_LENGTH = 256 as const

/** Reserved entry object SRN for opaque HTTP proxy passthroughs. */
export const OPAQUE_HTTP_RAW_SRN = "srn:obj:http/raw@1" as const

export const V1_SRN_KINDS = [
  "svc",
  "door",
  "res",
  "obj",
  "wire",
  "secret",
  "flag",
  "config",
] as const

export type V1SrnKind = (typeof V1_SRN_KINDS)[number]

/** Valid deployment environment slug (`env` is a node/edge dimension, never an SRN segment). */
export const V1_ENV_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export type SvcSrn = `srn:svc:${string}`
export type DoorSrn = `srn:door:${string}/${string}`
export type ResSrn = `srn:res:${string}/${string}`
export type ObjSrn = `srn:obj:${string}/${string}`
export type WireSrn = `srn:wire:${string}/${string}`
export type SecretSrn = `srn:secret:${string}/${string}`
export type FlagSrn = `srn:flag:${string}/${string}`
export type ConfigSrn = `srn:config:${string}/${string}`

export type AnySrn =
  | SvcSrn
  | DoorSrn
  | ResSrn
  | ObjSrn
  | WireSrn
  | SecretSrn
  | FlagSrn
  | ConfigSrn

export type ParsedSrnV1 =
  | { readonly raw: SvcSrn; readonly kind: "svc"; readonly owner: string; readonly service: string }
  | {
      readonly raw: DoorSrn
      readonly kind: "door"
      readonly owner: string
      readonly service: string
      readonly door: string
    }
  | {
      readonly raw: ResSrn
      readonly kind: "res"
      readonly owner: string
      readonly provider: string
      readonly resourceType: string
      readonly resourceId?: string
    }
  | {
      readonly raw: ObjSrn
      readonly kind: "obj"
      readonly owner: string
      readonly name: string
      readonly state?: string
      readonly version?: string
    }
  | {
      readonly raw: WireSrn
      readonly kind: "wire"
      readonly owner: string
      readonly name: string
      readonly version?: string
    }
  | { readonly raw: SecretSrn; readonly kind: "secret"; readonly owner: string; readonly name: string }
  | { readonly raw: FlagSrn; readonly kind: "flag"; readonly owner: string; readonly name: string }
  | { readonly raw: ConfigSrn; readonly kind: "config"; readonly owner: string; readonly name: string }

/**
 * Formats an object base ID (`srn:obj:<owner>/<name>[@<ver>]`) and state name into the canonical
 * state SRN `srn:obj:<owner>/<name>#<state>[@<ver>]`. Empty state `""` preserves stateless URIs.
 */
export type ObjStateSrn<Id extends ObjSrn, State extends string> =
  [State] extends [""]
    ? Id
    : Id extends `${infer Base}@${infer Ver}`
      ? `${Base}#${State}@${Ver}`
      : `${Id}#${State}`

/**
 * Parses a state-bearing object SRN back into its base object ID and state name.
 */
export type ParseObjStateSrn<S extends ObjSrn> =
  S extends `srn:obj:${infer Owner}/${infer Name}#${infer State}@${infer Ver}`
    ? { readonly id: `srn:obj:${Owner}/${Name}@${Ver}`; readonly state: State }
    : S extends `srn:obj:${infer Owner}/${infer Name}#${infer State}`
      ? { readonly id: `srn:obj:${Owner}/${Name}`; readonly state: State }
      : { readonly id: S; readonly state: "" }

const OWNER_SEG = "[a-z0-9][a-z0-9_.-]*"
const NAME_SEG = "[A-Za-z0-9][A-Za-z0-9_.-]*"
const RES_ID_SEG = "[A-Za-z0-9][A-Za-z0-9_.:-]*"
const VERSION_SEG = "[1-9][0-9]*(?:\\.[0-9]+)*"
const FORBIDDEN_SRN_CHARS = /[<>()[\]\s]/

const SVC_RE = new RegExp(`^srn:svc:(${OWNER_SEG})$`)
const DOOR_RE = new RegExp(`^srn:door:(${OWNER_SEG})/(${NAME_SEG})$`)
const RES_RE = new RegExp(
  `^srn:res:(${OWNER_SEG})/(${NAME_SEG})(?:/(${RES_ID_SEG}(?:/${RES_ID_SEG})*))?$`
)
const OBJ_RE = new RegExp(
  `^srn:obj:(${OWNER_SEG})/(${NAME_SEG})(?:#(${NAME_SEG}))?(?:@(${VERSION_SEG}))?$`
)
const WIRE_RE = new RegExp(`^srn:wire:(${OWNER_SEG})/(${NAME_SEG})(?:@(${VERSION_SEG}))?$`)
const SECRET_RE = new RegExp(`^srn:secret:(${OWNER_SEG})/(${NAME_SEG})$`)
const FLAG_RE = new RegExp(`^srn:flag:(${OWNER_SEG})/(${NAME_SEG})$`)
const CONFIG_RE = new RegExp(`^srn:config:(${OWNER_SEG})/(${NAME_SEG})$`)
const STATE_SEG_RE = new RegExp(`^${NAME_SEG}$`)

/** Parse a flat v1 SRN, returning undefined on malformed, oversized, nested, or legacy schemes. */
export function parseSrnV1(input: string): ParsedSrnV1 | undefined {
  if (typeof input !== "string" || input.length === 0 || input.length > V1_SRN_MAX_LENGTH) {
    return undefined
  }
  if (FORBIDDEN_SRN_CHARS.test(input)) return undefined

  let m = SVC_RE.exec(input)
  if (m) return { raw: input as SvcSrn, kind: "svc", owner: m[1]!, service: m[1]! }

  m = DOOR_RE.exec(input)
  if (m) return { raw: input as DoorSrn, kind: "door", owner: m[1]!, service: m[1]!, door: m[2]! }

  m = RES_RE.exec(input)
  if (m) {
    return {
      raw: input as ResSrn,
      kind: "res",
      owner: m[1]!,
      provider: m[1]!,
      resourceType: m[2]!,
      ...(m[3] !== undefined ? { resourceId: m[3] } : {}),
    }
  }

  m = OBJ_RE.exec(input)
  if (m) {
    return {
      raw: input as ObjSrn,
      kind: "obj",
      owner: m[1]!,
      name: m[2]!,
      ...(m[3] !== undefined ? { state: m[3] } : {}),
      ...(m[4] !== undefined ? { version: m[4] } : {}),
    }
  }

  m = WIRE_RE.exec(input)
  if (m) {
    return {
      raw: input as WireSrn,
      kind: "wire",
      owner: m[1]!,
      name: m[2]!,
      ...(m[3] !== undefined ? { version: m[3] } : {}),
    }
  }

  m = SECRET_RE.exec(input)
  if (m) return { raw: input as SecretSrn, kind: "secret", owner: m[1]!, name: m[2]! }

  m = FLAG_RE.exec(input)
  if (m) return { raw: input as FlagSrn, kind: "flag", owner: m[1]!, name: m[2]! }

  m = CONFIG_RE.exec(input)
  if (m) return { raw: input as ConfigSrn, kind: "config", owner: m[1]!, name: m[2]! }

  return undefined
}

export function isValidSrnV1(input: string): input is AnySrn {
  return parseSrnV1(input) !== undefined
}

export function isSrnKindV1<K extends V1SrnKind>(input: string, kind: K): boolean {
  const parsed = parseSrnV1(input)
  return parsed !== undefined && parsed.kind === kind
}

export function isValidEnvSlug(input: string): boolean {
  return V1_ENV_SLUG_RE.test(input)
}

/** Runtime formatter matching `ObjStateSrn<Id, State>`. */
export function formatObjStateSrn<Id extends ObjSrn, State extends string>(
  id: Id,
  state: State
): ObjStateSrn<Id, State> {
  if (!STATE_SEG_RE.test(state)) {
    throw new TypeError(`Invalid object state name "${state}" for "${id}"`)
  }
  const at = id.indexOf("@")
  const formatted = at === -1 ? `${id}#${state}` : `${id.slice(0, at)}#${state}${id.slice(at)}`
  return formatted as ObjStateSrn<Id, State>
}

export interface ParsedObjSrn {
  readonly id: ObjSrn
  readonly owner: string
  readonly name: string
  readonly state: string | undefined
  readonly version: string | undefined
}

/** Fast direct check for `srn:wire:<owner>/<name>[@<ver>]` without loading all 8 SRN regexes. */
export function isWireSrnV1(input: string): input is WireSrn {
  return (
    typeof input === "string" &&
    input.length > 0 &&
    input.length <= V1_SRN_MAX_LENGTH &&
    !FORBIDDEN_SRN_CHARS.test(input) &&
    WIRE_RE.test(input)
  )
}

/** Parses an `srn:obj:<owner>/<name>[#<state>][@<ver>]` string, or returns `undefined` if invalid. */
export function parseObjSrn(srn: string): ParsedObjSrn | undefined {
  if (
    typeof srn !== "string" ||
    srn.length === 0 ||
    srn.length > V1_SRN_MAX_LENGTH ||
    FORBIDDEN_SRN_CHARS.test(srn)
  ) {
    return undefined
  }
  const m = OBJ_RE.exec(srn)
  if (!m) return undefined
  const owner = m[1]!
  const name = m[2]!
  const state = m[3]
  const version = m[4]
  const id = (
    version === undefined ? `srn:obj:${owner}/${name}` : `srn:obj:${owner}/${name}@${version}`
  ) as ObjSrn
  return { id, owner, name, state, version }
}
