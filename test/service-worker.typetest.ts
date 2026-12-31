// Compile-time checks of `createWorker` against the published pragma package, run by `tsc --noEmit`.
// `@sibylline-labs/pragma/contracts` holds `defineService`.
import * as Effect from "effect/Effect"
import {
  defineArchetype,
  defineClient,
  defineDoor,
  defineDurableObject,
  defineObject as defineGoverned,
  defineService,
  defineTenant,
} from "@sibylline-labs/pragma/contracts"
import {
  createWorker,
  Hera,
  HeraError,
  type CustodyTagged,
  type HeraServiceSpec,
  type HeraVerifiedOrg,
  type Minted,
  type OrgId,
} from "../src/index"
import { defineObject, verifier, type StateOf } from "../src/server/v1/index"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
declare const orgId: OrgId
declare const org: HeraVerifiedOrg

interface OrdersEnv {
  readonly OrdersTenant: DurableObjectNamespace
  readonly REGION: string
}
declare const env: OrdersEnv

const archetype = defineArchetype("DomainWorker", { summary: "One domain." })
const orders = defineService("acme-orders", {
  archetype,
  tenant: defineTenant("OrgTenant", { keyPattern: "org:<ulid>", jurisdiction: "us", wrapper: "usNamespace" }),
  owns: {
    durableObjects: [
      defineDurableObject({ binding: "OrdersTenant", className: "OrdersTenant", jurisdiction: "us" }),
    ],
  },
  doors: {
    rpc: defineDoor({ door: "srn:door:acme-orders/rpc", accepts: ["srn:obj:acme/org#ctx"] }),
    tick: defineDoor({ door: "srn:door:acme-orders/tick", exposure: "cron", accepts: [] }),
    bound: defineDoor({ door: "srn:door:acme-orders/bound", exposure: "binding", open: { because: "health probe" }, accepts: [] }),
    hook: defineDoor({ door: "srn:door:acme-orders/hook", exposure: "webhook", open: { because: "signed by its sender" }, accepts: [] }),
  },
  clients: { ledger: defineClient({ to: "srn:svc:acme-ledger" }) },
})
const noClients = defineService("acme-notes", {
  archetype,
  doors: { rpc: defineDoor({ door: "srn:door:acme-notes/rpc", accepts: [] }) },
})
const ownsObjectsOnly = defineService("acme-feed", {
  archetype,
  owns: { objects: [defineGoverned({ id: "srn:obj:acme/feed", domain: "acme", states: { raw: "entry" } })] },
  doors: { rpc: defineDoor({ door: "srn:door:acme-feed/rpc", accepts: [] }) },
})
const platformOrNot = defineService("acme-mixed", {
  archetype,
  doors: {
    rpc: defineDoor({ door: "srn:door:acme-mixed/rpc", accepts: [] }),
    tick: defineDoor({ door: "srn:door:acme-mixed/tick", exposure: "cron", accepts: [] }),
  },
})
const unstated = defineService("acme-hooks", {
  archetype,
  doors: { hook: defineDoor({ door: "srn:door:acme-hooks/hook", open: { because: "signed by its sender" }, accepts: [] }) },
})
export const mirrorAcceptsPragma: ReadonlyArray<HeraServiceSpec> = [orders, noClients, ownsObjectsOnly]

const clients = { ledger: (_env: OrdersEnv) => ({ balance: (id: string) => Effect.succeed(id.length) }) }
const tick = () => Effect.void

const worker = createWorker<OrdersEnv>()(
  orders,
  {
    rpc: (ctx, input: { readonly id: string }) => {
      // @ts-expect-error the spec declares no `accounts` client
      void ctx.clients.accounts
      // @ts-expect-error REGION is not a Durable Object namespace
      void ctx.tenantDo("REGION")
      void ctx.tenantDo("OrdersTenant")
      return ctx.clients.ledger.balance(input.id)
    },
    tick,
    bound: tick,
    hook: tick,
  },
  { clients }
)

