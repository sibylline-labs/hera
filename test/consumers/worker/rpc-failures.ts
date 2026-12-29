/**
 * The failure codes a handler declares reach the caller's type; a handler that declares none keeps
 * the wide `HeraRpcResult<A>`. Everything here is checked by `typecheck:consumers`, never run.
 */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
  Hera,
  HeraError,
  type HeraRpcClient,
  type HeraRpcFail,
  type HeraRpcFailOf,
  type HeraRpcMethod,
  type HeraRpcResult,
  OrgId,
} from "@sibylline-labs/hera"

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false
declare function assertType<_T extends true>(): void

// A service's own contract, written with no Hera type in it.
type Fail<S extends number, C extends string> = {
  readonly ok: false
  readonly status: S
  readonly code: C
}
type Result<T, F extends Fail<number, string>> = { readonly ok: true; readonly value: T } | F

const Codes = HeraError.codes("accounts", {
  seat_revoked: { status: 401 },
  over_seats: { status: 402 },
})
class SeatRevoked extends Codes.define("SeatRevoked", { code: "seat_revoked" }) {}
class OverSeats extends Codes.define("OverSeats", {
  code: "over_seats",
  fields: { seats: Schema.Number },
}) {}
class Missing extends HeraError.define("Missing", { code: "not_found" }) {}

type VerifyFailure =
  | Fail<401, "seat_revoked">
  | Fail<402, "over_seats">
  | Fail<503, "accounts_unavailable">

const verify = Hera.rpcMethod({
  name: "verify",
  service: "accounts",
  handler: (token): Effect.Effect<{ readonly seat: number }, SeatRevoked | OverSeats> =>
    token === "" ? Effect.fail(new SeatRevoked()) : Effect.fail(new OverSeats({ seats: 0 })),
})

export function declaredFailuresReachTheCaller(): Promise<
  Result<{ readonly seat: number }, VerifyFailure>
> {
  return verify("token")
}

export async function declaredFailuresNarrow(): Promise<401 | 402 | 503 | undefined> {
  const wire = await verify("token")
  if (wire.ok) return undefined
  if (wire.code === "over_seats") {
    const status: 402 = wire.status
    return status
  }
  // @ts-expect-error a code no declared error carries is not in the union
  if (wire.code === "not_found") return undefined
  return wire.status
}

export function aDefectIsAlwaysInTheUnion(): void {
  // @ts-expect-error a contract with no `accounts_unavailable` arm hides the defect answer
  const contract: () => Promise<
    Result<{ readonly seat: number }, Fail<401, "seat_revoked"> | Fail<402, "over_seats">>
  > = verify
  void contract
}

export function anInputSchemaAddsItsRefusal(): void {
  const method = Hera.rpcMethod("find", {
    service: "linear-agent",
    input: Schema.Struct({ orgId: OrgId }),
    handler: Hera.fn("consumer.find")(function* () {
      return yield* new Missing()
    }),
  })
  assertType<
    Equal<
      Extract<Awaited<ReturnType<typeof method>>, { readonly ok: false }>,
      | HeraRpcFail<"not_found", 404>
      | HeraRpcFail<"invalid_rpc_input", 400>
      | HeraRpcFail<"linear_agent_unavailable", 503>
    >
  >()
}

export function anOptionalInputSchemaKeepsItsRefusal(
  input: Schema.Struct<{ readonly id: Schema.String }> | undefined
): void {
  const method = Hera.rpcMethod("find", {
    service: "accounts",
    input,
    handler: () => Effect.fail(new Missing()),
  })
  type Refusal = HeraRpcFail<"invalid_rpc_input", 400>
  assertType<Equal<Extract<Awaited<ReturnType<typeof method>>, Refusal>, Refusal>>()
}

export function aServiceThatIsNoLiteralKeepsTheTemplate(
  service: string,
  regional: `accounts-${string}`
): void {
  const named = Hera.rpcMethod("find", { service, handler: () => Effect.fail(new Missing()) })
  const templated = Hera.rpcMethod("find", {
    service: regional,
    handler: () => Effect.fail(new Missing()),
  })
  const unnamed = Hera.rpcMethod("find", { handler: () => Effect.fail(new Missing()) })
  type Expected = Promise<
    HeraRpcResult<never, "not_found", 404> | HeraRpcFail<`${string}_unavailable`, 503>
  >
  assertType<Equal<ReturnType<typeof named>, Expected>>()
  assertType<Equal<ReturnType<typeof templated>, Expected>>()
  assertType<Equal<ReturnType<typeof unnamed>, Expected>>()
}

