import { defineDoor } from "../../../../../../src/server/v1/index"

/** The door the guide's dashboard clients call. It accepts every state the guide mints. */
export const dashBff = defineDoor({
  door: "srn:door:acme-gateway/dash-bff",
  exposure: "binding",
  accepts: [
    "srn:obj:acme/session#cookie@1",
    "srn:obj:acme/session#ctx@1",
    "srn:obj:acme/session#ctx-admin@1",
    "srn:obj:acme/spend-hold#reserved@1",
  ],
  returns: ["srn:obj:acme/portal-me#received@1"],
  envelope: "srn:wire:acme/portal-result@1",
})
