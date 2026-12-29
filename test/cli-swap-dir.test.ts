/**
 * `swapDirAtomic`: every step is failed in turn, once by a thrown fault and once by SIGKILL in a
 * separate process, and the live directory is then read from disk.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErisError } from "../src/cli/errors/index.js";
import { type SwapDirInput, type SwapDirStep, swapDirAtomic } from "../src/cli/fs/index.js";

const REPO = resolve(import.meta.dirname, "..");
const CRASH = join(REPO, "test", "fixtures", "swap-dir-crash.ts");
const NEW = { "a.txt": "new a\n", "sub/b.txt": "new b\n" };
const OLD_MTIME = new Date("2024-01-02T03:04:05Z");

type Start = "link" | "real directory";
const STEPS: readonly SwapDirStep[] = ["recover", "stage", "write", "verify", "link", "aside", "swap", "prune"];
/** `aside` is reached only over a real directory. */
const CASES = (["link", "real directory"] as const).flatMap((start) =>
  STEPS.filter((step) => step !== "aside" || start === "real directory").map((step) => ({ start, step })),
);

let root: string;
let target: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hera-swap-"));
  target = join(root, "live");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Every file below `dir`: its bytes, mode and mtime. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    const st = statSync(path);
    out[path.slice(realpathSync(dir).length + 1)] = `${readFileSync(path, "utf8")}|${st.mode & 0o777}|${st.mtimeMs}`;
  }
  return out;
}

const contents = (dir: string) =>
  Object.fromEntries(Object.entries(snapshot(realpathSync(dir))).map(([rel, v]) => [rel, v.split("|")[0]]));

const swap = (over: Partial<SwapDirInput<ErisError>> = {}) =>
  swapDirAtomic({ target, files: NEW, verify: () => Effect.void, graceMs: 0, ...over });

const failAt = (step: SwapDirStep) => (s: SwapDirStep) => {
  if (s === step) throw new Error(`injected fault at ${s}`);
};

async function slugOf(effect: Effect.Effect<unknown, ErisError>): Promise<string> {
  return (await Effect.runPromise(Effect.flip(effect))).slug;
}

/** An old directory at the live path: a real one, or a link to a tree as an earlier swap left it. */
async function seed(start: Start): Promise<Record<string, string>> {
  if (start === "link") {
    await Effect.runPromise(swap({ files: { "a.txt": "old a\n", "old/c.txt": "old c\n" } }));
  } else {
    mkdirSync(join(target, "old"), { recursive: true });
    writeFileSync(join(target, "a.txt"), "old a\n");
    writeFileSync(join(target, "old", "c.txt"), "old c\n");
    chmodSync(join(target, "a.txt"), 0o640);
  }
  const live = realpathSync(target);
  utimesSync(join(live, "a.txt"), OLD_MTIME, OLD_MTIME);
  return snapshot(live);
}

const liveSnapshot = () => snapshot(realpathSync(target));

/** The parent holds the live path, the tree it names when it is a link, and nothing else. */
function expectNoLeftovers(): void {
  const expected = lstatSync(target).isSymbolicLink() ? ["live", readlinkSync(target)] : ["live"];
  expect(readdirSync(root).sort()).toEqual(expected.sort());
}

describe("swapDirAtomic: SIGKILL at each step", () => {
  // admits: boundary-io: a crash that leaves a partial or missing directory, or a lock, stage or moved-aside copy the next run trips on; only a killed process over a real disk shows it.
  it.each(CASES)("$step over a $start: old or new is live, and the next run recovers", async ({ start, step }) => {
    const old = await seed(start);
    const run = spawnSync("bun", [CRASH, target, step], { cwd: REPO, encoding: "utf8" });
    expect({ signal: run.signal, stdout: run.stdout }).toEqual({ signal: "SIGKILL", stdout: "" });

    if (step === "prune") {
      expect(contents(target)).toEqual(NEW);
    } else if (start === "real directory" && step === "swap") {
      // The documented exception: between the two renames of the first swap nothing is live.
      expect(existsSync(target)).toBe(false);
    } else {
      expect(liveSnapshot()).toEqual(old);
    }

    // A next run that fails its own verify still puts the old directory back.
    const bad = ErisError.operational("bad-tree", { what: "bad tree" });
    expect(await slugOf(swap({ verify: () => Effect.fail(bad) }))).toBe("bad-tree");
    if (step === "prune") expect(contents(target)).toEqual(NEW);
    else expect(liveSnapshot()).toEqual(old);

    await Effect.runPromise(swap());
    expect(contents(target)).toEqual(NEW);
    expectNoLeftovers();
  });
});

