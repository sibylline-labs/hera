/**
 * Resolves a typed action link in a `--json` response (`_links.next` by default) into an argv the
 * caller may run. It never runs anything and never yields shell text: a link resolves only when it
 * names a `verb` in the caller's allowlist and every argument renders as an argv word. Anything
 * else is a refusal, with no fallback.
 */

import { Result } from "effect";
import { decodeHalLinks } from "../../core/hal/index.js";
import type { HalActionLink, HalLink } from "../../core/hal/schema.js";
import { halActionArgv, isHalArgvRefusal } from "./argv.js";

/** A link that resolved: the verb, its arguments, and the argv to run (verb words first). */
export interface HalResolvedAction {
  readonly rel: string;
  readonly verb: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly argv: readonly string[];
  readonly why?: string | undefined;
}

/** Why a link did not resolve. */
export type HalActionRefusalReason =
  | "no_links"
  | "invalid_links"
  | "no_rel"
  | "not_verb"
  | "verb_not_allowed"
  | "invalid_arg";

export interface HalActionRefusal {
  readonly reason: HalActionRefusalReason;
  readonly rel: string;
  readonly detail: string;
}

export interface ResolveHalActionOptions {
  /** The verbs the caller will run (`"deploy"`, `"yak issue"`). Required: an empty set allows none. */
  readonly verbs: Iterable<string>;
  /** The rel to follow. Default `"next"`. */
  readonly rel?: string | undefined;
}

function refusal(reason: HalActionRefusalReason, rel: string, detail: string): HalActionRefusal {
  return { reason, rel, detail };
}

function linksOf(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  return (body as { readonly _links?: unknown })._links;
}

function asAction(link: HalLink | undefined): HalActionLink | undefined {
  return link !== undefined && "verb" in link ? (link as HalActionLink) : undefined;
}

/** `body`'s `_links[rel]` as a runnable argv, or why it is not one. */
export function resolveHalAction(
  body: unknown,
  options: ResolveHalActionOptions,
): Result.Result<HalResolvedAction, HalActionRefusal> {
  const rel = options.rel ?? "next";
  const raw = linksOf(body);
  if (raw === undefined) return Result.fail(refusal("no_links", rel, "the response has no _links"));
  const decoded = decodeHalLinks(raw);
  if (Result.isFailure(decoded)) {
    return Result.fail(refusal("invalid_links", rel, decoded.failure.message));
  }
  const link = (decoded.success as Readonly<Record<string, HalLink | undefined>>)[rel];
  if (link === undefined) return Result.fail(refusal("no_rel", rel, `_links has no ${rel}`));
  const action = asAction(link);
  if (action?.verb === undefined) {
    return Result.fail(refusal("not_verb", rel, `_links.${rel} names no verb`));
  }
  const allowed = new Set(options.verbs);
  if (!allowed.has(action.verb)) {
    return Result.fail(refusal("verb_not_allowed", rel, `verb ${JSON.stringify(action.verb)} is not allowed`));
  }
  const args = action.args ?? {};
  const argv = halActionArgv(action.verb, args);
  if (isHalArgvRefusal(argv)) {
    return Result.fail(refusal("invalid_arg", rel, `argument ${argv.key}: ${argv.detail}`));
  }
  return Result.succeed({ rel, verb: action.verb, args, argv, why: action.why });
}
