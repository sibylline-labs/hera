import { createRegistry, Harness } from "@earendil-works/pi-durable"
import { PiHarness } from "agents/harness/pi"
import { Lifecycle } from "agents/lifecycle"
import type { ConversationId } from "@earendil-works/pi-durable"
import type { TelemetryCarrier } from "@earendil-works/pi-telemetry"
import * as Effect from "effect/Effect"
import type { HeraDialSource } from "../../../core/config/dials.js"
import type { HeraManagedVariables } from "../../../core/config/managed-variables.js"
import { fn } from "../../../core/fn/index.js"
import type { AlarmDriver } from "../../durable-object/alarm-driver.js"
import { TenantDurableObject } from "../../durable-object/tenant-do.js"
import { HeraAgentEgress, type HeraAgentEgressModels, type HeraAgentUpstream } from "../egress/egress.js"
import { HeraAgentMeter } from "../egress/meter.js"
import { HERA_AGENT_PROVIDER } from "../models/catalog.js"
import { HeraAgentModelDial, runModel } from "../models/dial.js"
import { HeraAgentModels, type HeraAgentRunModel } from "../models/model-id.js"
import { HeraAgentTelemetry } from "../telemetry/index.js"
import { toRegistration } from "../tool/registration.js"
import { HERA_COMPOSITE_JOB, LifecycleAlarmDriver } from "./lifecycle-driver.js"
import { makeOperationResolver } from "./operation-resolver.js"
import { type HeraAgentRunModels, runModels } from "./run-models.js"
import type { HeraAgentDef, HeraAgentHost, HeraAgentReceipt, HeraAgentSubmit } from "./types.js"

/** Readings that are not a fault: the variable answered, or nobody has set one. */
const QUIET_SOURCES: ReadonlySet<HeraDialSource> = new Set<HeraDialSource>(["variable", "absent", "unconfigured"])

/**
 * `PiHarness` whose job dispatch ends in a telemetry flush. Pi's work runs in memory between alarm
 * dispatches, so spans end after `alarm()` returns; flushing when the harness job settles exports
 * them before an eviction can drop the buffer.
 */
class FlushingPiHarness extends PiHarness {
  constructor(
    options: ConstructorParameters<typeof PiHarness>[0],
    private readonly afterJob: () => void
  ) {
    super(options)
  }

  override async onJob(context: Parameters<PiHarness["onJob"]>[0]): ReturnType<PiHarness["onJob"]> {
    try {
      return await super.onJob(context)
    } finally {
      this.afterJob()
    }
  }
}

/**
 * Hosts Pi Durable on a `TenantDurableObject`. Pi's `Lifecycle` is installed lazily on
 * first use (`Lifecycle.install(this).use(harness)`; the constructor writes nothing) and owns the platform alarm; Hera's composite pass runs as its one host job
 * through a `LifecycleAlarmDriver`. `purgeStorage()` runs `dispose` in `beforePurge`, so the order
 * is driver clear → dispose → `deleteAll` → `abort`.
 */
