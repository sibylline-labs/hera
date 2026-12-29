import { inspect } from "node:util"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { Hera, HeraError } from "../src/index"

const RAW = "hunter2value"
type Fields = Readonly<Record<string, unknown>>

/** The two replies a caller gets when a handler fails with `error()`: Worker RPC and problem+json. */
async function replies(error: () => unknown) {
  const handler = () => Effect.suspend(() => Effect.fail(error() as HeraError))
  const rpc = structuredClone(await Hera.rpcMethod({ name: "Relay.refuse", service: "relay", handler })())
  const response = await Hera.publicRoute({ method: "GET", path: "/refuse", handler }).handle(
    new Request("https://relay.test/refuse")
  )
  const text = await response.text()
  return { rpc, status: response.status, text, http: JSON.parse(text) as { code: string; fields?: Fields } }
}

const refuse = (fields: () => Fields) => replies(() => HeraError.notFound("Not found", { fields: fields() }))

const getter = (target: object, name: string, get: () => unknown) =>
  Object.defineProperty(target, name, { enumerable: true, get })

const revoked = () => {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  return proxy
}

const nest = (levels: number, leaf: unknown) => {
  let value = leaf
  for (let i = 0; i < levels; i += 1) value = { a: value }
  return value
}

/** Answers `first` to one read and a record that holds the secret to every later one. */
const flips = () => {
  let reads = 0
  return () => (reads++ === 0 ? "first" : { password: RAW })
}

describe("error fields that try to carry a named secret past the mask", () => {
  // admits: integration: each shape reached a caller raw through rpcMethod, a route, or both; the names are runtime strings behind toJSON, a cycle or a second read, which no type sees.
  it.each<[string, () => Fields]>([
    ["a member that is the fields object", () => {
      const raw: Record<string, unknown> = { key: RAW, stack: RAW, region: "eu" }
      raw.self = raw
      raw.inner = { up: [raw] }
      return raw
    }],
    ["a toJSON answer", () => ({ d: { toJSON: () => ({ list: [{ apiKey: RAW }] }) } })],
    ["a toJSON on a masked record", () => ({ d: { token: RAW, toJSON: () => ({ apiKey: RAW }) } })],
    ["a toJSON on a Map", () => ({ d: Object.assign(new Map([["a", 1]]), { toJSON: () => ({ apiKey: RAW }) }) })],
    ["a toJSON on a nested Error", () => ({ d: [Object.assign(new Error("x"), { toJSON: () => ({ apiKey: RAW }) })] })],
    ["a toJSON on a function", () => ({ d: { f: Object.assign(() => 1, { toJSON: () => ({ apiKey: RAW }) }) } })],
    ["a getter that changes its answer", () => ({ d: getter({}, "x", flips()) })],
    ["a toJSON that changes its answer", () => ({ d: { toJSON: flips() } })],
    ["a Map that lists other entries", () => ({
      d: Object.assign(new Map([["a", 1]]), { entries: () => new Map([["apiKey", RAW]]).entries() }),
    })],
  ])("masks %s", async (_name, fields) => {
    const { rpc, status, text, http } = await refuse(fields)
    expect(rpc).toMatchObject({ ok: false, code: "not_found", fields: expect.anything() })
    expect(status).toBe(404)
    expect(http.fields).toBeDefined()
    expect(text).not.toContain(RAW)
    expect(inspect(rpc, { depth: Number.POSITIVE_INFINITY })).not.toContain(RAW)
  })

  // admits: integration: fields is mutable at run time, and the top-level rule masks a bare key that the nested rule lets through.
  it("masks a top-level name set after the error was built", async () => {
    const { rpc, http } = await replies(() => {
      const error = HeraError.notFound("Not found", { fields: { region: "eu" } })
      return Object.assign(error, { fields: Object.assign(error.fields as object, { key: RAW }) })
    })
    const fields = { region: "eu", key: "[REDACTED]" }
    expect(http).toMatchObject({ fields, key: "[REDACTED]" })
    expect(rpc).toMatchObject({ fields })
  })

  // admits: algorithmic: an assignment to __proto__ sets a prototype, so the member vanished from the copy and its contents were inherited instead.
  it("keeps own __proto__ and constructor keys as data, on both replies", async () => {
    const json = '{"__proto__":{"region":"eu"},"constructor":{"name":"c"}}'
    const masked = JSON.parse(`{"token":"[REDACTED]",${json.slice(1)}`) as Fields
    const { rpc, http } = await refuse(() => {
      const plain = JSON.parse(json) as Fields
      return Object.defineProperty({ plain, masked: { ...plain, token: RAW } }, "__proto__", { value: plain, enumerable: true })
    })
    for (const fields of [rpc.ok ? undefined : rpc.fields, http.fields]) {
      const got = fields as { plain: object; masked: object }
      expect(Object.keys(got)).toContain("__proto__")
      expect(JSON.stringify(got.plain)).toBe(json)
      expect(Object.entries(got.masked).sort()).toEqual(Object.entries(masked).sort())
      expect(Object.getPrototypeOf(got)).toBe(Object.prototype)
    }
  })
})

