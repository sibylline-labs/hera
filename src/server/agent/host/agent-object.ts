import type { TaskId } from "@earendil-works/pi-durable"
import type { PiHarness } from "agents/harness/pi"
import { Lifecycle } from "agents/lifecycle"
import type { TelemetryCarrier } from "@earendil-works/pi-telemetry"
import * as Effect from "effect/Effect"
import type { HeraDialSource } from "../../../core/config/dials.js"
import type { HeraManagedVariables } from "../../../core/config/managed-variables.js"
import { fn } from "../../../core/fn/index.js"
import type { AlarmDriver } from "../../durable-object/alarm-driver.js"
import { TenantDurableObject } from "../../durable-object/tenant-do.js"
import type { HeraTenantDurableObjectOptions } from "../../durable-object/types.js"
import type { HeraAgentToolDecision, HeraAgentWaitingTool } from "../capability/types.js"
import type { HeraAgentEgressModels, HeraAgentUpstream } from "../egress/egress.js"
import { HeraAgentMeter } from "../egress/meter.js"
import { HERA_AGENT_PROVIDER } from "../models/catalog.js"
import type { HeraAgentRunModel } from "../models/model-id.js"
import { HeraModelTiers } from "../models/tiers.js"
import { type HeraAgentTelemetry, makeHostAgentTelemetry } from "../telemetry/agent-telemetry.js"
import { buildHarness } from "./build-harness.js"
import { HERA_COMPOSITE_JOB, LifecycleAlarmDriver } from "./lifecycle-driver.js"
import { readRunTraceCarrier } from "./operation-resolver.js"
import { type PlanLedger, planLedger } from "./plan-ledger.js"
import { promptChunkStore } from "./prompt-chunks.js"
import { type HeraAgentRunModels, runModels, storedRunModel } from "./run-models.js"
import { RunScope } from "./run-scope.js"
import { isPiSealedError, makePiSealedError, type SealedPiHarness } from "./sealed-harness.js"
import { TOOL_DECISION, TOOL_DECISION_KEY } from "./tool-gate.js"
import type { HeraAgentBinding, HeraAgentHost, HeraAgentReceipt, HeraAgentSubmit } from "./types.js"

/** Readings that are not a fault: the variable answered, or nobody has set one. */
const QUIET_SOURCES: ReadonlySet<HeraDialSource> = new Set<HeraDialSource>(["variable", "absent", "unconfigured"])

/**
 * Hosts Pi Durable on a `TenantDurableObject`. Pi's `Lifecycle` is installed lazily on
 * first use (`Lifecycle.install(this).use(harness)`; the constructor writes nothing) and owns the platform alarm; Hera's composite pass runs as its one host job
 * through a `LifecycleAlarmDriver`. `purgeStorage()` runs `dispose` in `beforePurge`, so the order
 * is driver clear → dispose → `deleteAll` → `abort`, and Pi's storage is sealed once `purgeStorage()`
 * begins or `dispose()` runs.
 */
export abstract class HeraAgentObject<Env> extends TenantDurableObject<Env> implements HeraAgentHost<Env> {
  readonly #binding: HeraAgentBinding<Env>
  #lifecycle: Lifecycle | undefined
  #harness: SealedPiHarness | undefined
  #meter: HeraAgentMeter | undefined
  #telemetry: HeraAgentTelemetry | null | undefined
  #variables: HeraManagedVariables | null | undefined
  #runModels: HeraAgentRunModels | undefined
  #ledger: PlanLedger | undefined
  #models: HeraAgentEgressModels | undefined
  #submitted: ((session: string, operationId: string) => Promise<boolean>) | undefined
  #flushPending = false
  readonly #runScope = new RunScope()

  constructor(ctx: DurableObjectState, env: Env, binding: HeraAgentBinding<Env>, options?: HeraTenantDurableObjectOptions) {
    const { service, durableObject } = binding.def
    super(ctx, env, { ...durableObject, service, ...options, migrations: options?.migrations ?? durableObject?.migrations })
    this.#binding = binding
  }

