import { defineClient, defineDoor, defineDurableObject, defineService } from "@sibylline-labs/pragma/contracts"
import { DomainWorker, OrgTenant } from "../../pragma"

export default defineService("acme-kiosk", {
  archetype: DomainWorker,
  tenant: OrgTenant,
  owns: {
    durableObjects: [
      defineDurableObject({ binding: "KioskStore", className: "KioskStore", jurisdiction: "us" }),
    ],
  },
  doors: { search: defineDoor({ door: "srn:door:acme-kiosk/search", accepts: ["srn:obj:acme/session#ctx@1"] }) },
  clients: {
    ledger: defineClient({ to: "srn:svc:acme-ledger" }),
    stock: defineClient({ to: "srn:svc:acme-stock" }),
  },
})