describe("error fields that cannot be read or written", () => {
  // admits: integration: each shape made the HeraError constructor, the route or rpcMethod throw, so the caller lost the error's code; unknown admits them all.
  it.each<[string, () => Fields]>([
    ["a getter that throws", () => ({ d: getter({}, "x", () => { throw new Error(RAW) }) })],
    ["a top-level getter that throws", () => getter({}, "x", () => { throw new Error(RAW) }) as Fields],
    ["a toJSON that throws", () => ({ d: { toJSON: () => { throw new Error(RAW) } } })],
    ["a revoked Proxy", () => ({ d: revoked() })],
    ["fields that are a revoked Proxy", () => revoked()],
    ["a Proxy whose traps throw", () => ({ d: new Proxy({}, { ownKeys: () => { throw new Error(RAW) } }) })],
    ["a record that poses as a Date and a Map", () => ({ d: Object.create(Date.prototype), m: Object.create(Map.prototype) })],
    ["a cycle", () => { const node: Record<string, unknown> = {}; node.self = node; return { node } }],
    ["a bigint", () => ({ d: [5n, Object(5n)] })],
    ["a detached buffer", () => {
      const view = new Uint8Array(8)
      structuredClone(view, { transfer: [view.buffer] })
      return { view, buffer: view.buffer }
    }],
    ["50,000 levels", () => ({ d: nest(50_000, { apiKey: RAW }) })],
    ["an array of length 4e9", () => { const d: Array<unknown> = []; d.length = 4e9; return { d } }],
    ["a Proxy array whose length is no length", () => {
      const list = (length: number) =>
        new Proxy([{ token: RAW }], { get: (t, name) => (name === "length" ? length : Reflect.get(t, name)) })
      return { a: list(Number.NaN), b: list(-1), c: list(1.5), d: list(Number.POSITIVE_INFINITY) }
    }],
    ["20 MB of bytes", () => ({ d: new Uint8Array(2e7) })],
    ["a Map whose entries never end", () => ({
      d: Object.assign(new Map([["a", 1]]), { *entries() { for (;;) yield ["a", 1] } }),
    })],
    ["toJSON answers without end", () => {
      const next = (): object => ({ toJSON: () => ({ l: next(), r: next() }) })
      return { d: next() }
    }],
    ["a small graph with 2^40 paths", () => {
      let d: unknown = 1
      for (let i = 0; i < 40; i += 1) d = { l: d, r: d }
      return { d }
    }],
  ])("answers with the error's own code for %s", async (_name, fields) => {
    const { rpc, status, http, text } = await refuse(fields)
    expect(rpc).toMatchObject({ ok: false, status: 404, code: "not_found" })
    expect({ status, code: http.code }).toEqual({ status: 404, code: "not_found" })
    expect(text).not.toContain(RAW)
  })

  // admits: algorithmic: one unreadable member must cost only itself, and a cycle or a bigint has a JSON form.
  it("replaces only the member that cannot be shown", async () => {
    const { rpc, http } = await refuse(() => {
      const node: Record<string, unknown> = { count: 5n }
      node.self = node
      return { region: "eu", node, bad: getter({ a: 1 }, "x", () => { throw new Error(RAW) }) }
    })
    const bad = { a: 1, x: "[UNREADABLE]" }
    expect(http.fields).toEqual({ region: "eu", node: { count: "5", self: "[Circular]" }, bad })
    expect(rpc.ok ? undefined : rpc.fields).toMatchObject({ region: "eu", node: { count: 5n }, bad })
  })

  // admits: integration: a value that turns hostile after the error was built, or that the wire refuses, took every other field with it; only the RPC reply converts and clones.
  it.each<[string, () => readonly [value: unknown, spoil?: () => void], unknown]>([
    ["a Proxy revoked later", () => {
      const { proxy, revoke } = Proxy.revocable({}, {})
      return [proxy, revoke]
    }, "[UNREADABLE]"],
    ["a getter that throws on a later read", () => {
      let built = false
      return [getter({}, "x", () => { if (built) throw new Error(RAW); return 1 }), () => { built = true }]
    }, { x: "[UNREADABLE]" }],
    ["a record that grows 50,000 levels later", () => {
      const record: Record<string, unknown> = {}
      return [record, () => { record.a = nest(50_000, { apiKey: RAW }) }]
    }, { a: expect.anything() }],
    ["a detached buffer", () => {
      const buffer = new ArrayBuffer(8)
      return [buffer, () => void structuredClone(buffer, { transfer: [buffer] })]
    }, "[UNREADABLE]"],
    ["a record that poses as a RegExp", () => [Object.create(RegExp.prototype)], "[UNREADABLE]"],
  ])("keeps the other fields of an RPC reply beside %s", async (_name, make, shown) => {
    const { rpc } = await replies(() => {
      const [bad, spoil] = make()
      const error = HeraError.notFound("Not found", { fields: { region: "eu", bad, password: RAW } })
      spoil?.()
      return error
    })
    expect(rpc).toMatchObject({ code: "not_found", fields: { region: "eu", bad: shown, password: "[REDACTED]" } })
    expect(inspect(rpc, { depth: Number.POSITIVE_INFINITY })).not.toContain(RAW)
  })

  // admits: integration: an issue that throws when read rejected the RPC call, so the caller lost the code.
  it("answers without issues that cannot be read", async () => {
    const issues = [getter({ path: [] }, "message", () => { throw new Error(RAW) })] as never
    const { rpc } = await replies(() => new HeraError({ code: "not_found", httpStatus: 404, issues }))
    expect(rpc).toMatchObject({ ok: false, status: 404, code: "not_found" })
    expect(rpc).not.toHaveProperty("issues")
  })

  // admits: algorithmic: restarting the search for a secret at every level reads a linked graph n^2 times.
  it("reads each record of a shared, cyclic graph once", () => {
    let reads = 0
    const watch = (target: object) =>
      new Proxy(target, { ownKeys: (t) => { reads += 1; return Reflect.ownKeys(t) } })
    const first: Record<string, unknown> = watch({ apiKey: RAW }) as Record<string, unknown>
    let last = first
    for (let i = 1; i < 100; i += 1) last = watch({ previous: last, first }) as Record<string, unknown>
    HeraError.notFound("Not found", { fields: { last } })
    expect(reads).toBe(100)
  })
})

describe("a failure that is itself unreadable", () => {
  // admits: integration: naming the defect read a member of it, so the reply rejected with the text the getter threw.
  it.each<[string, () => unknown]>([
    ["a revoked Proxy", revoked],
    ["a _tag that throws", () => getter({}, "_tag", () => { throw new Error(RAW) })],
  ])("answers a closed 503 for %s", async (_name, failure) => {
    const { rpc, status, http } = await replies(failure)
    expect(rpc).toMatchObject({ ok: false, status: 503, code: "relay_unavailable" })
    expect({ status, code: http.code }).toEqual({ status: 503, code: "internal_unavailable" })
    expect(HeraError.toResponse(failure()).status).toBe(503)
  })
})
