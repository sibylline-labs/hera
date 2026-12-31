import { mkdirSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { ErisError } from "../errors/eris-error.js";
import { withDirLock } from "./dir-lock.js";
import { guardStage } from "./pair-signals.js";
import {
  isInsideTree,
  newTreePath,
  NotADirectory,
  pruneOwn,
  recoverPrevious,
  RollbackFailed,
  type SwapDirPaths,
  swapDirPaths,
  type SwapDirStep,
  swapTreeIn,
} from "./swap-dir-tree.js";
import { writeFileAtomic } from "./write-file-atomic.js";

export type { SwapDirStep } from "./swap-dir-tree.js";

const DEFAULT_GRACE_MS = 10 * 60_000;
/** A live holder keeps the lock this long: a verify may outlast `DirLock`'s 30 s default. */
const LOCK_MAX_AGE_MS = 60 * 60_000;

export interface SwapDirInput<E = never, R = never> {
  /** The live path. After a swap it is a symlink to a sibling tree. */
  readonly target: string;
  /** Every file of the new directory, by its `/`-separated path relative to it. */
  readonly files: Readonly<Record<string, string | Uint8Array>>;
  /** Runs on the staged tree before the swap; a failure leaves the previous directory live. */
  readonly verify: (tree: string) => Effect.Effect<unknown, E, R>;
  /** How long a replaced tree stays for a reader that already resolved it. Default 10 minutes. */
  readonly graceMs?: number | undefined;
  /** Fault injection (tests only): a hook that throws fails that step. */
  readonly faults?: ((step: SwapDirStep) => void) | undefined;
}

export interface SwapDirResult {
  /** The live path, absolute. */
  readonly target: string;
  /** The tree it now names. A reader of several files resolves the link once and reads here. */
  readonly tree: string;
}

function refused(what: string, fix: string): ErisError {
  return ErisError.precondition("dir-swap-refused", { what, fix });
}

function swapError(paths: SwapDirPaths, doing: string, cause: unknown): ErisError {
  if (cause instanceof NotADirectory) {
    return refused(`${paths.target} is not a directory`, `Move ${paths.target} away, then run the command again.`);
  }
  if (cause instanceof RollbackFailed) {
    return ErisError.operational("dir-swap-rollback-failed", {
      what: `Failed to put ${paths.target} back after a failed swap; the previous directory is ${cause.prev}`,
      fix: `Run the command again (it puts the directory back first), or move ${cause.prev} to ${paths.target}.`,
      cause: cause.cause,
    });
  }
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return ErisError.operational("dir-swap-failed", {
    what: `Failed to ${doing}${typeof code === "string" ? ` (${code})` : ""}; ${paths.target} was not replaced`,
    fix: `Check that ${paths.parent} is writable and has free space, then run the command again.`,
    cause,
  });
}

/**
 * Replaces the directory at `target` with `files`. The new tree is written beside it (`0700`,
 * files `0600`), passed to `verify`, then put live with one rename of a symlink, so a reader or a
 * crash sees the whole old directory or the whole new one.
 *
 * The exception is the first swap over a real directory, which no single rename can replace: it is
 * moved aside and the link renamed in, back to back. A process killed between the two leaves
 * nothing at `target`, and the next run puts the old directory back before it does anything else.
 *
 * One run per `target` at a time (`DirLock`); another fails `lock-held`. A failure, an interruption
 * or SIGINT / SIGQUIT / SIGTERM / SIGHUP before the swap removes the staged tree and leaves `target` as it was.
 */
export function swapDirAtomic<E = never, R = never>(
  input: SwapDirInput<E, R>,
): Effect.Effect<SwapDirResult, E | ErisError, R> {
  const paths = swapDirPaths(input.target);
  const fault = input.faults ?? (() => {});
  const attempt = <A>(doing: string, run: () => A): Effect.Effect<A, ErisError> =>
    Effect.try({ try: run, catch: (cause) => swapError(paths, doing, cause) });

  const outside = Object.keys(input.files).find((rel) => !isInsideTree(rel));
  if (outside !== undefined) {
    return Effect.fail(
      refused(
        `The file path ${JSON.stringify(outside)} does not stay inside ${paths.target}`,
        "Name each file by a relative path with no empty, '.' or '..' segment.",
      ),
    );
  }

  const run = Effect.gen(function* () {
    yield* attempt(`recover ${paths.target}`, () => {
      fault("recover");
      recoverPrevious(paths);
    });
    const tree = newTreePath(paths);
    const stage = attempt(`create ${tree}`, () => {
      fault("stage");
      mkdirSync(tree, { mode: 0o700 });
      return guardStage(tree);
    });
    return yield* Effect.acquireUseRelease(
      stage,
      (guard) =>
        Effect.gen(function* () {
          yield* attempt(`write ${tree}`, () => {
            for (const [rel, data] of Object.entries(input.files)) {
              fault("write");
              writeFileAtomic(join(tree, rel), data, { mode: 0o600, mkdir: { mode: 0o700 } });
            }
          });
          yield* attempt(`verify ${tree}`, () => fault("verify"));
          yield* input.verify(tree);
          // A signal removed the tree while verify ran, and the process is exiting 128+signal.
          if (guard.isSignalled()) return yield* Effect.never;
          yield* attempt(`swap ${tree} into place`, () => {
            swapTreeIn(paths, tree, fault);
            guard.keep();
            pruneOwn(paths, input.graceMs ?? DEFAULT_GRACE_MS, fault);
          });
          return { target: paths.target, tree };
        }),
      (guard) =>
        Effect.sync(() => {
          try {
            if (guard.isLive()) guard.remove();
          } catch {
            // the next run removes it
          }
        }),
    );
  });

  return Effect.andThen(
    attempt(`create ${paths.parent}`, () => mkdirSync(paths.parent, { recursive: true, mode: 0o700 })),
    withDirLock(paths.parent, run, { lockName: paths.lockName, maxAgeMs: LOCK_MAX_AGE_MS }),
  );
}