export function undeclaredFailuresKeepTheWideResult(anything: any): void {
  type Wide = Promise<HeraRpcResult<number>>
  const service = "accounts"
  const heraError = Hera.rpcMethod("a", {
    service,
    handler: (): Effect.Effect<number, HeraError> => Effect.fail(HeraError.notFound()),
  })
  const mixed = Hera.rpcMethod("b", {
    service,
    handler: (): Effect.Effect<number, HeraError | SeatRevoked> => Effect.fail(new SeatRevoked()),
  })
  const infallible = Hera.rpcMethod("c", {
    service,
    handler: (): Effect.Effect<number> => Effect.succeed(1),
  })
  const untyped = Hera.rpcMethod("d", {
    service,
    handler: (): Effect.Effect<number, any> => Effect.fail(anything),
  })
  const plainError = Hera.rpcMethod("e", {
    service,
    handler: (): Effect.Effect<number, Error | SeatRevoked> => Effect.fail(new Error("x")),
  })
  const explicit = Hera.rpcMethod<undefined, number, HeraError, never>("f", {
    service,
    handler: () => Effect.succeed(1),
  })
  assertType<Equal<ReturnType<typeof heraError>, Wide>>()
  assertType<Equal<ReturnType<typeof mixed>, Wide>>()
  assertType<Equal<ReturnType<typeof infallible>, Wide>>()
  assertType<Equal<ReturnType<typeof untyped>, Wide>>()
  assertType<Equal<ReturnType<typeof plainError>, Wide>>()
  assertType<Equal<ReturnType<typeof explicit>, Wide>>()
  assertType<Equal<typeof heraError, HeraRpcMethod<undefined, number>>>()
}

/** A wrapper generic in its handler's error type, as services write around `Hera.rpcMethod`. */
export function wrapped<A, E>(
  name: string,
  handler: () => Effect.Effect<A, E>
): Promise<HeraRpcResult<A>> {
  return Hera.rpcMethod({ name, service: "accounts", handler })()
}

