/**
 * The names and the synchronous file operations of `swapDirAtomic` (`swap-dir-atomic.ts`).
 *
 * Beside a live path `<parent>/<name>` the swap owns only these entries, and deletes only these:
 *   - `.<name>.tree.<12 hex>`: a tree, staged, live or replaced;
 *   - `.<name>.tree.<12 hex>.link`: the symlink about to be renamed over the live path;
 *   - `.<name>.tree.<12 hex>.prev`: a real directory moved aside by the first swap over it.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** A named step of `swapDirAtomic`; `SwapDirInput.faults` can fail any of them. */
export type SwapDirStep =
  | "recover"
  | "stage"
  | "write"
  | "verify"
  | "link"
  | "aside"
  | "swap"
  | "rollback"
  | "prune";

type Fault = (step: SwapDirStep) => void;

export interface SwapDirPaths {
  /** The live path, absolute. */
  readonly target: string;
  readonly parent: string;
  /** What every entry the swap owns starts with. */
  readonly prefix: string;
  readonly lockName: string;
}

export function swapDirPaths(target: string): SwapDirPaths {
  const live = resolve(target);
  const name = basename(live);
  return { target: live, parent: dirname(live), prefix: `.${name}.tree.`, lockName: `.${name}.swap-lock` };
}

export function newTreePath(paths: SwapDirPaths): string {
  return join(paths.parent, `${paths.prefix}${randomBytes(6).toString("hex")}`);
}

type OwnEntry = "tree" | "link" | "prev";

/** Which of the swap's own entries `name` is; `undefined` for anything else in the parent. */
function ownEntry(paths: SwapDirPaths, name: string): OwnEntry | undefined {
  if (!name.startsWith(paths.prefix)) return undefined;
  const match = /^[0-9a-f]{12}(?:\.(link|prev))?$/u.exec(name.slice(paths.prefix.length));
  if (match === null) return undefined;
  return (match[1] as "link" | "prev" | undefined) ?? "tree";
}

/** A relative path of plain segments, so the file it names is inside the tree. */
export function isInsideTree(rel: string): boolean {
  return !rel.includes("\0") && rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The live path is something a directory swap must not replace (a file, a socket). */
export class NotADirectory extends Error {}

/** The swap failed and the directory moved aside could not be put back; `prev` holds it. */
export class RollbackFailed extends Error {
  constructor(
    readonly prev: string,
    cause: unknown,
  ) {
    super("rollback failed", { cause });
  }
}

function liveKind(target: string): "none" | "link" | "dir" {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (st === undefined) return "none";
  if (st.isSymbolicLink()) return "link";
  if (st.isDirectory()) return "dir";
  throw new NotADirectory(target);
}

/**
 * Puts back the directory a killed run had moved aside: nothing at the live path and a `.prev`
 * beside it means the run died between its two renames.
 */
export function recoverPrevious(paths: SwapDirPaths): void {
  if (liveKind(paths.target) !== "none") return;
  const newest = readdirSync(paths.parent)
    .filter((name) => ownEntry(paths, name) === "prev")
    .map((name) => ({ path: join(paths.parent, name), at: lstatSync(join(paths.parent, name)).ctimeMs }))
    .sort((a, b) => b.at - a.at)[0];
  if (newest !== undefined) renameSync(newest.path, paths.target);
}

/**
 * Removes one owned entry, if it can. A link is unlinked: Node's `rmSync` follows it, so it throws
 * on a link to a directory and leaves a link whose tree is gone.
 */
function removeEntry(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
    else rmSync(path, { recursive: true, force: true });
  } catch {
    // absent, or left for the next run
  }
}

/** Starts a replaced tree's grace period: its age counts from now, not from when it was written. */
function stampReplaced(paths: SwapDirPaths): void {
  const name = readlinkSync(paths.target);
  if (ownEntry(paths, name) !== "tree") return;
  const now = new Date();
  try {
    utimesSync(join(paths.parent, name), now, now);
  } catch {
    // the link names no tree, so there is none to keep
  }
}

/**
 * Puts `tree` live with one rename of a symlink. A real directory at the live path cannot be
 * replaced by any single rename, so it is moved aside first and put back when the swap fails.
 * Synchronous from start to end: no signal handler or interruption runs between the renames.
 */
export function swapTreeIn(paths: SwapDirPaths, tree: string, fault: Fault): void {
  const link = `${tree}.link`;
  const prev = `${tree}.prev`;
  let movedAside = false;
  try {
    fault("link");
    // Throws when the tree is gone, so the live path never becomes a dangling link.
    lstatSync(tree);
    symlinkSync(basename(tree), link);
    const kind = liveKind(paths.target);
    if (kind === "link") stampReplaced(paths);
    if (kind === "dir") {
      fault("aside");
      renameSync(paths.target, prev);
      movedAside = true;
    }
    fault("swap");
    renameSync(link, paths.target);
  } catch (cause) {
    if (movedAside) {
      try {
        fault("rollback");
        renameSync(prev, paths.target);
      } catch {
        throw new RollbackFailed(prev, cause);
      }
    }
    removeEntry(link);
    throw cause;
  }
}

/**
 * Removes the swap's own leftovers, never the tree the live path names. A replaced or abandoned
 * tree stays until it is `graceMs` old, for a reader that resolved the link before the swap. The
 * new tree is already live, so an entry that cannot be removed waits for the next run.
 */
export function pruneOwn(paths: SwapDirPaths, graceMs: number, fault: Fault): void {
  let live: string;
  let names: string[];
  try {
    fault("prune");
    live = basename(readlinkSync(paths.target));
    names = readdirSync(paths.parent);
  } catch {
    return;
  }
  for (const name of names) {
    const kind = ownEntry(paths, name);
    if (kind === undefined || name === live) continue;
    const path = join(paths.parent, name);
    try {
      if (kind === "tree" && Date.now() - lstatSync(path).mtimeMs < graceMs) continue;
    } catch {
      continue;
    }
    removeEntry(path);
  }
}
