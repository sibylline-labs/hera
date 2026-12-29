import { execFileSync, spawnSync } from "node:child_process";
import { isatty } from "node:tty";
import { isProcessGroupAlive } from "./process-group.js";

const HELPER_TIMEOUT_MS = 2_000;

/**
 * `$1` is the saved `stty -g` line and `$2` is `reclaim` when the foreground group is dead. SIGTTOU
 * is ignored because a background process that sets the terminal is otherwise stopped by it. No
 * POSIX utility calls `tcsetpgrp`, so perl does; without perl the modes are still restored.
 */
const RESTORE_SCRIPT = `trap '' TTOU
[ "$2" = reclaim ] && perl -MPOSIX -e 'POSIX::tcsetpgrp(0, getpgrp())' 2>/dev/null
exec stty "$1"`;

/** This process's group and the terminal's foreground group; `undefined` when `ps` cannot say. */
function terminalGroups(): { readonly own: number; readonly foreground: number } | undefined {
  try {
    const out = execFileSync("ps", ["-o", "pgid=,tpgid=", "-p", String(process.pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: HELPER_TIMEOUT_MS,
    });
    const [own, foreground] = out.trim().split(/\s+/).map(Number);
    return own !== undefined && foreground !== undefined ? { own, foreground } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Saves the terminal's modes and returns the function that puts them back and makes this process's
 * group the foreground group again. Restoring does nothing when another live group holds the
 * terminal, as the user's shell does once the CLI was put in the background. Without a terminal on
 * stdin, stdout or stderr there is nothing to save.
 */
export function captureTerminal(): () => void {
  const fd = [0, 1, 2].find((n) => isatty(n));
  if (fd === undefined) return () => {};
  const saved = spawnSync("stty", ["-g"], {
    encoding: "utf8",
    stdio: [fd, "pipe", "ignore"],
    timeout: HELPER_TIMEOUT_MS,
  });
  const modes = saved.status === 0 ? saved.stdout.trim() : "";
  if (modes === "") return () => {};

  return () => {
    const groups = terminalGroups();
    const lost = groups !== undefined && groups.foreground !== groups.own;
    if (lost && isProcessGroupAlive(groups.foreground)) return;
    spawnSync("sh", ["-c", RESTORE_SCRIPT, "sh", modes, lost ? "reclaim" : ""], {
      stdio: [fd, "ignore", "ignore"],
      timeout: HELPER_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  };
}
