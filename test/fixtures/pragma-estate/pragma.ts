// The estate `test/pragma-conformance.test.ts` verifies, with the guide's snippets beside these files.
import { defineEstate } from "@sibylline-labs/pragma/contracts"
import { ArchPropertyPack } from "@sibylline-labs/pragma/arch"

export { DomainWorker, OrgTenant } from "@sibylline-labs/pragma/arch"

export default defineEstate({ name: "acme", packs: [ArchPropertyPack] })
