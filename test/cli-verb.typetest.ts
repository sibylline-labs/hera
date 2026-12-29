// Compile-time layer requirement checks for `HeraCli.verb`, `runtime.verb`, and `HeraCli.handler`.
// Checked by root `tsc --noEmit` (`bun run lint` and `bun run typecheck`); outside `*.test.ts`
// so `@ts-expect-error` assertions live at the type rung rather than inside runtime test bodies.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  type ErisError,
  type HeraAuthorityCtx,
  HeraCli,
  HeraCliCtx,
  type HeraCliCtxShape,
  HeraLoggerService,
  Runner,
} from "../src/cli/index.js";
import {
  type HeraCliAuthority,
  type HeraCliAuthorityFor,
  verb as runtimeVerb,
} from "../src/cli/runtime/index.js";

class Store extends Context.Service<Store, { readonly count: number }>()("typetest/Store") {}
class Clock2 extends Context.Service<Clock2, { readonly tick: number }>()("typetest/Clock2") {}

declare const storeLayer: Layer.Layer<Store, never, never>;
declare const failingStoreLayer: Layer.Layer<Store, ErisError, never>;
declare const bothLayer: Layer.Layer<Store | Clock2, never, never>;
declare const incompleteStoreLayer: Layer.Layer<Store, ErisError, Clock2>;
declare const runnerOverrideLayer: Layer.Layer<Runner, never, never>;
declare const maybeOverride: boolean;

const CountArgs = Schema.Struct({ step: Schema.Number });
declare const plainAuth: HeraCliAuthority<undefined, "gate:skip">;
declare const argsAuth: HeraCliAuthority<typeof CountArgs, "gate:skip">;

const manifestArgs = HeraCli.args({
  flags: {
    step: HeraCli.flag.number({ summary: "Increment step", required: true }),
  },
});
declare const handlerAuth: HeraCliAuthorityFor<{ readonly step: number }, "gate:skip">;

// --- Positive cases (must compile) ---

export const plainVoid = HeraCli.verb({
  name: "plain-void",
  handler: () => Effect.void,
});

export const plainThrows = HeraCli.verb({
  name: "plain-throws",
  handler: () => {
    throw new Error("boom");
  },
});

export const authThrows = HeraCli.verb({
  name: "auth-throws",
  authority: plainAuth,
  handler: () => {
    throw new Error("boom");
  },
});

export const ambientOnly = HeraCli.verb({
  name: "ambient-only",
  args: CountArgs,
  handler: (args, ctx) =>
    Effect.gen(function* () {
      const cliCtx = yield* HeraCliCtx;
      const runner = yield* Runner;
      const logger = yield* HeraLoggerService;
      return args.step + ctx.cwd.length + cliCtx.cwd.length + Number(Boolean(runner)) + Number(Boolean(logger));
    }),
});

export const optionalAmbientOverrideSpread = HeraCli.verb({
  name: "ambient-override",
  ...(maybeOverride ? { layer: runnerOverrideLayer } : {}),
  handler: () => Effect.asVoid(Effect.service(Runner)),
});

export const withMatchingLayer = HeraCli.verb({
  name: "with-store",
  args: CountArgs,
  layer: failingStoreLayer,
  handler: (args, ctx) =>
    Effect.map(Effect.service(Store), (s) => s.count + args.step + ctx.cwd.length),
});

export const withSupersetLayerAndAmbient = HeraCli.verb({
  name: "with-superset",
  args: CountArgs,
  layer: bothLayer,
  handler: (args, ctx) =>
    Effect.gen(function* () {
      const s = yield* Store;
      const cliCtx = yield* HeraCliCtx;
      return s.count + args.step + cliCtx.cwd.length + ctx.cwd.length;
    }),
});

