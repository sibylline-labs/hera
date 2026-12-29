import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { HeraError, HeraHttp, type HeraRefusal } from "../src/index"

const reply = (body: unknown, status = 503, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers })

/** A refusal with its redacted members unwrapped, for comparing. */
const shown = ({ detail, issues, ...rest }: HeraRefusal) => ({
  ...rest,
  ...(detail === undefined ? {} : { detail: Redacted.value(detail) }),
  ...(issues === undefined ? {} : { issues: Redacted.value(issues) }),
})

const read = async (response: Response, maxBytes?: number) =>
  shown(await HeraHttp.readRefusal(response, maxBytes === undefined ? {} : { maxBytes }))

/** A body of `pieces` that then closes or fails; `state.cancelled` says whether the reader let go of it. */
function streamed(pieces: ReadonlyArray<string>, end: "close" | "fail") {
  const state = { cancelled: false, pulled: 0 }
  const queue = pieces.map((piece) => new TextEncoder().encode(piece))
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const piece = queue.shift()
        state.pulled += 1
        if (piece !== undefined) return controller.enqueue(piece)
        if (end === "close") return controller.close()
        controller.error(new Error("MARKER socket closed"))
      },
      cancel() {
        state.cancelled = true
      },
    },
    { highWaterMark: 0 }
  )
  return { response: new Response(body, { status: 502 }), state }
}

describe("HeraHttp.readRefusal — a non-2xx response read back into its refusal", () => {
  // admits: integration: the reader and Hera's own writer are two encoders of one body; a member one
  // renames or moves is lost with no type error.
  it("reads back what a Hera boundary wrote, with and without a reason", async () => {
    const codes = HeraError.codes("canon", { canon_unset: { status: 409 } })
    const issues = [{ path: ["items", 0, "id"], code: "MissingKey", expected: "string", message: "Expected string" }] as const
    const full = HeraError.badRequest("Pick a document first", {
      code: "invalid_request",
      requestId: "req_01M5HQR6NQ3GSYQBTCD33DXC5V",
      retryAfter: 2.5,
      issues,
      fields: { reason: "canon_unset" },
    })
    expect(await read(full.toResponse())).toEqual({
      ok: false,
      status: 400,
      code: "invalid_request",
      reason: "canon_unset",
      requestId: "req_01M5HQR6NQ3GSYQBTCD33DXC5V",
      retryAfterSeconds: 3,
      detail: "Pick a document first",
      issues,
    })
    expect(await read(codes.make("canon_unset").toResponse())).toEqual({
      ok: false,
      status: 409,
      code: "canon_unset",
      detail: "Conflict",
    })
  })

  // admits: boundary-io: the older `{ error: { code, message } }` wire, which carries its request id
  // and retry hint in headers only; reading a top-level `code` alone turns it into unexpected_response.
  it("reads the legacy error body, and the headers beside it", async () => {
    const headers = { "retry-after": "3", "x-request-id": "8c1f2a-LHR" }
    expect(await read(reply({ error: { code: "rate_limited", message: "retry after 3s" } }, 429, headers))).toEqual({
      ok: false,
      status: 429,
      code: "rate_limited",
      requestId: "8c1f2a-LHR",
      retryAfterSeconds: 3,
      detail: "retry after 3s",
    })
  })

  // admits: algorithmic: the code is the upstream's or unexpected_response; mapping an unlisted one to
  // a catalog code, or deriving one from `status`, `type` or prose, would name a refusal nobody sent.
  it("keeps a code Hera does not know, and never makes one up", async () => {
    expect(await read(reply({ code: "Gateway-Unbound.v2", status: 400 }))).toEqual({
      ok: false,
      status: 503,
      code: "Gateway-Unbound.v2",
    })
    for (const body of [
      { type: "urn:hera:error:forbidden", title: "Forbidden", status: 403 },
      { error: "invalid_grant" },
      { error: { code: 403, message: "PERMISSION_DENIED" } },
      { code: "" },
      { code: "no such org: MARKER" },
      { code: "<b>x</b>" },
      { code: "x".repeat(129) },
      [{ code: "forbidden" }],
      "null",
      '"forbidden"',
    ]) {
      expect(await read(reply(body, 403)), JSON.stringify(body)).toEqual({
        ok: false,
        status: 403,
        code: "unexpected_response",
      })
    }
  })

  // admits: boundary-io: a proxy's HTML page, a cut-off or oversized body and a body someone already
  // read each fail in a different place; a throw there loses the status the caller already has.
  it("answers the status and the headers when the body cannot be read", async () => {
    const used = reply({ code: "forbidden" })
    await used.text()
    const unreadable: ReadonlyArray<readonly [string, Response]> = [
      ["html", reply("<html>Bad gateway</html>")],
      ["empty", reply("")],
      ["no body", new Response(null, { status: 503 })],
      ["cut off", reply('{"code":"forb')],
      ["already read", used],
      ["failed", streamed(['{"code":"forbidden"}'], "fail").response],
      ["deep", reply("[".repeat(30_000))],
    ]
    for (const [name, response] of unreadable) {
      response.headers.set("x-request-id", "req_1")
      expect(await read(response), name).toEqual({
        ok: false,
        status: response.status,
        code: "unexpected_response",
        requestId: "req_1",
      })
    }
  })

  // admits: boundary-io: a body cut at the cap can still parse, so the cap has to be checked apart
  // from the parse; and the rest of the stream must be let go, not drained.
  it("stops at maxBytes and uses nothing of a body over it", async () => {
    const body = '{"code":"forbidden"}'
    expect((await read(streamed([body], "close").response, body.length)).code).toBe("forbidden")
    const over = streamed([body, " ", " ", " "], "close")
    expect((await read(over.response, body.length)).code).toBe("unexpected_response")
    expect(over.state).toEqual({ cancelled: true, pulled: 2 })
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(HeraHttp.readRefusal(reply({}), { maxBytes })).rejects.toThrow(RangeError)
    }
  })

  // admits: boundary-io: an upstream's message can quote a credential; a refusal that is logged or
  // serialized whole must not carry it.
  it("prints none of the upstream's text until it is unwrapped", async () => {
    const issues = [{ path: ["MARKER"], code: "MARKER", expected: "MARKER", message: "MARKER" }]
    for (const body of [
      { code: "forbidden", title: "MARKER", detail: "MARKER", issues, instance: "MARKER", fields: { note: "MARKER" } },
      { error: { code: "forbidden", message: "MARKER" } },
      { code: "forbidden", reason: "MARKER is prose", request_id: "MARKER is prose" },
    ]) {
      const refusal = await HeraHttp.readRefusal(reply(body))
      expect(refusal.code).toBe("forbidden")
      expect(JSON.stringify(refusal)).not.toContain("MARKER")
    }
  })

  // admits: boundary-io: `issues` is another service's JSON; one entry of another shape must not reach
  // a caller that reads `path` and `expected`, nor lose the entries beside it.
  it("leaves out an issue that is not one, and keeps an issue code Hera does not list", async () => {
    const good = { path: ["a", 0], code: "future_code", expected: "string" }
    const refusal = await read(reply({ code: "invalid_request", issues: [null, good, { path: "a" }, "x"] }))
    expect(refusal).toMatchObject({ issues: [good] })
    expect(await read(reply({ code: "invalid_request", issues: { path: [] } }))).not.toHaveProperty("issues")
  })

  // admits: algorithmic: two sources that can disagree and a number that can be unusable; a NaN or
  // negative delay handed to a timer retries at once.
  it("takes the retry delay from the header, then the body, and drops an unusable one", async () => {
    const delay = async (retryAfter: unknown, header?: string) => {
      const headers: Record<string, string> = header === undefined ? {} : { "retry-after": header }
      return (await read(reply({ code: "x", retry_after: retryAfter }, 503, headers))).retryAfterSeconds
    }
    expect(await delay(9, "4")).toBe(4)
    expect(await delay(9, "soon")).toBe(9)
    expect(await delay(1.2)).toBe(2)
    expect(await delay(0)).toBe(0)
    for (const unusable of [-1, 1e300, "9", null]) expect(await delay(unusable)).toBeUndefined()
  })
})