export function agent<Env = Record<string, unknown>>(def: HeraAgentDef<Env>) {
  const model = def.model ?? HeraAgentModels.default
  const codeDefault = runModel(model, def.fallback)
  const makeDial = () =>
    HeraAgentModelDial.make({ name: def.modelVariable ?? HeraAgentModelDial.variableName(def.agent), model, fallback: def.fallback })
  // Built here when the variable is in use, so a bad name fails when the class is defined.
  let dial = def.variables === undefined && def.modelVariable === undefined ? undefined : makeDial()

  abstract class HeraAgentObject
    extends TenantDurableObject.configure<Env>({ ...def.durableObject, service: def.service })
    implements HeraAgentHost<Env>
  {
    #lifecycle: Lifecycle | undefined
    #harness: PiHarness | undefined
    #meter: HeraAgentMeter | undefined
    #telemetry: HeraAgentTelemetry | null | undefined
    #variables: HeraManagedVariables | null | undefined
    #runModels: HeraAgentRunModels | undefined
    #models: HeraAgentEgressModels | undefined
    #submitted: ((session: string, operationId: string) => Promise<boolean>) | undefined

    /** The model upstream; a test subclass answers `HeraAgentTest.script([...])`. */
    protected createEgressUpstream(): HeraAgentUpstream | undefined {
      return undefined
    }

    /** The reader for the model variable, built once; a test subclass answers its own. */
    protected createModelVariables(): HeraManagedVariables | undefined {
      return def.variables?.(this.env)
    }

    get #modelVariables(): HeraManagedVariables | undefined {
      if (this.#variables === undefined) this.#variables = this.createModelVariables() ?? null
      return this.#variables ?? undefined
    }

    get #pins(): HeraAgentRunModels {
      return (this.#runModels ??= runModels(this.ctx.storage.sql))
    }

    /**
     * The model a run started now would use: the variable's, or the code default when the variable is
     * unset, unreachable or refused. Never fails. Pass the answer to `submit({ model })` to start a run
     * on it later.
     */
    protected async resolveModel(): Promise<HeraAgentRunModel> {
      const variables = this.#modelVariables
      if (variables === undefined) return codeDefault
      const reader = (dial ??= makeDial())
      const { logger } = this
      const resolve = fn("HeraAgent.resolveModel")(function* () {
        const reading = yield* reader.read(variables)
        if (!QUIET_SOURCES.has(reading.source)) {
          yield* logger.warn("hera.agent.model_dial_fallback", { agent: def.agent, variable: reader.name, reason: reading.source })
        }
        return reading.model
      })
      return Effect.runPromise(resolve())
    }

    /** Pins the operation's model before Pi sees its prompt; `undefined` leaves it on the session's model. */
    async #pinRun(harness: PiHarness, input: HeraAgentSubmit): Promise<HeraAgentRunModel | undefined> {
      const session = harness.session(input.session)
      const pinned = this.#pins.get(session.id, input.operationId)
      if (pinned !== undefined) return pinned
      if (input.model === undefined && this.#modelVariables === undefined) return undefined
      // Pi already holds this operation unpinned: a pin now would move it in flight.
      if (await this.#submitted?.(session.id, input.operationId)) return undefined
      const chosen =
        input.model === undefined
          ? await this.resolveModel()
          : runModel(input.model, "fallback" in input.model ? input.model.fallback : def.fallback)
      const run = this.#pins.pin(session.id, input.operationId, chosen)
      this.#models?.register(run)
      // Pi sizes compaction and names spans by the session's model. A busy session keeps its own until
      // a later submit; the egress runs each pinned run on its pin either way.
      if (!(await session.busy())) await session.setModel({ provider: HERA_AGENT_PROVIDER, id: run.id })
      return run
    }

    /** One usage row per model request, in this object's SQLite (`_hera_agent_meter`). */
    get agentMeter(): HeraAgentMeter {
      return (this.#meter ??= HeraAgentMeter.sqlite(this.ctx.storage.sql))
    }

    protected get agentTelemetry(): HeraAgentTelemetry | undefined {
      if (this.#telemetry === undefined) {
        const config = def.telemetry?.(this.env)
        this.#telemetry =
          config === undefined
            ? null
            : HeraAgentTelemetry.make({ ...config, service: def.service, tenant: this.orgId, waitUntil: (p) => this.ctx.waitUntil(p) })
      }
      return this.#telemetry ?? undefined
    }

    #buildHarness(): PiHarness {
      return new FlushingPiHarness({
        harness: ({ storage, context, onWake }) => {
          const operations = makeOperationResolver(storage, context)
          const registry = createRegistry()
          registry.install({
            name: def.agent,
            sections: [{ key: "preamble", render: () => def.instructions, tag: false }],
            tools: def.tools(this).map((tool) => toRegistration(tool, operations)),
          })
          this.#submitted = async (session, operationId) =>
            (await storage.submissionByRequest(Number(session) as ConversationId, operationId, context)) !== undefined
          const models = HeraAgentEgress.make({
            config: def.egress(this.env),
            metadata: { tenant: this.orgId, agent: def.agent, service: def.service },
            model,
            fallback: codeDefault.fallback ?? undefined,
            meter: this.agentMeter,
            operationFor: async (sessionId) => (await operations.forProviderSession(sessionId))?.operationId,
            runModelFor: async (sessionId) => {
              const operation = await operations.forProviderSession(sessionId)
              return operation === undefined ? undefined : this.#pins.get(operation.session, operation.operationId)
            },
            upstream: this.createEgressUpstream(),
          })
          for (const pinned of this.#pins.all()) models.register(pinned)
          this.#models = models
          const telemetry = this.agentTelemetry?.context
          return Harness.open(
            storage,
            { models, registry, onWake, identity: { attribution: null }, ...(telemetry === undefined ? {} : { telemetry }) },
            context
          )
        },
        defaults: {
          model: { provider: HERA_AGENT_PROVIDER, id: model.id },
          ...(model.thinkingLevel === undefined ? {} : { thinkingLevel: model.thinkingLevel }),
        },
      }, () => this.#flush())
    }

    /** Installs Lifecycle with the harness on first use; the two are only ever built together. */
    protected get lifecycle(): Lifecycle {
      if (this.#lifecycle === undefined) {
        const harness = this.#buildHarness()
        this.#lifecycle = Lifecycle.install(this as never).use(harness)
        this.#harness = harness
      }
      return this.#lifecycle
    }

    /** The started Pi harness, for reads the doors do not cover (`pending`, `messages`). */
    protected async pi(): Promise<PiHarness> {
      const lifecycle = this.lifecycle
      await lifecycle.start()
      return this.#harness as PiHarness
    }

    protected override createAlarmDriver(): AlarmDriver {
      return new LifecycleAlarmDriver(() => this.lifecycle)
    }

    override async alarm(): Promise<void> {
      try {
        await this.lifecycle.alarm()
      } finally {
        this.#flush()
      }
    }

    /** Lifecycle's host-job dispatch: Hera's composite pass; Pi's own job goes to its capability. */
    async onJob({ job }: { readonly job: { readonly fn: string } }): Promise<{ rescheduleAt: number } | undefined> {
      if (job.fn !== HERA_COMPOSITE_JOB) return undefined
      const nextAt = await this.runCompositePass()
      return nextAt === null ? undefined : { rescheduleAt: nextAt }
    }

    async submit(input: HeraAgentSubmit): Promise<HeraAgentReceipt> {
      const harness = await this.pi()
      try {
        const run = await this.#pinRun(harness, input)
        const receipt = await harness.submit(input.prompt, {
          operationId: input.operationId,
          ...(input.session === undefined ? {} : { session: input.session }),
        })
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

    /** Closes Pi's in-memory resources and the meter. Durable state is untouched. */
    async dispose(): Promise<void> {
      this.agentMeter.close()
      if (this.#harness !== undefined) await this.#harness.dispose()
      await this.agentTelemetry?.flush()
    }

    protected override async beforePurge(): Promise<void> {
      await this.dispose()
      await this.lifecycle.disableAlarms()
    }

    /**
     * The trace carrier of the newest Pi task in conversation `session`, so a run-level span (the
     * consumer's `invoke_agent`) joins the trace its tasks ran in. Every task of a run shares that
     * trace; `undefined` before Pi has written a task, or for a record with no carrier.
     */
    protected runTraceCarrier(session: string): TelemetryCarrier | undefined {
      try {
        const sql = this.ctx.storage.sql
        if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pi_tasks'").toArray().length === 0) return undefined
        const raw = sql
          .exec("SELECT record FROM pi_tasks WHERE CAST(json_extract(record, '$.conversationId') AS TEXT) = ? ORDER BY id DESC LIMIT 1", session)
          .toArray()[0]?.record
        if (typeof raw !== "string") return undefined
        const trace = (JSON.parse(raw) as { readonly trace?: unknown }).trace
        return typeof trace === "object" && trace !== null && typeof (trace as TelemetryCarrier)["traceparent"] === "string"
          ? (trace as TelemetryCarrier)
          : undefined
      } catch {
        return undefined
      }
    }

    #flush(): void {
      const telemetry = this.agentTelemetry
      if (telemetry !== undefined) this.ctx.waitUntil(telemetry.flush())
    }
  }
  return HeraAgentObject
}