export const authorizedAmbientOnly = HeraCli.verb({
  name: "auth-ambient",
  args: CountArgs,
  authority: argsAuth,
  handler: (args, ctx, auth) => {
    const verbTag: "gate:skip" = auth.verb;
    return Effect.succeed(`${verbTag}:${args.step}:${ctx.cwd}`);
  },
});

export const authorizedWithLayer = HeraCli.verb({
  name: "auth-store",
  args: CountArgs,
  authority: argsAuth,
  layer: storeLayer,
  handler: (args, _ctx, auth) =>
    Effect.map(Effect.service(Store), (s) => `${auth.verb}:${s.count + args.step}`),
});

export const lazyAmbientHandler = HeraCli.handler(manifestArgs, (args, ctx) =>
  Effect.map(Effect.service(HeraCliCtx), (c) => args.step + c.cwd.length + ctx.cwd.length),
);

export const lazyLayeredHandler = HeraCli.handler(
  manifestArgs,
  (args) => Effect.map(Effect.service(Store), (s) => s.count + args.step),
  { layer: bothLayer },
);

export const lazyAuthorizedLayeredHandler = HeraCli.handler(manifestArgs, {
  authority: handlerAuth,
  layer: storeLayer,
  run: (args, _ctx, auth) =>
    Effect.map(Effect.service(Store), (s) => `${auth.verb}:${s.count + args.step}`),
});

// --- Negative cases (must fail tsc) ---

// @ts-expect-error non-ambient service Store with no layer on HeraCli.verb
HeraCli.verb({
  name: "missing-layer",
  handler: () => Effect.map(Effect.service(Store), (s) => s.count),
});

// @ts-expect-error non-ambient service Store with no layer on runtime.verb subpath export
runtimeVerb({
  name: "missing-layer-subpath",
  handler: () => Effect.map(Effect.service(Store), (s) => s.count),
});

// @ts-expect-error explicit undefined layer does not satisfy required Store layer
HeraCli.verb({
  name: "explicit-undefined-layer",
  layer: undefined,
  handler: () => Effect.service(Store),
});

// @ts-expect-error conditional spread leaves layer possibly undefined when Store is required
HeraCli.verb({
  name: "conditional-spread-missing-layer",
  ...(maybeOverride ? { layer: storeLayer } : {}),
  handler: () => Effect.service(Store),
});

// @ts-expect-error storeLayer does not provide Clock2
HeraCli.verb({
  name: "partial-layer",
  layer: storeLayer,
  handler: () => Effect.all([Effect.service(Store), Effect.service(Clock2)]),
});

HeraCli.verb({
  name: "layer-with-unprovided-rin",
  // @ts-expect-error layer itself requires unprovided Clock2 input
  layer: incompleteStoreLayer,
  handler: () => Effect.service(Store),
});

// @ts-expect-error authority-guarded verb requiring Store without layer
HeraCli.verb({
  name: "auth-missing-layer",
  authority: plainAuth,
  handler: (_args: undefined, _ctx: HeraCliCtxShape, _auth: HeraAuthorityCtx<"gate:skip">) =>
    Effect.service(Store),
});

HeraCli.verb({
  name: "auth-partial-layer",
  authority: plainAuth,
  // @ts-expect-error storeLayer does not provide Clock2 on authority-guarded verb
  layer: storeLayer,
  handler: (_args, _ctx, _auth) =>
    Effect.all([Effect.service(Store), Effect.service(Clock2)]),
});

// @ts-expect-error lazy HeraCli.handler requiring Store without options.layer
HeraCli.handler(manifestArgs, () => Effect.service(Store));

HeraCli.handler(
  manifestArgs,
  () => Effect.all([Effect.service(Store), Effect.service(Clock2)]),
  // @ts-expect-error lazy HeraCli.handler partial layer missing Clock2
  { layer: storeLayer },
);

// @ts-expect-error authority-guarded lazy HeraCli.handler requiring Store without layer
HeraCli.handler(manifestArgs, {
  authority: handlerAuth,
  run: () => Effect.service(Store),
});
