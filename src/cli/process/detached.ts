import { spawn } from "node:child_process";
import { buildChildEnv } from "./spawn.js";
import type { DetachedResult, DetachedSpec } from "./types.js";

/**
 * Starts `spec` in its own process group with no stdio and resolves once it has started. The child
 * is not registered for teardown, so nothing in this process ever signals it, and it is `unref()`'d,
 * so the event loop ends without it. Rejects when the child cannot be started.
 */
export function startDetachedChild(spec: DetachedSpec): Promise<DetachedResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(spec.cmd, [...(spec.args ?? [])], {
      cwd: spec.cwd,
      env: buildChildEnv(spec.env),
      detached: true,
      stdio: "ignore",
    });
    proc.on("error", reject);
    proc.once("spawn", () => {
      proc.unref();
      if (proc.pid === undefined) reject(new Error(`${spec.cmd} started without a pid`));
      else resolve({ pid: proc.pid });
    });
  });
}
