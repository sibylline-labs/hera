import { ErrorSlug } from "../../core/schema/index.js";
import { ErisError } from "../errors/eris-error.js";

/** Rejects a run whose `onStart` threw; the thrown value is dropped, as it may name a path or a secret. */
export class StartCallbackError extends Error {
  constructor() {
    super("the onStart callback threw; the child was stopped");
    this.name = "StartCallbackError";
  }
}

/** The failure a run answers when its `onStart` threw, as the live runner and `HeraTest.runner` both do. */
export function startCallbackFailed(): ErisError {
  return ErisError.operational(ErrorSlug.make("runner-spawn-failed"), {
    what: new StartCallbackError().message,
    fix: "make the onStart callback return without throwing",
  });
}
