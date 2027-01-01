import { HeraStateMachine } from "../../durable-object/state-machine/index.js"

/**
 * The only writer of an app's status. `deleted_retired` has no exit, and the row that holds it is what
 * keeps the id from being registered again. An app can be retired before it was ever registered.
 */
export const APPS = HeraStateMachine.define({
  table: "app",
  pk: "id",
  column: "status",
  states: ["pending_contact", "active", "suspended", "deleted_retired"],
  initial: ["pending_contact"],
  terminal: ["deleted_retired"],
  transitions: {
    pending_contact: ["active", "deleted_retired"],
    active: ["pending_contact", "suspended", "deleted_retired"],
    suspended: ["active", "deleted_retired"],
  },
})

export type HeraClientStatus = (typeof APPS.states)[number]
/** An app its owner can still see. */
export type HeraLiveClientStatus = Exclude<HeraClientStatus, "deleted_retired">