const reply = worker.dispatch("rpc", { env, org }, { id: "a" })
export const replyIsTheHandlers: Equal<Effect.Success<typeof reply>, number> = true
void worker.dispatch("tick", { env, org: null })
void worker.dispatch("hook", { env, org: null })
void worker.dispatch("bound", { env, org })
// @ts-expect-error a door that states no exposure is a service binding, whose caller holds an org
void worker.dispatch("rpc", { env, org: null }, { id: "a" })
// @ts-expect-error a stated service binding needs an org too, whatever `open` says
void worker.dispatch("bound", { env, org: null })
const literal = { name: "acme-notes", doors: { rpc: { door: "srn:door:acme-notes/rpc" } } } as const satisfies HeraServiceSpec
void createWorker(literal, { rpc: tick }).dispatch("rpc", { env, org: null })
void createWorker(literal, { rpc: tick }).dispatch("rpc", { env, org })
// @ts-expect-error a service with no tenant still takes a proof, not an id
void createWorker(literal, { rpc: tick }).dispatch("rpc", { env, org: orgId })
// @ts-expect-error `defineService` types `tenant` as optional, so its value may hide one
void createWorker(noClients, { rpc: tick }).dispatch("rpc", { env, org: null })
declare const perhapsTenanted: typeof literal | (typeof literal & { readonly tenant: { readonly keyPattern: string } })
// @ts-expect-error a spec that is one of several needs the org any of them needs
void createWorker(perhapsTenanted, { rpc: tick }).dispatch("rpc", { env, org: null })

const singleTenant = { because: "one deployment serves one operator" }
void createWorker(noClients, { rpc: tick }, { singleTenant }).dispatch("rpc", { env, org: null })
const single = createWorker<OrdersEnv>()(
  orders,
  { rpc: (ctx) => ctx.clients.ledger.balance("a"), tick, bound: tick, hook: tick },
  { clients, singleTenant }
)
const singleReply = single.dispatch("rpc", { env, org: null })
export const singleKeepsItsReply: Equal<Effect.Success<typeof singleReply>, number> = true
void single.dispatch("bound", { env, org: null })
void single.dispatch("tick", { env, org: null })
// @ts-expect-error a single-tenant Worker has no org, on any door
void single.dispatch("bound", { env, org })
// @ts-expect-error a platform door included
void single.dispatch("tick", { env, org })
declare const perhapsSingle: typeof singleTenant | undefined
// @ts-expect-error an option that may be absent is no opt-in
void createWorker(noClients, { rpc: tick }, { singleTenant: perhapsSingle }).dispatch("rpc", { env, org: null })
// @ts-expect-error the opt-in says why
createWorker(noClients, { rpc: tick }, { singleTenant: {} })
// @ts-expect-error `true` says nothing
createWorker(noClients, { rpc: tick }, { singleTenant: true })
// @ts-expect-error the spec declares no client
createWorker(noClients, { rpc: tick }, { clients })

declare const either: "rpc" | "tick"
// @ts-expect-error a door known only as one of several needs the org any of them needs
void createWorker<OrdersEnv>()(platformOrNot, { rpc: tick, tick }).dispatch(either, { env, org: null })
// @ts-expect-error no such door
void worker.dispatch("webhook", { env, org })
// @ts-expect-error the door's handler takes an input
void worker.dispatch("rpc", { env, org })
// @ts-expect-error a well-formed OrgId proves nothing about who sent it
void worker.dispatch("rpc", { env, org: orgId }, { id: "a" })
// @ts-expect-error nor on a platform door that may run without one
void worker.dispatch("tick", { env, org: orgId })
// @ts-expect-error a spread of a proof is not a proof
void worker.dispatch("bound", { env, org: { ...org, orgId } })

