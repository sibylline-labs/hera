import { HeraDurableObjectBase } from "./base-do.js"
import { decodeDurableObjectKey, type HeraKeyCodec, requireDurableObjectName } from "./key-codec.js"
import type { HeraTenantDurableObjectOptions } from "./types.js"

/** Options of a `KeyedDurableObject`: the tenant options plus the codec that decodes its key. */
export interface HeraKeyedDurableObjectOptions<Key extends string = string>
  extends Omit<HeraTenantDurableObjectOptions, "runKeyed"> {
  /** Decodes `ctx.id.name` into the object's key; answer `None` or a failed `Result`, or throw `DurableObjectKeyError`, to refuse it. */
  readonly key?: HeraKeyCodec<Key> | undefined
}

/** What `KeyedDurableObject.configure` answers: the base class with its options bound, open to `extends`. */
export type HeraConfiguredKeyedDurableObject<Env, Key extends string> = (abstract new (
  ctx: DurableObjectState,
  env: Env,
  overrides?: HeraKeyedDurableObjectOptions<Key>
) => KeyedDurableObject<Env, Key>) &
  Omit<typeof KeyedDurableObject, "prototype">

/**
 * Base class for Durable Objects that are not per-org: a pointer, a registry, a device
 * code. Same migrations, `this.db`/`SyncTx`, logger, outbox, jobs and composite alarm as
 * `TenantDurableObject`; its identity is `ctx.id.name` decoded by `options.key` instead of an `OrgId`.
 * Logs carry `doId` (`ctx.id.toString()`), never the key, which can be a token hash.
 */
export abstract class KeyedDurableObject<
  Env = Record<string, unknown>,
  Key extends string = string,
> extends HeraDurableObjectBase<Env, Key> {
  constructor(ctx: DurableObjectState, env: Env, options?: HeraKeyedDurableObjectOptions<Key>) {
    const codec = options?.key ?? (requireDurableObjectName as HeraKeyCodec<Key>)
    super(ctx, env, options, (rawName) => ({
      key: decodeDurableObjectKey(codec, rawName),
      logFields: { doId: String(ctx.id) },
    }))
  }

  static configure<Env = Record<string, unknown>, Key extends string = string>(
    defaultOptions: HeraKeyedDurableObjectOptions<Key>
  ): HeraConfiguredKeyedDurableObject<Env, Key> {
    abstract class ConfiguredKeyedDurableObject extends KeyedDurableObject<Env, Key> {
      constructor(ctx: DurableObjectState, env: Env, overrides?: HeraKeyedDurableObjectOptions<Key>) {
        super(ctx, env, {
          ...defaultOptions,
          ...overrides,
          migrations: overrides?.migrations ?? defaultOptions.migrations,
        })
      }
    }
    return ConfiguredKeyedDurableObject
  }
}
