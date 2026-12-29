import { DST_MAX_SEED } from "./prng.js";

/** The parts of `process` a pinned seed is read from. */
export interface DstSeedHost {
  readonly argv?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const FLAG = "--dst-seed";

function parseSeed(source: string, text: string | undefined): number {
  const seed = text !== undefined && /^\d{1,10}$/.test(text) ? Number(text) : Number.NaN;
  if (!(seed <= DST_MAX_SEED)) {
    throw new Error(`${source} needs an integer from 0 to ${DST_MAX_SEED}, got ${JSON.stringify(text ?? "")}`);
  }
  return seed;
}

function flagSeed(argv: ReadonlyArray<string>): number | undefined {
  const index = argv.findIndex((arg) => arg === FLAG || arg.startsWith(`${FLAG}=`));
  if (index < 0) return undefined;
  const arg = argv[index]!;
  return parseSeed(FLAG, arg === FLAG ? argv[index + 1] : arg.slice(FLAG.length + 1));
}

/**
 * The seed pinned for this process by `--dst-seed=<n>` or `DST_SEED=<n>`, or `undefined` when neither is
 * set (always so in a browser). A malformed seed, or two that differ, throws: running other seeds instead
 * would report a pass for a failure nobody replayed.
 */
export function readPinnedDstSeed(
  host: DstSeedHost | undefined = (globalThis as { readonly process?: DstSeedHost }).process,
): number | undefined {
  const fromFlag = flagSeed(host?.argv ?? []);
  const envText = host?.env?.["DST_SEED"];
  const fromEnv = envText === undefined ? undefined : parseSeed("DST_SEED", envText);
  if (fromFlag !== undefined && fromEnv !== undefined && fromFlag !== fromEnv) {
    throw new Error(`${FLAG}=${fromFlag} and DST_SEED=${fromEnv} name different seeds`);
  }
  return fromFlag ?? fromEnv;
}

/** `bun test` drops flags it does not know before a test can read them, so the command also sets `DST_SEED`. */
export function defaultDstReproCommand(seed: number): string {
  return `DST_SEED=${seed} bun test ${FLAG}=${seed}`;
}