const callerTransition = {
  name: "Orders.callerOrg",
  from: ["srn:obj:acme-orders/caller#presented"],
  to: "srn:obj:acme-orders/caller#verified",
  anchor: "srn:secret:acme-orders/caller-key",
} as const
const verifyCaller = verifier(callerTransition, (token: string) =>
  token === "" ? Effect.fail(HeraError.unauthorized()) : Effect.succeed({ orgId, actor: token })
)
const callerOrg = Hera.verifiedOrg(verifyCaller)
void Effect.flatMap(callerOrg("token"), (proven) => worker.dispatch("rpc", { env, org: proven }, { id: "a" }))
void Effect.flatMap(verifyCaller("token"), (caller) =>
  // @ts-expect-error a minted payload can be spread over another org, so it is not the proof itself
  worker.dispatch("rpc", { env, org: caller }, { id: "a" })
)
// @ts-expect-error the verifier takes a token
void callerOrg(7)
// @ts-expect-error a function that is not a verifier proves nothing
void Hera.verifiedOrg((id: OrgId) => Effect.succeed({ orgId: id }))
// @ts-expect-error the verifier answers no org
void Hera.verifiedOrg(verifier(callerTransition, (token: string) => Effect.succeed({ token })))
// @ts-expect-error the verifier answers an unbranded org
void Hera.verifiedOrg(verifier(callerTransition, (token: string) => Effect.succeed({ orgId: token })))

void Hera.authedRoute({ handler: (ctx) => worker.dispatch("bound", { env, org: ctx.verifiedOrg }) })
// @ts-expect-error a route's `orgId` is the id, not the proof
void Hera.authedRoute({ handler: (ctx) => worker.dispatch("bound", { env, org: ctx.orgId }) })
void Hera.rpcMethod({
  name: "total",
  handler: (_input, ctx) =>
    // @ts-expect-error an RPC method's tenant is read from its caller's input
    worker.dispatch("bound", { env, org: ctx.tenant?.orgId ?? orgId }),
})

// @ts-expect-error the `tick` door has no handler
createWorker<OrdersEnv>()(orders, { rpc: tick, bound: tick, hook: tick }, { clients })
// @ts-expect-error the spec declares no `webhook` door
createWorker<OrdersEnv>()(orders, { rpc: tick, tick, bound: tick, hook: tick, webhook: tick }, { clients })
// @ts-expect-error the spec declares a client, so its factory is required
createWorker<OrdersEnv>()(orders, { rpc: tick, tick, bound: tick, hook: tick })
// @ts-expect-error the spec declares no `accounts` client
createWorker<OrdersEnv>()(orders, { rpc: tick, tick, bound: tick, hook: tick }, { clients: { ...clients, accounts: clients.ledger } })

// @ts-expect-error an `open` door states its exposure
createWorker(unstated, { hook: tick })
// @ts-expect-error in the curried form too
createWorker<OrdersEnv>()(unstated, { hook: tick })

const twoClients = defineService("acme-vault", {
  archetype,
  owns: { durableObjects: [defineDurableObject({ binding: "OrdersTenant", className: "OrdersTenant", jurisdiction: "us" })] },
  doors: { rpc: defineDoor({ door: "srn:door:acme-vault/rpc", accepts: [] }), tick: defineDoor({ door: "srn:door:acme-vault/tick", exposure: "cron", accepts: [] }) },
  clients: { ledger: defineClient({ to: "srn:svc:acme-ledger" }), stock: defineClient({ to: "srn:svc:acme-stock" }) },
})
const ticks = { rpc: tick, tick }
const vault = createWorker<OrdersEnv>()(
  twoClients,
  {
    rpc: {
      balance: (ctx, input: { readonly id: string }) => ctx.clients.ledger.balance(input.id),
      region: (ctx) => {
        // @ts-expect-error only the Durable Object calls `stock`
        void ctx.clients.stock
        return Effect.succeed(ctx.env.REGION)
      },
    },
    tick,
  },
  { clients, durableObjectClients: { OrdersTenant: ["stock"] } }
)
const balance = vault.dispatch("rpc", { env, org, method: "balance" }, { id: "a" })
const region = vault.dispatch("rpc", { env, org, method: "region" })
export const replyIsTheMethods: Equal<[Effect.Success<typeof balance>, Effect.Success<typeof region>], [number, string]> = true
void vault.dispatch("tick", { env, org: null })
// @ts-expect-error a method keeps its door's org rule
void vault.dispatch("rpc", { env, org: null, method: "region" })
// @ts-expect-error nor does an id prove an org
void vault.dispatch("rpc", { env, org: orgId, method: "region" })
// @ts-expect-error the method takes an input
void vault.dispatch("rpc", { env, org, method: "balance" })
// @ts-expect-error of its own type
void vault.dispatch("rpc", { env, org, method: "balance" }, 7)
// @ts-expect-error a door with methods needs one named
void vault.dispatch("rpc", { env, org })
// @ts-expect-error no such method
void vault.dispatch("rpc", { env, org, method: "refund" })
// @ts-expect-error a single handler has no method
void vault.dispatch("tick", { env, org: null, method: "tick" })
// @ts-expect-error a method answers an Effect
createWorker(noClients, { rpc: { now: () => 7 } })