describe("HeraHttp.readReply — a decoded success or its refusal", () => {
  const Org = Schema.Struct({ id: Schema.String, seats: Schema.Number })
  const options = { schema: Org, maxBytes: 1024 }

  // admits: integration: one call over the capped read, the schema decode and the refusal reader; a
  // success body that breaks the contract must come back as a refusal, not a throw or a half value.
  it("decodes a 2xx, and answers a refusal for a non-2xx or a body that breaks the schema", async () => {
    expect(await HeraHttp.readReply(reply({ id: "org_1", seats: 3, extra: true }, 200), options)).toEqual({
      ok: true,
      value: { id: "org_1", seats: 3 },
    })
    expect(await HeraHttp.readReply(reply({ error: { code: "gateway_unbound" } }), options)).toEqual({
      ok: false,
      status: 503,
      code: "gateway_unbound",
    })
    const broken = await HeraHttp.readReply(reply({ id: "org_1", seats: "MARKER", code: "forbidden" }, 200), options)
    if (broken.ok) throw new Error("expected a refusal")
    expect(shown(broken)).toMatchObject({
      status: 200,
      code: "unexpected_response",
      issues: [{ path: ["seats"], expected: "number" }],
    })
    expect(JSON.stringify(shown(broken))).not.toContain("MARKER")
  })

  // admits: boundary-io: an empty 2xx and an unreadable one both have no value; a schema that accepts
  // `undefined` must take the first and never the second.
  it("decodes an empty 2xx as undefined, and refuses one it cannot read", async () => {
    const empty = { schema: Schema.Undefined, maxBytes: 16 }
    expect(await HeraHttp.readReply(new Response(null, { status: 204 }), empty)).toEqual({ ok: true, value: undefined })
    const refused = { ok: false, status: 200, code: "unexpected_response" }
    expect(await HeraHttp.readReply(reply("<html>", 200), empty)).toEqual(refused)
    expect(await HeraHttp.readReply(reply(" ".repeat(17), 200), empty)).toEqual(refused)
    await expect(HeraHttp.readReply(reply("", 200), { ...empty, maxBytes: Number.NaN })).rejects.toThrow(RangeError)
  })
})