describe("swapDirAtomic: a failed or interrupted run", () => {
  // admits: boundary-io: a failed step that changes the previous directory or leaves a stage, link or lock; runtime fs state.
  it.each(CASES.filter((c) => c.step !== "prune"))(
    "a fault at $step over a $start leaves the previous directory byte-identical",
    async ({ start, step }) => {
      const old = await seed(start);
      const wasLink = lstatSync(target).isSymbolicLink();
      expect(await slugOf(swap({ faults: failAt(step) }))).toBe("dir-swap-failed");
      expect(liveSnapshot()).toEqual(old);
      expect(lstatSync(target).isSymbolicLink()).toBe(wasLink);
      expectNoLeftovers();
    },
  );

  // admits: integration: the release order of the lock, the stage and the swap when verify never answers; no type sees an interrupted fiber.
  it("an interrupt while verify runs leaves the previous directory and no stage", async () => {
    const old = await seed("link");
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const verifying = yield* Deferred.make<string>();
        const fiber = yield* Effect.forkChild(
          swap({ verify: (tree) => Effect.andThen(Deferred.succeed(verifying, tree), Effect.never) }),
        );
        const tree = yield* Deferred.await(verifying);
        expect(existsSync(join(tree, "sub", "b.txt"))).toBe(true);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(liveSnapshot()).toEqual(old);
    expectNoLeftovers();
  });

  // admits: boundary-io: a tree removed under the run (a stolen lock, a sweeper) would put a dangling link live.
  it("does not go live when the staged tree is gone", async () => {
    const old = await seed("link");
    const verify = (tree: string) => Effect.sync(() => rmSync(tree, { recursive: true }));
    expect(await slugOf(swap({ verify }))).toBe("dir-swap-failed");
    expect(liveSnapshot()).toEqual(old);
    expectNoLeftovers();
  });

  // admits: boundary-io: a rollback that fails must keep the only copy of the old directory and name it, and the next run must restore it.
  it("keeps the moved-aside directory when it cannot be put back, and the next run restores it", async () => {
    const old = await seed("real directory");
    const faults = (s: SwapDirStep) => {
      if (s === "swap" || s === "rollback") throw new Error(s);
    };
    const err = await Effect.runPromise(Effect.flip(swap({ faults })));
    expect(err.slug).toBe("dir-swap-rollback-failed");
    const prev = readdirSync(root).find((n) => n.endsWith(".prev"));
    expect(err.what).toContain(String(prev));
    expect(await slugOf(swap({ faults: failAt("stage") }))).toBe("dir-swap-failed");
    expect(liveSnapshot()).toEqual(old);
  });

  // admits: integration: two runs on one target, where the second would prune or replace the first's stage.
  it("refuses a second run on the same target while one is under way", async () => {
    let second: string | undefined;
    await Effect.runPromise(
      swap({ verify: () => Effect.promise(async () => void (second = await slugOf(swap()))) }),
    );
    expect(second).toBe("lock-held");
    expect(contents(target)).toEqual(NEW);
  });
});

describe("swapDirAtomic: what it writes, keeps and refuses", () => {
  // admits: boundary-io: a staged file or directory readable by others; modes exist only on disk.
  it("creates a missing target, with 0700 directories and 0600 files", async () => {
    target = join(root, "nested", "live");
    const result = await Effect.runPromise(swap());
    expect(result).toEqual({ target, tree: join(root, "nested", readlinkSync(target)) });
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect([mode(result.tree), mode(join(result.tree, "sub"))]).toEqual([0o700, 0o700]);
    expect([mode(join(result.tree, "a.txt")), mode(join(result.tree, "sub/b.txt"))]).toEqual([0o600, 0o600]);
  });

  // admits: boundary-io: a prune that deletes a neighbour whose name nearly matches, follows a link, or removes a tree a reader still holds; names and ages are runtime state.
  it("deletes only its own staging names, and a replaced tree only once graceMs has passed", async () => {
    const hex = "0123456789ab";
    const kept = [
      `.live.tree.${hex}.bak`,
      `.live.tree.${hex.toUpperCase()}`,
      `.live.tree.${hex}0`,
      `.live.${hex}`,
      `.other.tree.${hex}`,
      `live.tree.${hex}`,
    ];
    for (const name of kept) mkdirSync(join(root, name));
    writeFileSync(join(root, kept[0] as string, "f"), "keep");
    // An own name that is a link to a neighbour: the link goes, the neighbour stays.
    symlinkSync(kept[0] as string, join(root, `.live.tree.${hex}.link`));

    await seed("link");
    const replaced = realpathSync(target);
    utimesSync(replaced, OLD_MTIME, OLD_MTIME);
    await Effect.runPromise(swap({ graceMs: 60_000 }));
    expect(existsSync(join(replaced, "a.txt"))).toBe(true);
    expect(readdirSync(root)).toEqual(expect.arrayContaining(kept));
    expect(readFileSync(join(root, kept[0] as string, "f"), "utf8")).toBe("keep");

    utimesSync(replaced, OLD_MTIME, OLD_MTIME);
    await Effect.runPromise(swap({ graceMs: 60_000 }));
    expect(existsSync(replaced)).toBe(false);
    expect(readdirSync(root)).toEqual(expect.arrayContaining(kept));
    expect(existsSync(join(root, `.live.tree.${hex}.link`))).toBe(false);
  });

  // admits: algorithmic: which relative paths leave the tree is string logic over caller data.
  it.each(["../x", "/etc/x", "a/../../x", "a//b", "./a", ""])("refuses the file path %j and writes nothing", async (rel) => {
    expect(await slugOf(swap({ files: { ok: "1", [rel]: "2" } }))).toBe("dir-swap-refused");
    expect(readdirSync(root)).toEqual([]);
  });

  // admits: boundary-io: a rename of a link over a file succeeds, so without the check the file is lost.
  it("refuses a target that is a file and leaves it", async () => {
    writeFileSync(target, "a file\n");
    expect(await slugOf(swap())).toBe("dir-swap-refused");
    expect(readFileSync(target, "utf8")).toBe("a file\n");
    expectNoLeftovers();
  });
});
