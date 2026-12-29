// Compile-time checks of `createWorker` against the published pragma package, run by `tsc --noEmit`.
// `pragma-v2` is an alias of `@sibylline-labs/pragma@2`; `/contracts` holds `defineService`.
import * as Effect from "effect/Effect"
import {
  defineArchetype,
  defineClient,
  defineDoor,
  defineDurableObject,
  defineService,
  defineTenant,
} from "pragma-v2/contracts"
import {
  createWorker,
  HeraError,
  type CustodyTagged,
  type HeraServiceSpec,
  type Minted,
  type OrgId,
} from "../src/index"
import { defineObject, verifier, type StateOf } from "../src/server/v1/index"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
declare const org: OrgId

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
  },
  clients: { ledger: defineClient({ to: "srn:svc:acme-ledger" }) },
})
const noClients = defineService("acme-notes", {
  archetype,
  doors: { rpc: defineDoor({ door: "srn:door:acme-notes/rpc", accepts: [] }) },
})
export const mirrorAcceptsPragma: ReadonlyArray<HeraServiceSpec> = [orders, noClients]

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
  },
  { clients }
)

const reply = worker.dispatch("rpc", { env, org }, { id: "a" })
export const replyIsTheHandlers: Equal<Effect.Success<typeof reply>, number> = true
void worker.dispatch("tick", { env, org: null })
// @ts-expect-error no such door
void worker.dispatch("webhook", { env, org })
// @ts-expect-error the door's handler takes an input
void worker.dispatch("rpc", { env, org })
// @ts-expect-error an unverified string is not an OrgId
void worker.dispatch("tick", { env, org: "org_01HZY3N8Q2W5K7M9P1R3T5V7X9" })

// @ts-expect-error the `tick` door has no handler
createWorker<OrdersEnv>()(orders, { rpc: tick }, { clients })
// @ts-expect-error the spec declares no `webhook` door
createWorker<OrdersEnv>()(orders, { rpc: tick, tick, webhook: tick }, { clients })
// @ts-expect-error the spec declares a client, so its factory is required
createWorker<OrdersEnv>()(orders, { rpc: tick, tick })
// @ts-expect-error the spec declares no `accounts` client
createWorker<OrdersEnv>()(orders, { rpc: tick, tick }, { clients: { ...clients, accounts: clients.ledger } })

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
