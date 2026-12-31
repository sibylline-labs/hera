/**
 * Runs a command with a core-file limit of 0, for a child that ends by SIGQUIT: on a Linux host that
 * collects cores, writing one can take over a minute. `exec` keeps the pid and the ending signal.
 */
export const noCore = (cmd: string, args: ReadonlyArray<string>): [string, Array<string>] => [
  "sh",
  ["-c", 'ulimit -c 0 && exec "$@"', "sh", cmd, ...args],
];
