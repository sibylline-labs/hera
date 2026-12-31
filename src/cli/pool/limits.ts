/**
 * How many items a pool runs at once and how long it may take, read from options, then the env, then a default.
 *
 * This module imports nothing: a CLI loads it at start-up.
 */

export const DEFAULT_POOL_CONCURRENCY = 8;
export const MAX_POOL_CONCURRENCY = 64;
export const DEFAULT_POOL_DEADLINE_MS = 60_000;

export interface PoolConcurrencyOptions {
  readonly concurrency?: number | undefined;
  readonly envVar?: string | undefined;
  readonly defaultConcurrency?: number | undefined;
  readonly maxConcurrency?: number | undefined;
}

export interface PoolDeadlineOptions {
  readonly deadlineMs?: number | undefined;
  readonly deadlineEnvVar?: string | undefined;
  readonly defaultDeadlineMs?: number | undefined;
}

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

/**
 * Resolves bounded pool concurrency (`opts.concurrency` -> `env[opts.envVar]` -> `defaultConcurrency ?? 8`),
 * clamped to `[1, maxConcurrency ?? 64]`.
 */
export function resolveConcurrency(
  opts: PoolConcurrencyOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const cap = parsePositiveInt(opts.maxConcurrency) ?? MAX_POOL_CONCURRENCY;
  const fallback = Math.min(
    cap,
    parsePositiveInt(opts.defaultConcurrency) ?? DEFAULT_POOL_CONCURRENCY,
  );
  const direct = parsePositiveInt(opts.concurrency);
  if (direct !== null) {
    return Math.min(cap, Math.max(1, direct));
  }
  if (opts.envVar) {
    const fromEnv = parsePositiveInt(env[opts.envVar]);
    if (fromEnv !== null) {
      return Math.min(cap, Math.max(1, fromEnv));
    }
  }
  return Math.max(1, fallback);
}

/**
 * Resolves a whole-pool deadline in milliseconds (`opts.deadlineMs` -> `env[opts.deadlineEnvVar]` -> `defaultDeadlineMs ?? 60_000`).
 *
 * `deadlineMs` and `defaultDeadlineMs` are milliseconds. The env var is integer seconds, as eris's
 * `ERIS_BATCH_TIMEOUT` is (`60` -> `60_000` ms); an unset, non-integer, zero or negative value falls
 * back to the default, never to "no deadline".
 */
export function resolveDeadlineMs(
  opts: PoolDeadlineOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const fallback =
    parsePositiveInt(opts.defaultDeadlineMs) ?? DEFAULT_POOL_DEADLINE_MS;
  const direct = parsePositiveInt(opts.deadlineMs);
  if (direct !== null) return direct;
  if (opts.deadlineEnvVar) {
    const fromEnvSeconds = parsePositiveInt(env[opts.deadlineEnvVar]);
    if (fromEnvSeconds !== null) return fromEnvSeconds * 1000;
  }
  return fallback;
}
