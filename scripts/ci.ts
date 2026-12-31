/**
 * The unified verification pipeline:
 *   bun scripts/ci.ts [--all | --only <gate,...> | --skip <gate,...> | --list | --help]
 *
 * `.github/workflows/ci.yml` runs every gate through this script so local and CI checks stay aligned.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Env = NodeJS.ProcessEnv;

export interface GateOutput {
  readonly exitCode: number;
  readonly text: string;
}

interface Context {
  readonly root: string;
  readonly env: Env;
}

const bun = (): string => process.execPath;

function run({ root, env }: Context, cmd: readonly string[], cwd = root): Promise<GateOutput> {
  return new Promise((resolve) => {
    const [program, ...args] = cmd;
    if (program === undefined) {
      resolve({ exitCode: 127, text: "empty command\n" });
      return;
    }
    let output = "";
    let settled = false;
    const finish = (exitCode: number, text: string): void => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, text });
    };
    try {
      const child = spawn(program, args, { cwd, env: { ...env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        finish(127, `${program}: not runnable (${error.message})\n`);
      });
      child.on("close", (code, signal) => {
        finish(code ?? (signal ? 128 : 1), output);
      });
    } catch (error) {
      finish(127, `${program}: not runnable (${error instanceof Error ? error.message : String(error)})\n`);
    }
  });
}

function runArchiveExtract(root: string, dest: string, env: Env): Promise<GateOutput> {
  return new Promise((resolve) => {
    let stderr = "";
    let gitCode: number | null = null;
    let tarCode: number | null = null;
    let settled = false;
    const finish = (exitCode: number, text: string): void => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, text });
    };
    const maybeDone = (): void => {
      if (gitCode === null || tarCode === null) return;
      finish(gitCode !== 0 ? gitCode : tarCode, stderr);
    };
    try {
      const git = spawn("git", ["archive", "HEAD"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      const tar = spawn("tar", ["-x", "-C", dest], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
      git.stdout.pipe(tar.stdin);
      git.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      tar.stdout.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      tar.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      git.on("error", (error) => {
        tar.stdin.destroy();
        finish(127, `git: not runnable (${error.message})\n`);
      });
      tar.on("error", (error) => {
        git.kill();
        finish(127, `tar: not runnable (${error.message})\n`);
      });
      git.on("close", (code) => {
        gitCode = code ?? 1;
        maybeDone();
      });
      tar.on("close", (code) => {
        tarCode = code ?? 1;
        maybeDone();
      });
    } catch (error) {
      finish(127, `archive failed (${error instanceof Error ? error.message : String(error)})\n`);
    }
  });
}

async function runSecretsGate(ctx: Context): Promise<GateOutput> {
  const work = mkdtempSync(join(tmpdir(), "hera-ci-secrets-"));
  try {
    const archive = await runArchiveExtract(ctx.root, work, ctx.env);
    if (archive.exitCode !== 0) return archive;
    return await run(ctx, ["gitleaks", "dir", work, "--config", ".gitleaks.toml", "--redact", "--no-banner"]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function runNpmPackGate(ctx: Context): Promise<GateOutput> {
  const work = mkdtempSync(join(tmpdir(), "hera-ci-pack-"));
  let log = "";
  const step = async (cmd: readonly string[], cwd = ctx.root): Promise<GateOutput> => {
    const result = await run(ctx, cmd, cwd);
    log += result.text;
    return result;
  };
  try {
    const build = await step([bun(), "run", "build:package"]);
    if (build.exitCode !== 0) return { exitCode: build.exitCode, text: log };

    const pack = await step(["npm", "pack", "./dist/npm", "--ignore-scripts", "--silent", "--pack-destination", work]);
    if (pack.exitCode !== 0) return { exitCode: pack.exitCode, text: log };
    const tarballName = pack.text.trim().split("\n").pop()?.trim() ?? "";
    if (tarballName === "") return { exitCode: 1, text: `${log}npm pack produced no tarball filename\n` };
    const tarball = join(work, tarballName);

    const dryRun = join(work, "dry-run");
    mkdirSync(dryRun, { recursive: true });
    const extract = await step(["tar", "-xzf", tarball, "-C", dryRun]);
    if (extract.exitCode !== 0) return { exitCode: extract.exitCode, text: log };

    const pkgDir = join(dryRun, "package");
    const version = await step(
      ["npm", "version", "0.0.0-ci-dry-run", "--no-git-tag-version", "--ignore-scripts", "--allow-same-version"],
      pkgDir,
    );
    if (version.exitCode !== 0) return { exitCode: version.exitCode, text: log };

    const dryPublish = await step(["npm", "publish", "--dry-run", "--ignore-scripts", "--tag", "ci-dry-run"], pkgDir);
    if (dryPublish.exitCode !== 0) return { exitCode: dryPublish.exitCode, text: log };

    const consumers = await step([join(ctx.root, "scripts", "check-consumers.sh"), tarball, join(work, "consumers")]);
    return { exitCode: consumers.exitCode, text: log };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const GATES = {
  "dst-regressions": (ctx) => run(ctx, [bun(), "run", "dst:regressions"]),
  typecheck: (ctx) => run(ctx, [bun(), "run", "typecheck"]),
  lint: (ctx) => run(ctx, [bun(), "run", "lint"]),
  // By package path: the 0.8 alias the tests read descriptors with also declares a `pragma` bin.
  // Narrowed to what Hera declares and ships: the walker also reads git-ignored build output under `data/`.
  pragma: (ctx) => run(ctx, [bun(), join(ctx.root, "node_modules/@sibylline-labs/pragma/bin/pragma.ts"), "lint", "--only", "src,pragma.ts"]),
  secrets: (ctx) => runSecretsGate(ctx),
  test: (ctx) => run(ctx, [bun(), "run", "test"]),
  "npm-pack": (ctx) => runNpmPackGate(ctx),
} satisfies Record<string, (ctx: Context) => Promise<GateOutput>>;

export type CiGateName = keyof typeof GATES;
export const ALL_CI_GATES = Object.keys(GATES) as readonly CiGateName[];
/** `test` and `npm-pack` both write `dist/npm` and saturate CPU/IO, so they run serially after light gates. */
const SERIAL: readonly CiGateName[] = ["test", "npm-pack"];

