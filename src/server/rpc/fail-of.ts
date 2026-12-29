import type * as Schema from "effect/Schema"
import type {
  AnyHeraDefinedError,
  HeraDomainErrorCode,
  HeraErrorCode,
  HeraWireErrorCode,
} from "../../core/errors/index.js"
import type { HeraRpcFail } from "./types.js"

type SlugChar =
  | "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j" | "k" | "l" | "m"
  | "n" | "o" | "p" | "q" | "r" | "s" | "t" | "u" | "v" | "w" | "x" | "y" | "z"
  | "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"

/** `normalizeServiceSlug` on a lowercased literal: runs of other characters become one `_`, ends trimmed. */
type SlugOf<S extends string, Out extends string = ""> =
  S extends `${infer H}${infer T}`
    ? H extends SlugChar
      ? SlugOf<T, `${Out}${H}`>
      : SlugOf<T, Out extends "" | `${string}_` ? Out : `${Out}_`>
    : Out extends `${infer Trimmed}_`
      ? Trimmed
      : Out extends ""
        ? "service"
        : Out

/**
 * The type of `serviceUnavailableCode(service)`. Only a literal is a required key of a `Record`, so
 * `string` and a template type keep `${string}_unavailable`.
 */
type UnavailableCode<Service extends string> = Service extends unknown
  ? {} extends Record<Service, 1>
    ? `${string}_unavailable`
    : `${SlugOf<Lowercase<Service>>}_unavailable`
  : never

/**
 * A defined error's `code` is `HeraWireErrorCode & C`, so a catalog code comes with a second member
 * that also has the domain brand; this drops it.
 */
type DeclaredCode<C extends HeraWireErrorCode> =
  C extends HeraErrorCode & HeraDomainErrorCode ? never : C

/** One arm per declared error; the wide `HeraRpcFail` for any other member. */
type DeclaredFail<E> = E extends AnyHeraDefinedError
  ? HeraRpcFail<DeclaredCode<E["code"]>, E["status"]>
  : HeraRpcFail

/** The arms `rpcMethod` answers itself: a defect, and an input its schema refuses. */
type BoundaryFail<InputSchema, Service extends string> =
  | HeraRpcFail<UnavailableCode<Service>, 503>
  | (InputSchema extends undefined ? never : HeraRpcFail<"invalid_rpc_input", 400>)

/**
 * The failure arm of an `rpcMethod` whose handler fails with `E`.
 *
 * - Every member of `E` is an instance of a class from `HeraError.define` or a registry's `define`:
 *   one arm per member at its code and status, plus the arms `rpcMethod` answers itself
 *   (`<service>_unavailable` / 503, and `invalid_rpc_input` / 400 with an input schema).
 * - Otherwise the wide `HeraRpcFail`. One undeclared member widens the whole arm, because a union
 *   that left it out would claim to be complete; `never` stays wide too.
 */
export type HeraRpcFailOf<
  E,
  InputSchema extends Schema.Top | undefined = undefined,
  Service extends string = string,
> = [E] extends [never]
  ? HeraRpcFail
  : [HeraRpcFail] extends [DeclaredFail<E>]
    ? HeraRpcFail
    : DeclaredFail<E> | BoundaryFail<InputSchema, Service>
