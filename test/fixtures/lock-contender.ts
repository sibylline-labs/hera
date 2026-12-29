/**
 * A DirLock contender for test/dir-lock-race.test.ts, run as its own process:
 *   bun test/fixtures/lock-contender.ts <configJson>
 * Synchronizes peer startup on `<barrierDir>/ready.<slot>` before racing, runs count-based
 * iterations until `(attempts >= minAttempts && wins >= minWins)` (or early error / `maxAttempts`),
 * marks `<barrierDir>/done.<slot>`, and maintains 1 ms throttled overlap contention until all
 * peers complete (or holds a reclaimed foreign lock until all `peers - 1` contenders finish).
 * Prints `{"mode","attempts","wins","overlaps","errors","errorCount"}` on stdout; never exits non-zero.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { withBreakMutex } from "../../src/cli/fs/break-mutex.js";
import { acquireDirLockSync, releaseDirLockSync, withDirLock } from "../../src/cli/fs/dir-lock.js";
import { snapshotLock, tryBreakStaleLock } from "../../src/cli/fs/lock-helpers.js";

export type ContenderMode =
  | "acquire"
  | "acquire-marked"
  | "break-empty"
  | "break"
  | "release"
  | "mutex"
  | "reclaim-foreign"
  | "with-lock";

export interface ContenderConfig {
  readonly slot: number;
  readonly peers: number;
  readonly barrierDir: string;
  readonly mode: ContenderMode;
  readonly dir: string;
  readonly lockDir: string;
  readonly minAttempts: number;
  readonly minWins: number;
  readonly maxAttempts: number;
  readonly snapshot: { readonly pid: number; readonly ino: number };
}

export interface ContenderResult {
  readonly mode: ContenderMode;
  readonly attempts: number;
  readonly wins: number;
  readonly overlaps: number;
  readonly errors: string[];
  readonly errorCount: number;
}

const BARRIER_TIMEOUT_MS = 25_000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function countBarrier(barrierDir: string, prefix: string): number {
  try {
    return readdirSync(barrierDir).filter((name) => name.startsWith(prefix)).length;
  } catch {
    return 0;
  }
}

function markBarrier(barrierDir: string, name: string): void {
  try {
    writeFileSync(join(barrierDir, name), "");
  } catch {
    // Scratch directory may already be torn down on abort.
  }
}

const cfg = JSON.parse(process.argv[2] ?? "{}") as ContenderConfig;
const safetyDeadline = Date.now() + BARRIER_TIMEOUT_MS;
let attempts = 0;
let wins = 0;
let overlaps = 0;
const errors: string[] = [];

function runOneIteration(): void {
  attempts++;
  try {
    if (cfg.mode === "acquire") {
      try {
        const handle = acquireDirLockSync(cfg.dir);
        wins++;
        handle.release();
      } catch (err) {
        if ((err as { slug?: string }).slug !== "lock-held") throw err;
      }
    } else if (cfg.mode === "acquire-marked") {
      try {
        const handle = acquireDirLockSync(cfg.dir, { maxAgeMs: 60_000 });
        const marker = join(cfg.dir, "active");
        try {
          closeSync(openSync(marker, "wx"));
          unlinkSync(marker);
          wins++;
        } catch {
          overlaps++;
        } finally {
          handle.release();
        }
      } catch (err) {
        if ((err as { slug?: string }).slug !== "lock-held") throw err;
      }
    } else if (cfg.mode === "break-empty") {
      try {
        mkdirSync(cfg.lockDir);
      } catch {
        // A lock is already there.
      }
      const snap = snapshotLock(cfg.lockDir);
      if (snap !== null && snap.pid === null && tryBreakStaleLock(cfg.lockDir, snap)) wins++;
    } else if (cfg.mode === "break") {
      if (tryBreakStaleLock(cfg.lockDir, cfg.snapshot)) wins++;
    } else if (cfg.mode === "release") {
      releaseDirLockSync({
        lockDir: cfg.lockDir,
        pidFile: join(cfg.lockDir, "pid"),
        ownerPid: cfg.snapshot.pid,
        lockIno: cfg.snapshot.ino,
        release: () => {},
      });
    } else if (cfg.mode === "mutex") {
      withBreakMutex(cfg.lockDir, () => {
        const marker = `${cfg.lockDir}.inside`;
        let fd: number;
        try {
          fd = openSync(marker, "wx");
        } catch {
          overlaps++;
          return;
        }
        closeSync(fd);
        unlinkSync(marker);
      });
    } else {
      const exit = Effect.runSyncExit(
        withDirLock(cfg.dir, Effect.sync(() => "ok"), { maxAgeMs: 1 }),
      );
      if (Exit.isSuccess(exit)) wins++;
      else if (Cause.hasDies(exit.cause)) {
        errors.push(`die: ${Cause.pretty(exit.cause).split("\n")[0]}`);
      } else {
        const slug = (Cause.findErrorOption(exit.cause) as { value?: { slug?: string } }).value
          ?.slug;
        if (slug !== "lock-held") errors.push(`fail: ${slug}`);
      }
    }
  } catch (err) {
    errors.push(String((err as Error).message ?? err).slice(0, 160));
  }
}

try {
  markBarrier(cfg.barrierDir, `ready.${cfg.slot}`);
  while (countBarrier(cfg.barrierDir, "ready.") < cfg.peers) {
    if (Date.now() >= safetyDeadline) {
      throw new Error(
        `start barrier timed out (${countBarrier(cfg.barrierDir, "ready.")}/${cfg.peers})`,
      );
    }
    sleepSync(2);
  }

  if (cfg.mode === "reclaim-foreign") {
    attempts = 1;
    try {
      const handle = acquireDirLockSync(cfg.dir, {
        maxAgeMs: Number.MAX_SAFE_INTEGER,
        isHolderLive: (pid) => pid !== cfg.snapshot.pid,
      });
      const marker = join(cfg.dir, "active");
      let createdMarker = false;
      try {
        closeSync(openSync(marker, "wx"));
        createdMarker = true;
        wins++;
        while (countBarrier(cfg.barrierDir, "done.") < cfg.peers - 1) {
          if (Date.now() >= safetyDeadline) {
            throw new Error(
              `reclaim hold barrier timed out (${countBarrier(cfg.barrierDir, "done.")}/${cfg.peers - 1})`,
            );
          }
          sleepSync(2);
        }
      } catch (err) {
        if (!createdMarker && (err as NodeJS.ErrnoException).code === "EEXIST") {
          overlaps++;
        } else {
          throw err;
        }
      } finally {
        if (createdMarker) {
          try {
            unlinkSync(marker);
          } catch {
            // Marker already removed.
          }
        }
        handle.release();
      }
    } catch (err) {
      if ((err as { slug?: string }).slug !== "lock-held") {
        errors.push(String((err as Error).message ?? err).slice(0, 160));
      }
    }
  } else {
    let markedDone = false;
    for (;;) {
      runOneIteration();
      if (!markedDone) {
        const metTarget = attempts >= cfg.minAttempts && wins >= cfg.minWins;
        const capped = errors.length > 0 || attempts >= cfg.maxAttempts;
        if (metTarget || capped) {
          markedDone = true;
          markBarrier(cfg.barrierDir, `done.${cfg.slot}`);
        }
      }
      if (markedDone) {
        if (countBarrier(cfg.barrierDir, "done.") >= cfg.peers) {
          break;
        }
        if (Date.now() >= safetyDeadline) {
          errors.push(
            `completion barrier timed out (${countBarrier(cfg.barrierDir, "done.")}/${cfg.peers})`,
          );
          break;
        }
        sleepSync(1);
      }
    }
  }
} catch (err) {
  errors.push(String((err as Error).message ?? err).slice(0, 160));
} finally {
  markBarrier(cfg.barrierDir, `done.${cfg.slot}`);
}

const result: ContenderResult = {
  mode: cfg.mode,
  attempts,
  wins,
  overlaps,
  errors: errors.slice(0, 5),
  errorCount: errors.length,
};
process.stdout.write(JSON.stringify(result));
