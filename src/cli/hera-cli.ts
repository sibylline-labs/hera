import {
  ErisError,
  ErisErrorClass,
  failureLines,
  registerTokenPrefixes,
  renderFailureBlock,
  resolveErisHome,
  scrubFreeText,
} from "./errors/index.js";
import {
  AtomicPairWriter,
  DirLock,
  acquireDirLockSync,
  isPidAlive,
  releaseDirLockSync,
  stagePair,
  swapDirAtomic,
  withDirLock,
  writeFileAtomic,
  writePair,
  writePairEffect,
} from "./fs/index.js";
import {
  Runner,
  buildChildEnv,
  defaultRunner,
  psSnapshot,
  signalTree,
  subtree,
} from "./process/index.js";
import {
  type DefineVerbConfig,
  composeProgram,
  defineArgs,
  defineExtension,
  defineGroup,
  definePlugin,
  defineVerb,
  flag,
  hookPoint,
  operand,
} from "./manifest/index.js";
import { runPool } from "./pool/index.js";
import { halActionArgv, halRespond, resolveHalAction } from "./hal/index.js";
import type { HeraCliFlags, HeraCliOperands, HeraCliVerbSpec } from "./manifest/types.js";
import type * as Schema from "effect/Schema";
import {
  type HeraCliAuthorizedVerbConfig,
  HeraCliCtx,
  type HeraCliVerb,
  type HeraCliVerbConfig,
  extensionHooks,
  forEachBounded,
  handler,
  hook,
  on,
  program,
  resolveConcurrency,
  resolveDeadlineMs,
  verb as eagerVerb,
} from "./runtime/index.js";

/**
 * `HeraCli.verb`: with `load`, declares a lazy verb for a manifest (`defineVerb`); with `handler`,
 * builds the eager callable verb (`HeraCli.verb({ name, args, handler })`), unchanged.
 */
function verb<const F extends HeraCliFlags = {}, const O extends HeraCliOperands = {}>(
  config: DefineVerbConfig<F, O>,
): HeraCliVerbSpec<F, O>;
function verb<S extends Schema.Top | undefined = undefined, A = void, R = never>(
  config: HeraCliVerbConfig<S, A, R>,
): HeraCliVerb<S, A>;
function verb<
  S extends Schema.Top | undefined = undefined,
  A = void,
  R = never,
  const V extends string = string,
>(
  config: HeraCliAuthorizedVerbConfig<S, A, R, V>,
): HeraCliVerb<S, A>;
function verb(config: unknown): unknown {
  if (typeof config === "object" && config !== null && "load" in config) {
    return defineVerb(config as DefineVerbConfig<HeraCliFlags, HeraCliOperands>);
  }
  return eagerVerb(config as Parameters<typeof eagerVerb>[0]);
}

/**
 * `HeraCli` namespace bundle exposing the complete CLI host adapter surface.
 */
export const HeraCli = {
  verb,
  args: defineArgs,
  flag,
  operand,
  group: defineGroup,
  plugin: definePlugin,
  extension: defineExtension,
  hookPoint,
  compose: composeProgram,
  program,
  handler,
  extensionHooks,
  on,
  hook,
  HeraCliCtx,
  ErisError,
  ErisErrorClass,
  renderFailureBlock,
  failureLines,
  scrubFreeText,
  registerTokenPrefixes,
  resolveErisHome,
  Runner,
  defaultRunner,
  psSnapshot,
  subtree,
  signalTree,
  isPidAlive,
  buildChildEnv,
  AtomicPairWriter,
  stagePair,
  writePair,
  writePairEffect,
  writeFileAtomic,
  swapDirAtomic,
  DirLock,
  acquireDirLockSync,
  releaseDirLockSync,
  withDirLock,
  forEachBounded,
  runPool,
  resolveConcurrency,
  resolveDeadlineMs,
  /** HAL steering for `--json` output: shape `_links`, resolve a typed `next` action to argv. */
  hal: { respond: halRespond, resolveAction: resolveHalAction, argv: halActionArgv },
} as const;
