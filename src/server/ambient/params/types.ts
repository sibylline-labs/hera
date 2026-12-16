import type { HeraMigration, HeraSqlError, SyncEffect } from "../../durable-object/types.js"
import type { HeraAmbientReader, HeraAmbientTx } from "../types.js"
import type { HeraAmbientScope } from "../permit/types.js"
import type { HeraAmbientParamError } from "./errors.js"

/** One control setting: a whole number from 0 to 100, and what it means. Every bound is in that range. */
export interface HeraAmbientParamSpec {
  readonly default: number
  /** Default 0. */
  readonly min?: number | undefined
  /** Default 100. */
  readonly max?: number | undefined
  /**
   * The most it reads in a scope that is not `internal`, whatever is stored and even below `min`.
   * Default 0; raise it only for a setting that is harmless in front of outsiders.
   */
  readonly untrusted?: number | undefined
  /** One line for the model and the operator. It is the only text a prompt gets, so it is declared in code. */
  readonly description: string
}

/** A spec with every bound filled in. */
export type HeraAmbientParamResolved = {
  readonly [P in keyof HeraAmbientParamSpec]-?: Exclude<HeraAmbientParamSpec[P], undefined>
}

export type HeraAmbientParamDeclaration = Readonly<Record<string, HeraAmbientParamSpec>>

/** Every declared setting with its value in force. */
export type HeraAmbientParamValues<K extends string> = { readonly [Key in K]: number }

export interface HeraAmbientParamState {
  readonly value: number
  /** Where the value comes from before its bounds: the scope's override, the org default or the code. */
  readonly source: "scope" | "org" | "default"
  /** Who last wrote or reset this setting at the level read, and when; `null` when nobody has. */
  readonly actor: string | null
  readonly updatedAt: number | null
}

/** `"org"` is the default every scope inherits; a scope overrides it for itself. */
export type HeraAmbientParamTarget = "org" | HeraAmbientScope

export interface HeraAmbientParamsOptions {
  /** Starts the table name; give each set of one object its own. Default `ambient`. */
  readonly tablePrefix?: string | undefined
}

/**
 * Every `now` is epoch milliseconds. A write answers the value now in force at its target, and fails
 * with `HeraAmbientParamError`, writing nothing, on an undeclared key or a number that is not finite.
 */
export interface HeraAmbientParamsDefinition<K extends string> {
  /** The declared settings with every bound filled in, sorted by key. */
  readonly specs: { readonly [Key in K]: HeraAmbientParamResolved }
  /** The settings' table, as the migration of this version in the object's own sequence. */
  readonly migration: (version: number) => HeraMigration
  readonly getAll: (db: HeraAmbientReader, target: HeraAmbientParamTarget) => SyncEffect<HeraAmbientParamValues<K>, HeraSqlError>
  /** `getAll` with each value's source and last writer, for an admin view. */
  readonly inspect: (
    db: HeraAmbientReader,
    target: HeraAmbientParamTarget
  ) => SyncEffect<{ readonly [Key in K]: HeraAmbientParamState }, HeraSqlError>
  /** Stores `value`, rounded and held to the setting's bounds. */
  readonly set: (
    tx: HeraAmbientTx,
    target: HeraAmbientParamTarget,
    change: { readonly key: K; readonly value: number; readonly actor: string },
    now: number
  ) => SyncEffect<number, HeraAmbientParamError | HeraSqlError>
  /** Moves the value in force by `delta` and stores the result like `set`. */
  readonly adjust: (
    tx: HeraAmbientTx,
    target: HeraAmbientParamTarget,
    change: { readonly key: K; readonly delta: number; readonly actor: string },
    now: number
  ) => SyncEffect<number, HeraAmbientParamError | HeraSqlError>
  /** Drops the target's own value, so it inherits again; keeps who did it. */
  readonly reset: (
    tx: HeraAmbientTx,
    target: HeraAmbientParamTarget,
    change: { readonly key: K; readonly actor: string },
    now: number
  ) => SyncEffect<number, HeraAmbientParamError | HeraSqlError>
  /**
   * The settings as prompt text: one line each, sorted by key, so equal values give equal bytes and
   * a prompt cache holds. Pure. Only declared keys, whole numbers and declared descriptions reach it.
   */
  readonly formatPromptBlock: (values: HeraAmbientParamValues<K>) => string
}