  #isSealed(): boolean {
    return this.isPurging() || this.isPurged()
  }

  #assertUnsealed(operation: string): void {
    if (this.#isSealed()) throw makePiSealedError(operation)
  }

  /** The model upstream; a test subclass answers `HeraAgentTest.script([...])`. */
  protected createEgressUpstream(): HeraAgentUpstream | undefined {
    return undefined
  }

  /** The reader for the model variable, built once; a test subclass answers its own. */
  protected createModelVariables(): HeraManagedVariables | undefined {
    return this.#binding.def.variables?.(this.env)
  }

  get #modelVariables(): HeraManagedVariables | undefined {
    if (this.#variables === undefined) this.#variables = this.createModelVariables() ?? null
    return this.#variables ?? undefined
  }

  get #plans(): PlanLedger {
    return (this.#ledger ??= planLedger(this.meteredSql, Date.now, () => this.#assertUnsealed("agent.state")))
  }

  get #pins(): HeraAgentRunModels {
    return (this.#runModels ??= runModels(this.meteredSql))
  }

  /**
   * The model a run started now would use: the variable's, or the code default when the variable is
   * unset, unreachable or refused. Never fails. Pass the answer to `submit({ model })` to start a run
   * on it later.
   */
  protected async resolveModel(): Promise<HeraAgentRunModel> {
    const variables = this.#modelVariables
    const { def, model, dial } = this.#binding
    if (variables === undefined) return model
    const reader = dial()
    const { logger } = this
    const resolve = fn("HeraAgent.resolveModel")(function* () {
      const reading = yield* reader.read(variables)
      for (const [variable, reason] of [[reader.name, reading.source], [HeraModelTiers.variable, reading.tiers]] as const) {
        if (!QUIET_SOURCES.has(reason)) yield* logger.warn("hera.agent.model_dial_fallback", { agent: def.agent, variable, reason })
      }
      return reading.model
    })
    return Effect.runPromise(resolve())
  }

  /** Pins the operation's model before Pi sees its prompt; `undefined` leaves it on the session's model. */
  async #pinRun(harness: SealedPiHarness, input: HeraAgentSubmit): Promise<HeraAgentRunModel | undefined> {
    const session = harness.session(input.session)
    harness.assertOpen("pi.pin")
    const pinned = this.#pins.get(session.id, input.operationId)
    if (pinned !== undefined) return pinned
    if (input.model === undefined && this.#modelVariables === undefined) return undefined
    // Pi already holds this operation unpinned: a pin now would move it in flight.
    if (await this.#submitted?.(session.id, input.operationId)) return undefined
    const chosen = input.model === undefined ? await this.resolveModel() : storedRunModel(input.model)
    harness.assertOpen("pi.pin")
    const run = this.#pins.pin(session.id, input.operationId, chosen)
    this.#models?.register(run)
    // Pi sizes compaction and names spans by the session's model. A busy session keeps its own until
    // a later submit; the egress runs each pinned run on its pin either way.
    if (!(await session.busy())) await session.setModel({ provider: HERA_AGENT_PROVIDER, id: run.id })
    return run
  }

  /** One usage row per model request, in this object's SQLite (`_hera_agent_meter`). */
  get agentMeter(): HeraAgentMeter {
    return (this.#meter ??= HeraAgentMeter.sqlite(this.meteredSql))
  }

  protected get agentTelemetry(): HeraAgentTelemetry | undefined {
    if (this.#telemetry === undefined) {
      const { def } = this.#binding
      const config = def.telemetry?.(this.env)
      this.#telemetry =
        config === undefined
          ? null
          : makeHostAgentTelemetry({ ...config, service: def.service, tenant: this.orgId, waitUntil: (p) => this.ctx.waitUntil(p) }, () => this.#flush())
    }
    return this.#telemetry ?? undefined
  }

  #buildHarness(): SealedPiHarness {
    return buildHarness(
      {
        host: this,
        binding: this.#binding,
        env: this.env,
        tenant: this.orgId,
        logger: this.logger,
        meter: this.agentMeter,
        pins: this.#pins,
        plans: this.#plans,
        chunks: promptChunkStore(this.meteredSql, () => this.#assertUnsealed("agent.state")),
        upstream: () => this.createEgressUpstream(),
        telemetry: () => this.#runScope.over(this.agentTelemetry?.context),
        opened: ({ models, submitted }) => {
          this.#models = models
          this.#submitted = submitted
        },
      },
      () => this.#isSealed(),
      () => this.#flush()
    )
  }

  #ensureLifecycle(): Lifecycle {
    if (this.#lifecycle === undefined) {
      const harness = this.#buildHarness()
      this.#lifecycle = Lifecycle.install(this as never).use(harness)
      this.#harness = harness
    }
    return this.#lifecycle
  }

  /** Installs Lifecycle with the harness on first use; refuses once `purgeStorage()` has begun. */
  protected get lifecycle(): Lifecycle {
    this.#assertUnsealed("lifecycle")
    return this.#ensureLifecycle()
  }

  /** The started Pi harness, for reads the doors do not cover (`pending`, `messages`); sealed under purge or after `dispose()`. */
  protected async pi(): Promise<PiHarness> {
    this.#assertUnsealed("pi")
    const lifecycle = this.#ensureLifecycle()
    const harness = this.#harness as SealedPiHarness
    harness.assertOpen("pi")
    await lifecycle.start()
    harness.assertOpen("pi")
    return harness
  }

  protected override createAlarmDriver(): AlarmDriver {
    return new LifecycleAlarmDriver(this.ctx.storage.sql, () => this.#ensureLifecycle(), () => this.#isSealed())
  }

  override async alarm(): Promise<void> {
    if (this.#isSealed()) return
    try {
      await this.#ensureLifecycle().alarm()
    } catch (err) {
      if (this.#isSealed() && isPiSealedError(err)) {
        await this.#lifecycle?.disableAlarms()
        return
      }
      throw err
    } finally {
      this.#flush()
    }
  }

  /** Lifecycle's host-job dispatch: Hera's composite pass; Pi's own job goes to its capability. */
  async onJob({ job }: { readonly job: { readonly fn: string } }): Promise<{ rescheduleAt: number } | undefined> {
    if (job.fn !== HERA_COMPOSITE_JOB || this.#isSealed()) return undefined
    const nextAt = await this.runCompositePass()
    return nextAt === null || this.#isSealed() ? undefined : { rescheduleAt: nextAt }
  }

  async submit(input: HeraAgentSubmit): Promise<HeraAgentReceipt> {
    const harness = (await this.pi()) as SealedPiHarness
    try {
      const run = await this.#pinRun(harness, input)
      // Open Pi first: work it resumes must not start inside this run's scope.
      await harness.pi()
      const { operationId, session } = input
      const receipt = await this.#runScope.within(input.run, () =>
        harness.submit(input.prompt, { operationId, ...(session === undefined ? {} : { session }) })
      )
      // Export the run's spans once it settles, even when it settles inside this invocation.
      this.ctx.waitUntil(harness.wait(receipt.operationId, { session: receipt.session }).then(() => this.#flush(), () => this.#flush()))
      return { operationId: receipt.operationId, session: receipt.session, accepted: receipt.accepted, ...(run === undefined ? {} : { model: run }) }
    } finally {
      this.#flush()
    }
  }

  async cancel(input: { readonly operationId: string; readonly session?: string | undefined }): Promise<{ readonly cancelled: boolean }> {
    const harness = await this.pi()
    const cancelled = await harness.abort({
      operationId: input.operationId,
      ...(input.session === undefined ? {} : { session: input.session }),
    })
    return { cancelled }
  }

  async waitingTools(): Promise<ReadonlyArray<HeraAgentWaitingTool>> {
    this.#assertUnsealed("agent.waitingTools")
    return this.#plans.waiting()
  }

  async decideTool(decision: HeraAgentToolDecision): Promise<{ readonly accepted: boolean }> {
    const harness = await this.pi()
    const decided = this.#plans.decide(decision)
    if (decided === undefined) return { accepted: false }
    // Sent for a repeated decision too: the first caller may have died between the row and the signal.
    await harness.signal(decided.taskId as TaskId, TOOL_DECISION, TOOL_DECISION_KEY, {})
    return { accepted: decided.accepted }
  }

  /** Closes Pi's in-memory resources and the meter. Durable state is untouched. */
  async dispose(): Promise<void> {
    this.agentMeter.close()
    if (this.#harness !== undefined) await this.#harness.dispose()
    await this.agentTelemetry?.flush()
  }

  protected override async beforePurge(): Promise<void> {
    const disabling = this.#ensureLifecycle().disableAlarms()
    await this.dispose()
    await disabling
  }

  /**
   * The trace carrier Pi stored for the run `operationId`, to end it with `invokeAgent({ run })` in any
   * isolate. With no `operationId`, the carrier of the newest task in conversation `session`, which another
   * run may own. `undefined` before Pi has written the record, or for one with no carrier.
   */
  protected runTraceCarrier(session: string, operationId?: string): TelemetryCarrier | undefined {
    return readRunTraceCarrier(this.meteredSql, session, operationId)
  }

  #flush(): void {
    const telemetry = this.agentTelemetry
    if (telemetry === undefined || this.#flushPending) return
    this.#flushPending = true
    this.ctx.waitUntil(Promise.resolve().then(() => ((this.#flushPending = false), telemetry.flush())))
  }
}
