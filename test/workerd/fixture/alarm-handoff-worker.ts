import { type HeraJobRegistry, TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<HandoffOrg>
}

/** A job that outlives its alarm invocation: the handoff is scaled from 14 minutes to 150 ms. */
export class HandoffOrg extends TenantDurableObject.configure<Env>({
  service: "workerd-handoff",
  alarmHandoffMs: 150,
  alarmErrorBackoffMs: 300,
}) {
  static readonly jobs = {
    slow: async (_nowMs: number, self: HandoffOrg) => {
      self.events.push("job-start")
      while (!self.released) await new Promise((resolve) => setTimeout(resolve, 20))
      await self.ctx.storage.put("done", true)
      self.events.push("job-end")
      return null
    },
  } satisfies HeraJobRegistry<HandoffOrg>

  /** In memory on purpose: it is empty again on any other instance. */
  readonly events: Array<string> = []
  /** Ends the job, so the test decides when, not a clock. */
  released = false

  override async alarm(): Promise<void> {
    this.events.push("alarm-in")
    await super.alarm()
    this.events.push("alarm-out")
  }

  async seed(): Promise<void> {
    await this.runWithTenantCtx(this.jobs.schedule("slow", Date.now()))
  }

  /** A write while the pass is kept: its slot sync wakes the object at the job's lease. */
  async write(): Promise<void> {
    await this.runWithTenantCtx(this.scheduleDomainAlarm(Date.now() + 3_600_000))
  }

  release(): void {
    this.released = true
  }

  observe() {
    return { events: this.events, nextJobAt: this.jobs.nextAt("slow") }
  }
}

/** Work under a 60 s floor, which only the in-memory timer can finish inside the test. */
export class FlooredOrg extends TenantDurableObject.configure<Env>({
  service: "workerd-floor",
  alarmMinDelayMs: 60_000,
}) {
  readonly sent: Array<string> = []

  protected override deliverOutboxBatch(records: ReadonlyArray<{ readonly id: string }>): void {
    for (const record of records) this.sent.push(record.id)
  }

  async seed(): Promise<number> {
    await this.runWithTenantCtx(
      this.db.transactWithOutbox((tx) => tx.enqueueOutbox({ id: "evt_1", type: "item.created@1", payload: {} }))
    )
    return ((await this.ctx.storage.getAlarm()) ?? 0) - Date.now()
  }

  observe() {
    return { sent: this.sent, pending: this.getPendingOutboxRecords().length }
  }
}

export default {
  async fetch(request: Request, env: Env & { readonly FLOORED: DurableObjectNamespace<FlooredOrg> }): Promise<Response> {
    const url = new URL(request.url)
    const name = "org:01ARZ3NDEKTSV4RRFFQ69G5FAV"
    const org = env.ORG.getByName(name)
    const floored = env.FLOORED.getByName(name)
    switch (url.pathname) {
      case "/seed":
        return Response.json({ ok: true, answer: await org.seed() })
      case "/write":
        return Response.json({ ok: true, answer: await org.write() })
      case "/release":
        return Response.json({ ok: true, answer: await org.release() })
      case "/floor/seed":
        return Response.json(await floored.seed())
      case "/floor":
        return Response.json(await floored.observe())
      default:
        return Response.json(await org.observe())
    }
  },
} satisfies ExportedHandler<Env & { readonly FLOORED: DurableObjectNamespace<FlooredOrg> }>
