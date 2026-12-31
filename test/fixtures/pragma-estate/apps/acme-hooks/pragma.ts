import { defineClient, defineDoor, defineDurableObject, defineService } from "@sibylline-labs/pragma/contracts"
import { DomainWorker, OrgTenant } from "../../pragma"

export default defineService("acme-hooks", {
  archetype: DomainWorker,
  tenant: OrgTenant,
  owns: {
    durableObjects: [
      defineDurableObject({ binding: "HooksTenant", className: "HooksTenant", jurisdiction: "us" }),
    ],
  },
  doors: {
    rpc: defineDoor({ door: "srn:door:acme-hooks/rpc", accepts: ["srn:obj:acme/session#ctx@1"] }),
    hook: defineDoor({
      door: "srn:door:acme-hooks/hook",
      exposure: "webhook",
      open: { because: "The sender signs each delivery and the handler checks it." },
      accepts: ["srn:obj:acme/delivery#raw@1"],
    }),
    sweep: defineDoor({ door: "srn:door:acme-hooks/sweep", exposure: "cron", accepts: ["srn:obj:acme/cron-tick#platform@1"] }),
  },
  clients: { events: defineClient({ to: "srn:res:cloudflare/queue/events", from: "srn:door:acme-hooks/sweep", via: "queue:push", envelope: "srn:wire:acme/event@1", in: ["srn:obj:acme/event#ingested@1"] }) },
})