// Twenty methods with distinct inputs, values and declared failures: `HeraRpcClient` must not
// cross-multiply them (TS2590).
const Wide = HeraError.codes("wide", {
  refused_0: { status: 400 },
  refused_1: { status: 401 },
  refused_2: { status: 402 },
  refused_3: { status: 403 },
  refused_4: { status: 404 },
  refused_5: { status: 409 },
  refused_6: { status: 412 },
  refused_7: { status: 422 },
  refused_8: { status: 429 },
  refused_9: { status: 502 },
  refused_10: { status: 400 },
  refused_11: { status: 401 },
  refused_12: { status: 402 },
  refused_13: { status: 403 },
  refused_14: { status: 404 },
  refused_15: { status: 409 },
  refused_16: { status: 412 },
  refused_17: { status: 422 },
  refused_18: { status: 429 },
  refused_19: { status: 502 },
})
class E0 extends Wide.define("E0", { code: "refused_0" }) {}
class E1 extends Wide.define("E1", { code: "refused_1" }) {}
class E2 extends Wide.define("E2", { code: "refused_2" }) {}
class E3 extends Wide.define("E3", { code: "refused_3" }) {}
class E4 extends Wide.define("E4", { code: "refused_4" }) {}
class E5 extends Wide.define("E5", { code: "refused_5" }) {}
class E6 extends Wide.define("E6", { code: "refused_6" }) {}
class E7 extends Wide.define("E7", { code: "refused_7" }) {}
class E8 extends Wide.define("E8", { code: "refused_8" }) {}
class E9 extends Wide.define("E9", { code: "refused_9" }) {}
class E10 extends Wide.define("E10", { code: "refused_10" }) {}
class E11 extends Wide.define("E11", { code: "refused_11" }) {}
class E12 extends Wide.define("E12", { code: "refused_12" }) {}
class E13 extends Wide.define("E13", { code: "refused_13" }) {}
class E14 extends Wide.define("E14", { code: "refused_14" }) {}
class E15 extends Wide.define("E15", { code: "refused_15" }) {}
class E16 extends Wide.define("E16", { code: "refused_16" }) {}
class E17 extends Wide.define("E17", { code: "refused_17" }) {}
class E18 extends Wide.define("E18", { code: "refused_18" }) {}
class E19 extends Wide.define("E19", { code: "refused_19" }) {}
const large = {
  m0: Hera.rpcMethod("m0", { service: "wide", input: Schema.Struct({ orgId: OrgId, f0: Schema.String }), handler: (): Effect.Effect<{ readonly v: 0 }, E0 | E1> => Effect.fail(new E0()) }),
  m1: Hera.rpcMethod("m1", { service: "wide", input: Schema.Struct({ orgId: OrgId, f1: Schema.String }), handler: (): Effect.Effect<{ readonly v: 1 }, E1 | E2> => Effect.fail(new E1()) }),
  m2: Hera.rpcMethod("m2", { service: "wide", input: Schema.Struct({ orgId: OrgId, f2: Schema.String }), handler: (): Effect.Effect<{ readonly v: 2 }, E2 | E3> => Effect.fail(new E2()) }),
  m3: Hera.rpcMethod("m3", { service: "wide", input: Schema.Struct({ orgId: OrgId, f3: Schema.String }), handler: (): Effect.Effect<{ readonly v: 3 }, E3 | E4> => Effect.fail(new E3()) }),
  m4: Hera.rpcMethod("m4", { service: "wide", input: Schema.Struct({ orgId: OrgId, f4: Schema.String }), handler: (): Effect.Effect<{ readonly v: 4 }, E4 | E5> => Effect.fail(new E4()) }),
  m5: Hera.rpcMethod("m5", { service: "wide", input: Schema.Struct({ orgId: OrgId, f5: Schema.String }), handler: (): Effect.Effect<{ readonly v: 5 }, E5 | E6> => Effect.fail(new E5()) }),
  m6: Hera.rpcMethod("m6", { service: "wide", input: Schema.Struct({ orgId: OrgId, f6: Schema.String }), handler: (): Effect.Effect<{ readonly v: 6 }, E6 | E7> => Effect.fail(new E6()) }),
  m7: Hera.rpcMethod("m7", { service: "wide", input: Schema.Struct({ orgId: OrgId, f7: Schema.String }), handler: (): Effect.Effect<{ readonly v: 7 }, E7 | E8> => Effect.fail(new E7()) }),
  m8: Hera.rpcMethod("m8", { service: "wide", input: Schema.Struct({ orgId: OrgId, f8: Schema.String }), handler: (): Effect.Effect<{ readonly v: 8 }, E8 | E9> => Effect.fail(new E8()) }),
  m9: Hera.rpcMethod("m9", { service: "wide", input: Schema.Struct({ orgId: OrgId, f9: Schema.String }), handler: (): Effect.Effect<{ readonly v: 9 }, E9 | E10> => Effect.fail(new E9()) }),
  m10: Hera.rpcMethod("m10", { service: "wide", input: Schema.Struct({ orgId: OrgId, f10: Schema.String }), handler: (): Effect.Effect<{ readonly v: 10 }, E10 | E11> => Effect.fail(new E10()) }),
  m11: Hera.rpcMethod("m11", { service: "wide", input: Schema.Struct({ orgId: OrgId, f11: Schema.String }), handler: (): Effect.Effect<{ readonly v: 11 }, E11 | E12> => Effect.fail(new E11()) }),
  m12: Hera.rpcMethod("m12", { service: "wide", input: Schema.Struct({ orgId: OrgId, f12: Schema.String }), handler: (): Effect.Effect<{ readonly v: 12 }, E12 | E13> => Effect.fail(new E12()) }),
  m13: Hera.rpcMethod("m13", { service: "wide", input: Schema.Struct({ orgId: OrgId, f13: Schema.String }), handler: (): Effect.Effect<{ readonly v: 13 }, E13 | E14> => Effect.fail(new E13()) }),
  m14: Hera.rpcMethod("m14", { service: "wide", input: Schema.Struct({ orgId: OrgId, f14: Schema.String }), handler: (): Effect.Effect<{ readonly v: 14 }, E14 | E15> => Effect.fail(new E14()) }),
  m15: Hera.rpcMethod("m15", { service: "wide", input: Schema.Struct({ orgId: OrgId, f15: Schema.String }), handler: (): Effect.Effect<{ readonly v: 15 }, E15 | E16> => Effect.fail(new E15()) }),
  m16: Hera.rpcMethod("m16", { service: "wide", input: Schema.Struct({ orgId: OrgId, f16: Schema.String }), handler: (): Effect.Effect<{ readonly v: 16 }, E16 | E17> => Effect.fail(new E16()) }),
  m17: Hera.rpcMethod("m17", { service: "wide", input: Schema.Struct({ orgId: OrgId, f17: Schema.String }), handler: (): Effect.Effect<{ readonly v: 17 }, E17 | E18> => Effect.fail(new E17()) }),
  m18: Hera.rpcMethod("m18", { service: "wide", input: Schema.Struct({ orgId: OrgId, f18: Schema.String }), handler: (): Effect.Effect<{ readonly v: 18 }, E18 | E19> => Effect.fail(new E18()) }),
  m19: Hera.rpcMethod("m19", { service: "wide", input: Schema.Struct({ orgId: OrgId, f19: Schema.String }), handler: (): Effect.Effect<{ readonly v: 19 }, E19 | E0> => Effect.fail(new E19()) }),
}

export function makeDeclaredClient(): HeraRpcClient<typeof large> {
  return Hera.rpcClient(() => large, { service: "wide", codes: [Wide] })
}

export function declaredClientStillInfers(orgId: OrgId): {
  readonly direct: Effect.Effect<{ readonly v: 17 }, HeraError>
  readonly viaCall: Effect.Effect<{ readonly v: 19 }, HeraError>
} {
  const client = makeDeclaredClient()
  return {
    direct: client.m17({ orgId, f17: "seventeen" }),
    viaCall: client.call("m19", { orgId, f19: "nineteen" }),
  }
}

/** A contract can name the failure arm itself. */
export type VerifyRpc = HeraRpcMethod<
  undefined,
  { readonly seat: number },
  HeraRpcFailOf<SeatRevoked | OverSeats, undefined, "accounts">
>
export const verifyRpc: VerifyRpc = verify
