import { HeraError } from "../../core/errors/index.js"

/**
 * What the registry and the grants object refuse with. Every text is fixed and names no value. Pass
 * this to `Hera.rpcClient({ codes: [ClientAccessCodes] })` to keep the codes on the calling side.
 */
export const ClientAccessCodes = HeraError.codes("client_access", {
  invalid_client: { status: 401, publicMessage: "This app is not registered" },
  contact_unverified: { status: 403, publicMessage: "This app's contact address is not confirmed yet" },
  client_suspended: { status: 403, publicMessage: "This app is suspended" },
  app_not_found: { status: 404, publicMessage: "You have no app with this id" },
  app_not_active: { status: 409, publicMessage: "This app is not active" },
  client_id_taken: { status: 409, publicMessage: "This app id has been used" },
  details_fixed: { status: 409, publicMessage: "That part of an app cannot be changed" },
  contact_confirmed: { status: 409, publicMessage: "This app's contact address is already confirmed" },
  contact_refused: { status: 422, publicMessage: "That code did not work" },
  consent_refused: { status: 422, publicMessage: "That request cannot be agreed to. Start again from the app" },
  wrong_object: { status: 400, publicMessage: "This object does not answer that" },
})
