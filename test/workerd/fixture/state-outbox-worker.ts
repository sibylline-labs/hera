import { type HeraStateOutboxRecord, TenantDurableObject } from "../../../src/server/durable-object/index.js"

interface Env {
  readonly ORG: DurableObjectNamespace<StateOrg>
}

/** Its sink holds the first delivery open until `/release`, so a request can stage a newer state meanwhile. */
export class StateOrg extends TenantDurableObject.configure<Env>({ service: "workerd-state-outbox" }) {
  readonly sent: Array<readonly [number, unknown]> = []
  release: () => void = () => undefined

  protected override async deliverStateOutboxBatch(records: ReadonlyArray<HeraStateOutboxRecord>): Promise<void> {
    for (const record of records) this.sent.push([record.version, record.payload])
    if (this.sent.length === 1) {
      await new Promise<void>((resolve) => {
        this.release = resolve
      })
    }
  }

  async stage(payload: string): Promise<void> {
    await this.runWithTenantCtx(this.db.transactWithOutbox((tx) => tx.stageState({ key: "run", payload })))
  }

  open(): void {
    this.release()
  }

  observe() {
    return { sent: this.sent, pending: this.getPendingStateOutboxRecords().map((record) => record.version) }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const org = env.ORG.getByName("org:01ARZ3NDEKTSV4RRFFQ69G5FAV")
    if (url.pathname === "/stage") await org.stage(url.searchParams.get("state") ?? "")
    if (url.pathname === "/release") await org.open()
    return Response.json(await org.observe())
  },
} satisfies ExportedHandler<Env>