export type ParsedCiArgs =
  | { readonly ok: true; readonly mode: "all" | "only" | "skip"; readonly gates: readonly CiGateName[] }
  | { readonly ok: true; readonly mode: "list" }
  | { readonly ok: true; readonly mode: "help" }
  | { readonly ok: false; readonly error: string };

const USAGE = "usage: bun scripts/ci.ts [--all | --only <gate,...> | --skip <gate,...> | --list | --help]";

export function parseCiArgs(argv: readonly string[]): ParsedCiArgs {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === "--all")) {
    return { ok: true, mode: "all", gates: ALL_CI_GATES };
  }
  if (argv.length === 1 && argv[0] === "--list") return { ok: true, mode: "list" };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { ok: true, mode: "help" };
  const [flag, value, ...rest] = argv.length === 1 ? (argv[0] ?? "").split(/=(.*)/s, 2) : argv;
  if ((flag !== "--only" && flag !== "--skip") || !value || rest.length > 0) return { ok: false, error: USAGE };
  const names = value.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !(ALL_CI_GATES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `unknown gate ${unknown.map((name) => `'${name}'`).join(", ")} (expected: ${ALL_CI_GATES.join(", ")})`,
    };
  }
  const mode = flag === "--only" ? "only" : "skip";
  const gates = ALL_CI_GATES.filter((gate) => names.includes(gate) === (mode === "only"));
  return gates.length > 0 ? { ok: true, mode, gates } : { ok: false, error: "no gate left to run" };
}

const gitStatus = (root: string): string =>
  spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: root, encoding: "utf8" }).stdout;

async function runPipeline(gates: readonly CiGateName[], ctx: Context): Promise<number> {
  const before = gitStatus(ctx.root);
  const started = performance.now();
  const failed: CiGateName[] = [];
  const seconds = (since: number): string => `${((performance.now() - since) / 1000).toFixed(2)}s`;
  const runGate = async (gate: CiGateName): Promise<void> => {
    const start = performance.now();
    const { exitCode, text } = await GATES[gate](ctx);
    if (exitCode !== 0) failed.push(gate);
    console.log(`\n━━━ ${gate} (${exitCode === 0 ? "pass" : `FAIL exit=${exitCode}`}, ${seconds(start)})\n${text.trimEnd()}`);
  };
  await Promise.all(gates.filter((gate) => !SERIAL.includes(gate)).map(runGate));
  for (const gate of gates.filter((gate) => SERIAL.includes(gate))) await runGate(gate);

  const dirtied = gitStatus(ctx.root) !== before;
  if (dirtied) console.log("\nci: a gate changed the working tree");
  const notRun = ALL_CI_GATES.filter((gate) => !gates.includes(gate));
  if (notRun.length > 0) console.log(`\nci: not run: ${notRun.join(", ")}`);
  const ok = failed.length === 0 && !dirtied;
  console.log(
    `\nci: ${ok ? "PASSED" : "FAILED"} (${gates.length} gate(s) in ${seconds(started)}${failed.length > 0 ? `; failed: ${failed.join(", ")}` : ""})`,
  );
  return ok ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseCiArgs(argv);
  if (!parsed.ok) {
    console.error(`ci: ${parsed.error}`);
    return 2;
  }
  if (parsed.mode === "help" || parsed.mode === "list") {
    console.log(parsed.mode === "help" ? `${USAGE}\n\ngates: ${ALL_CI_GATES.join(", ")}` : ALL_CI_GATES.join("\n"));
    return 0;
  }
  return runPipeline(parsed.gates, { root: join(import.meta.dirname, ".."), env: process.env });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(await main(process.argv.slice(2)));
}
