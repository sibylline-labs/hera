/**
 * The registry of other people's apps: one object for each app (`client:<id>`) and one for each origin
 * (`origin:<sha256 hex>`).
 *
 * Invariants:
 *  - An app's own object is the only word on whether it works. An origin's list of apps is a hint, and
 *    each app on it is asked (`standing.ts`).
 *  - A contact code is spent in the transaction that makes its app active.
 *  - A retired app holds its status and nothing else, and no app is ever registered under its id again.
 *  - A person who lets an app act for them is written down by the app before the grant exists. Retiring
 *    the app owes the end of all those grants.
 *  - A call is counted in the transaction that finds the app active, and a day's count never passes its quota.
 *  - What others have to be told is owed as a job, from the same transaction as the change.
 */
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { HeraSchema } from "../../../core/schema/index.js"
import { KeyedDurableObject } from "../../durable-object/keyed-do.js"
import type { HeraRpcInvokeMeta } from "../../rpc/types.js"
import { answer } from "../answer.js"
import { ByClient, Id, ID_IN_NAME, keyMatching, Nothing } from "../inputs.js"
import { RegistryApp } from "./app.js"
import type { HeraClientRegistryOptions } from "./options.js"
import { CLIENT_REGISTRY_MIGRATIONS } from "./schema.js"

const registryKey = keyMatching(`client:${ID_IN_NAME}|origin:[0-9a-f]{64}`)

const ByOwner = HeraSchema.closedStruct({ owner: Id })
const ByHolder = HeraSchema.closedStruct({ holder: Id })
const ByIssue = HeraSchema.closedStruct({ id: Id })
const Guess = HeraSchema.closedStruct({ owner: Id, code: Schema.String.check(Schema.isPattern(/^\d{6}$/u)) })
const Retire = HeraSchema.closedStruct({ owner: Id, evenUnknown: Schema.Boolean })

type Meta = HeraRpcInvokeMeta
/** What an owner says of their app. `register` and `update` are sent it encoded, and work on it decoded. */
interface Registration<Details> {
  readonly owner: string
  readonly details: Details
}

export abstract class ClientRegistryObject<Env, Details, Quota extends string, Encoded> extends KeyedDurableObject<Env, string> {
  static readonly jobs = {
    /** Tells origins which apps they have. */
    settle: (_now: number, self: ClientRegistryObject<any, any, any, any>): Effect.Effect<null, unknown> => self.#app.settle(),
    /** Ends the grants of a retired app, some at a time. */
    endGrants: (now: number, self: ClientRegistryObject<any, any, any, any>): Effect.Effect<number | null, unknown> => self.#app.endGrants(now),
    /** Sends the notices the contact is owed. */
    notify: (now: number, self: ClientRegistryObject<any, any, any, any>): Effect.Effect<number | null, unknown> => self.#app.notify(now),
  }
  readonly #app: RegistryApp<Env, Details, Quota>
  readonly #Registration: Schema.Codec<Registration<Details>, Registration<Encoded>>
  readonly #Spend: Schema.Codec<{ readonly kind: Quota }>

  constructor(ctx: DurableObjectState, env: Env, options: HeraClientRegistryOptions<Env, Details, Quota, Encoded>) {
    super(ctx, env, { ...options, key: options.key ?? registryKey, migrations: options.migrations ?? CLIENT_REGISTRY_MIGRATIONS })
    const { key, db, jobs, logger, now } = this
    this.#app = new RegistryApp({ key, env, db, jobs, logger, now }, options)
    this.#Registration = HeraSchema.closedStruct({ owner: Id, details: options.details })
    this.#Spend = HeraSchema.closedStruct({ kind: Schema.Literals(Object.keys(options.quotas)) }) as unknown as Schema.Codec<{ readonly kind: Quota }>
  }

  // ── client: its owner ──────────────────────────────────────────────────────────────────────────

