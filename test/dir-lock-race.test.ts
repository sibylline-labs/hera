import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { acquireDirLockSync } from "../src/cli/fs/dir-lock.js";
import type {
  ContenderConfig,
  ContenderMode,
  ContenderResult,
} from "./fixtures/lock-contender.js";

const REPO = path.resolve(import.meta.dirname, "..");
const FIXTURE = path.join(REPO, "test", "fixtures", "lock-contender.ts");
const DEFAULT_MAX_ATTEMPTS = 2_000;

interface ContenderSpec {
  readonly mode: ContenderMode;
  readonly minAttempts: number;
  readonly minWins?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly snapshot?: { readonly pid: number; readonly ino: number } | undefined;
}

function markSlotExited(barrierDir: string, slot: number): void {
  for (const prefix of ["ready", "done"]) {
    try {
      fs.writeFileSync(path.join(barrierDir, `${prefix}.${slot}`), "", { flag: "wx" });
    } catch {
      // Slot marker already written or scratch dir cleaned up.
    }
  }
}

function spawnContender(cfg: ContenderConfig): Promise<ContenderResult> {
  return new Promise<ContenderResult>((resolve, reject) => {
    const child = spawn("bun", [FIXTURE, JSON.stringify(cfg)], {
      cwd: REPO,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr.on("data", (b: Buffer) => (err += b.toString()));
    child.on("error", (spawnErr) => {
      markSlotExited(cfg.barrierDir, cfg.slot);
      reject(spawnErr);
    });
    child.on("close", (code) => {
      markSlotExited(cfg.barrierDir, cfg.slot);
      try {
        resolve(JSON.parse(out) as ContenderResult);
      } catch {
        reject(new Error(`contender ${cfg.mode} exited ${code}: ${err.slice(0, 400)}`));
      }
    });
  });
}

function contendGroup<const Specs extends readonly ContenderSpec[]>(
  dir: string,
  lockDir: string,
  specs: Specs,
  barrierName = ".barrier",
): Promise<{ -readonly [K in keyof Specs]: ContenderResult }> {
  const barrierDir = path.join(dir, barrierName);
  fs.rmSync(barrierDir, { recursive: true, force: true });
  fs.mkdirSync(barrierDir, { recursive: true });
  const peers = specs.length;
  return Promise.all(
    specs.map((spec, slot) =>
      spawnContender({
        slot,
        peers,
        barrierDir,
        mode: spec.mode,
        dir,
        lockDir,
        minAttempts: spec.minAttempts,
        minWins: spec.minWins ?? 0,
        maxAttempts: spec.maxAttempts ?? Math.max(DEFAULT_MAX_ATTEMPTS, spec.minAttempts * 25),
        snapshot: spec.snapshot ?? { pid: 0, ino: 0 },
      }),
    ),
  ) as Promise<{ -readonly [K in keyof Specs]: ContenderResult }>;
}

function scratch(name: string): string {
  const dir = path.join(REPO, "data", "scratch", `${name}-${process.pid}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("DirLock holds under contending removers", () => {
  // admits: integration: removers acting on a stale or forged observation moving a live holder's
  // lock aside so a third contender acquires while the holder still runs (two holders); process
  // interleaving on `.break` and filesystem rename is runtime-only.
  test.each([
    ["break", "stale pid", (ino: number) => ({ pid: 999999, ino })],
    ["break", "live pid on another inode", (ino: number) => ({ pid: process.pid, ino: ino + 1 })],
    ["release", "forged owner", (ino: number) => ({ pid: 999999, ino })],
  ] as const)(
    "a live holder keeps sole ownership while two processes loop %s (%s) and another loops acquire",
    async (mode, _label, forge) => {
      const dir = scratch(`dir-lock-race-${mode}-${forge(0).pid}`);
      const held = acquireDirLockSync(dir);
      const ino = fs.statSync(held.lockDir).ino;
      try {
        const forged = forge(ino);
        const [r1, r2, acquirer] = await contendGroup(dir, held.lockDir, [
          { mode, minAttempts: 40, snapshot: forged },
          { mode, minAttempts: 40, snapshot: forged },
          { mode: "acquire", minAttempts: 40 },
        ]);
        expect([r1.errors, r2.errors, acquirer.errors]).toEqual([[], [], []]);
        expect(r1.attempts).toBeGreaterThanOrEqual(40);
        expect(r2.attempts).toBeGreaterThanOrEqual(40);
        expect(acquirer.attempts).toBeGreaterThanOrEqual(40);
        expect(r1.attempts + r2.attempts).toBeGreaterThan(50);
        expect(r1.wins + r2.wins).toBe(0);
        expect(acquirer.wins).toBe(0);
        expect(fs.statSync(held.lockDir).ino).toBe(ino);
        expect(fs.readFileSync(held.pidFile, "utf8").trim()).toBe(String(process.pid));
      } finally {
        held.release();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  // admits: integration: two processes inside the `.break` critical section at once, or a release
  // that throws EPERM at a remover, because the mutex is deleted in place while another takes it;
  // multi-process filesystem contention is runtime-only.
  test("four processes contending the break mutex never overlap and never throw", async () => {
    const dir = scratch("dir-lock-race-mutex");
    const lockDir = path.join(dir, ".eris-lock");
    try {
      const results = await contendGroup(
        dir,
        lockDir,
        [1, 2, 3, 4].map(() => ({ mode: "mutex" as const, minAttempts: 60 })),
      );
      expect(results.map((r) => r.errors)).toEqual([[], [], [], []]);
      expect(results.reduce((n, r) => n + r.overlaps, 0)).toBe(0);
      for (const r of results) expect(r.attempts).toBeGreaterThanOrEqual(60);
      expect(results.reduce((n, r) => n + r.attempts, 0)).toBeGreaterThan(200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // admits: integration: withDirLock's release finalizer throwing (an Effect defect) or acquire
  // failing with anything but lock-held when four processes break each other's locks (maxAgeMs 1);
  // multi-process Effect finalizer interleaving is runtime-only.
  test("four processes looping withDirLock (maxAgeMs 1) see only success or lock-held", async () => {
    const dir = scratch("dir-lock-race-with-lock");
    const lockDir = path.join(dir, ".eris-lock");
    try {
      const results = await contendGroup(
        dir,
        lockDir,
        [1, 2, 3, 4].map(() => ({ mode: "with-lock" as const, minAttempts: 40, minWins: 6 })),
      );
      expect(results.map((r) => r.errors)).toEqual([[], [], [], []]);
      expect(results.reduce((n, r) => n + r.wins, 0)).toBeGreaterThan(20);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // admits: integration: a breaker of an empty (pid-less) lockDir moving aside a populated lock a
  // creator renamed over it between snapshot and rmdir (two holders, leaked `.stale.*`
  // directories); multi-process filesystem rename interleaving is runtime-only.
  test("breaking empty lockDirs never lets two acquirers hold or leaks moved-aside directories", async () => {
    const dir = scratch("dir-lock-race-empty-break");
    const lockDir = path.join(dir, ".eris-lock");
    try {
      const results = await contendGroup(dir, lockDir, [
        ...[1, 2, 3].map(() => ({ mode: "break-empty" as const, minAttempts: 50 })),
        ...[1, 2, 3].map(() => ({
          mode: "acquire-marked" as const,
          minAttempts: 50,
          minWins: 4,
        })),
      ]);
      const acquirers = results.slice(3);
      expect(results.map((r) => r.errors)).toEqual([[], [], [], [], [], []]);
      expect(acquirers.reduce((n, r) => n + r.overlaps, 0)).toBe(0);
      expect(acquirers.reduce((n, r) => n + r.wins, 0)).toBeGreaterThan(0);
      expect(fs.readdirSync(dir).filter((n) => n.includes(".stale."))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  // admits: integration: multi-process OS scheduling and filesystem `.break` / `renameSync` contention across 4 child `bun` processes reclaiming one live-foreign-PID lock.
  test("four processes racing acquireDirLockSync with isHolderLive against a live foreign PID yield one winner per round", async () => {
    const dir = scratch("dir-lock-race-foreign");
    const lockDir = path.join(dir, ".eris-lock");
    try {
      for (let round = 0; round < 3; round++) {
        fs.mkdirSync(lockDir, { recursive: true });
        fs.writeFileSync(path.join(lockDir, "pid"), `${process.pid}\n`);
        const results = await contendGroup(
          dir,
          lockDir,
          [1, 2, 3, 4].map(() => ({
            mode: "reclaim-foreign" as const,
            minAttempts: 1,
            snapshot: { pid: process.pid, ino: 0 },
          })),
          `.barrier-${round}`,
        );
        expect(results.map((r) => r.errors)).toEqual([[], [], [], []]);
        expect(results.reduce((n, r) => n + r.overlaps, 0)).toBe(0);
        expect(results.reduce((n, r) => n + r.wins, 0)).toBe(1);
        expect(
          fs.readdirSync(dir).filter((n) => n.includes(".stale.") || n.includes(".break")),
        ).toEqual([]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