const bothHeld = { OrdersTenant: ["ledger", "stock"] } as const
void createWorker<OrdersEnv>()(twoClients, ticks, { durableObjectClients: bothHeld })
// @ts-expect-error `ledger` is neither built nor held
createWorker<OrdersEnv>()(twoClients, ticks, { durableObjectClients: { OrdersTenant: ["stock"] } })
// @ts-expect-error a held client takes no factory
createWorker<OrdersEnv>()(twoClients, ticks, { clients, durableObjectClients: bothHeld })
// @ts-expect-error the spec declares no `accounts` client
createWorker<OrdersEnv>()(twoClients, ticks, { clients, durableObjectClients: { OrdersTenant: ["stock", "accounts"] } })
// @ts-expect-error the service owns no `Other` object
createWorker<OrdersEnv>()(twoClients, ticks, { durableObjectClients: { ...bothHeld, Other: ["ledger"] } })
const ownsNothing = defineService("acme-relay", {
  archetype,
  doors: { rpc: defineDoor({ door: "srn:door:acme-relay/rpc", accepts: [] }) },
  clients: { ledger: defineClient({ to: "srn:svc:acme-ledger" }) },
})
// @ts-expect-error a service with no Durable Object has none to hold a client
createWorker<OrdersEnv>()(ownsNothing, { rpc: tick }, { durableObjectClients: { OrdersTenant: ["ledger"] } })
declare const someHeld: { readonly OrdersTenant: ReadonlyArray<"ledger" | "stock"> }
// @ts-expect-error a list of unknown length may leave one out
createWorker<OrdersEnv>()(twoClients, ticks, { durableObjectClients: someHeld })
declare const perhapsHeld: typeof bothHeld | undefined
// @ts-expect-error an option that may be absent holds nothing
createWorker<OrdersEnv>()(twoClients, ticks, { durableObjectClients: perhapsHeld })

createWorker(noClients, {
  rpc: (ctx) => {
    // @ts-expect-error a spec that omits `clients` has none
    void ctx.clients.ledger
    return Effect.void
  },
})

interface SpendHold {
  readonly amountMinor: number
}
const Hold = defineObject({
  id: "srn:obj:acme/spend-hold@1",
  states: { raw: { kind: "entry" }, reserved: { kind: "minted", owner: "srn:svc:acme-orders" } },
})
const Lookalike = defineObject({ id: "srn:obj:acme/lookalike@1", states: { reserved: { kind: "entry" } } })
const reserve = verifier(
  { name: "reserve", from: ["srn:obj:acme/spend-hold#raw@1"], to: "srn:obj:acme/spend-hold#reserved@1", anchor: "srn:secret:acme/key" },
  (hold: SpendHold) => (hold.amountMinor > 0 ? Effect.succeed(hold) : Effect.fail(HeraError.badRequest()))
)
declare const pay: (hold: Minted<SpendHold, "reserved">) => void
void Effect.map(reserve({ amountMinor: 1 }), (hold) => {
  pay(hold)
  const sameState: StateOf<typeof Hold, "reserved", SpendHold> = hold
  // @ts-expect-error minted in another state
  const captured: Minted<SpendHold, "captured"> = hold
  return [sameState, captured]
})
// @ts-expect-error a plain payload was never minted
pay({ amountMinor: 1 })
// @ts-expect-error an entry state of the same name is not a mint
pay(Lookalike.wrap("reserved", { amountMinor: 1 }))

declare const card: CustodyTagged<"pci">
export const anyTag: CustodyTagged = card
// @ts-expect-error a value under custody does not reach a string sink
export const leaked: string = card
// @ts-expect-error nor stand in for another tag
export const retagged: CustodyTagged<"cookie"> = card
