import * as Effect from "effect/Effect"
import { Hera } from "../../../../src/server/workflow/index.js"
import { flows } from "./flows.js"
import { read } from "./journal.js"
import type { Env, Params } from "./scenarios.js"

export class Flow extends Hera.workflow<Env>()({
  name: "Conformance.flow",
  run: (event, step, env) =>
    Effect.suspend(() => {
      const params = event.payload as Params
      return flows[params.scenario]!({ id: event.instanceId, params, step, env })
    }),
}) {}

/** What the platform answers, or the text of its refusal. */
const attempt = (call: () => Promise<unknown>) =>
  call().then(
    () => undefined,
    (error: unknown) => String(error)
  )

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const id = url.searchParams.get("id")!
    const op = url.pathname.slice(1)
    const body = (await request.json()) as { readonly params?: Params; readonly type?: string; readonly payload?: unknown }
    let refused: string | undefined
    if (op === "create") refused = await attempt(() => env.FLOW.create({ id, params: body.params! }))
    const instance = await env.FLOW.get(id).catch(() => undefined)
    if (instance === undefined) return Response.json({ status: "not_found", journal: read(id), refused })
    if (op === "send") refused = await attempt(() => instance.sendEvent({ type: body.type!, payload: body.payload }))
    // The pinned worker types predate the option. Called on the stub: its methods do not survive detaching.
    const stoppable = instance as unknown as { terminate(options: { readonly rollback: boolean }): Promise<void> }
    if (op === "interrupt") refused = await attempt(() => stoppable.terminate({ rollback: true }))
    if (op === "pause") refused = await attempt(() => instance.pause())
    if (op === "resume") refused = await attempt(() => instance.resume())
    const { error, output, status } = await instance.status()
    return Response.json({ status, output, error: error?.message, journal: read(id), refused })
  },
} satisfies ExportedHandler<Env>