  /** Registers the app this object is named for. It starts as `pending_contact`. */
  register(input: Registration<Encoded>, meta?: Meta) {
    const handler = ({ owner, details }: Registration<Details>) => this.#app.register(owner, details)
    return answer(this, { name: "registry.register", kind: "client", input: this.#Registration, handler }, input, meta)
  }

  /** The app, for its own owner, or null when it is not theirs or is no more. */
  read(input: typeof ByOwner.Type, meta?: Meta) {
    return answer(this, { name: "registry.read", kind: "client", input: ByOwner, handler: ({ owner }) => this.#app.read(owner) }, input, meta)
  }

  /** Replaces the details. A new contact address has to be confirmed before the app works again. */
  update(input: Registration<Encoded>, meta?: Meta) {
    const handler = ({ owner, details }: Registration<Details>) => this.#app.update(owner, details)
    return answer(this, { name: "registry.update", kind: "client", input: this.#Registration, handler }, input, meta)
  }

  /**
   * Makes a code for the contact address, and answers it with that address for the Worker to send. The last
   * one stops working. Never pass the answer on to the owner: knowing the code is the proof.
   */
  issueCode(input: typeof ByOwner.Type, meta?: Meta) {
    return answer(this, { name: "registry.issueCode", kind: "client", input: ByOwner, handler: ({ owner }) => this.#app.issueCode(owner) }, input, meta)
  }

  /** Forgets a code that could not be sent, so that it does not count. */
  withdrawCode(input: typeof ByIssue.Type, meta?: Meta) {
    return answer(this, { name: "registry.withdrawCode", kind: "client", input: ByIssue, handler: ({ id }) => this.#app.withdrawCode(id) }, input, meta)
  }

  /** Spends the code and makes the app active, or counts a wrong guess. */
  redeemCode(input: typeof Guess.Type, meta?: Meta) {
    const handler = ({ owner, code }: typeof Guess.Type) => this.#app.redeemCode(owner, code)
    return answer(this, { name: "registry.redeemCode", kind: "client", input: Guess, handler }, input, meta)
  }

  /**
   * Erases the app and keeps its id for good. `evenUnknown` also holds an id that no app has yet, so that
   * one on its way in is refused, and may be repeated.
   */
  retire(input: typeof Retire.Type, meta?: Meta) {
    const handler = ({ owner, evenUnknown }: typeof Retire.Type) => this.#app.retire(owner, evenUnknown)
    return answer(this, { name: "registry.retire", kind: "client", input: Retire, handler }, input, meta)
  }

  // ── client: whoever serves it ──────────────────────────────────────────────────────────────────

  /** Whether the app works and from where, a retired one included, or null. */
  standing(input: Nothing, meta?: Meta) {
    return answer(this, { name: "registry.standing", kind: "client", input: Nothing, handler: () => this.#app.standing() }, input, meta)
  }

  /** What signing in to this app is checked against, or null when it is unknown or retired. */
  credentials(input: Nothing, meta?: Meta) {
    return answer(this, { name: "registry.credentials", kind: "client", input: Nothing, handler: () => this.#app.credentials() }, input, meta)
  }

  /** Writes down a person who is about to let this app act for them. Call it before `storeCode`. */
  addHolder(input: typeof ByHolder.Type, meta?: Meta) {
    return answer(this, { name: "registry.addHolder", kind: "client", input: ByHolder, handler: ({ holder }) => this.#app.addHolder(holder) }, input, meta)
  }

  /** Counts one call against the app's day, or refuses it with the seconds until the next. */
  spend(input: { readonly kind: Quota }, meta?: Meta) {
    return answer(this, { name: "registry.spend", kind: "client", input: this.#Spend, handler: ({ kind }) => this.#app.spend(kind) }, input, meta)
  }

  // ── client: its operator ───────────────────────────────────────────────────────────────────────

  /** Stops an active app from the next question asked about it. Repeating it changes nothing. */
  suspend(input: Nothing, meta?: Meta) {
    return answer(this, { name: "registry.suspend", kind: "client", input: Nothing, handler: () => this.#app.operate("suspended") }, input, meta)
  }

  /** Lets a suspended app work again. A job lists its origins, a moment later. Repeating it changes nothing. */
  reinstate(input: Nothing, meta?: Meta) {
    return answer(this, { name: "registry.reinstate", kind: "client", input: Nothing, handler: () => this.#app.operate("active") }, input, meta)
  }

  /** Erases the app whoever owns it, and answers whose it was, or null when it was retired before. */
  purge(input: Nothing, meta?: Meta) {
    return answer(this, { name: "registry.purge", kind: "client", input: Nothing, handler: () => this.#app.purge() }, input, meta)
  }

  // ── origin ─────────────────────────────────────────────────────────────────────────────────────

  /** Some of the apps that may be active at this origin. */
  listed(input: Nothing, meta?: Meta) {
    return answer(this, { name: "registry.listed", kind: "origin", input: Nothing, handler: () => this.#app.listed() }, input, meta)
  }

  list(input: typeof ByClient.Type, meta?: Meta) {
    return answer(this, { name: "registry.list", kind: "origin", input: ByClient, handler: ({ clientId }) => this.#app.list(clientId) }, input, meta)
  }

  unlist(input: typeof ByClient.Type, meta?: Meta) {
    return answer(this, { name: "registry.unlist", kind: "origin", input: ByClient, handler: ({ clientId }) => this.#app.unlist(clientId) }, input, meta)
  }
}
