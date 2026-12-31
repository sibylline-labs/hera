import * as Result from "effect/Result"
import { describe, expect, it } from "vitest"
import { bearerOrigin as fromCore } from "../src/core/index.js"
import { bearerOrigin, type HeraBearerOriginRefusal } from "../src/core/http/index.js"
import { HeraHttp } from "../src/index.js"

describe("bearerOrigin", () => {
  // admits: boundary-io: the WHATWG parser rewrites numeric, long-form and upper-case hosts before the check.
  it.each([
    ["https://example.com/v1", "https://example.com/v1"],
    ["HTTPS://Example.com", "https://example.com/"],
    ["https://0.0.0.0", "https://0.0.0.0/"],
    ["http://localhost:8787/x?y=1", "http://localhost:8787/x?y=1"],
    ["http://LOCALHOST", "http://localhost/"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000/"],
    ["http://127.1", "http://127.0.0.1/"],
    ["http://[::1]", "http://[::1]/"],
    ["http://[0:0:0:0:0:0:0:1]:8/", "http://[::1]:8/"],
  ])("accepts %s as %s", (input, href) => {
    for (const check of [bearerOrigin, fromCore, HeraHttp.bearerOrigin]) {
      expect(Result.getOrThrow(check(input)).href).toBe(href)
    }
    expect(Result.getOrThrow(bearerOrigin(new URL(input))).href).toBe(href)
  })

  // admits: algorithmic: a look-alike loopback or another scheme must never be handed a bearer.
  it.each<[string, HeraBearerOriginRefusal]>([
    ["not a url", "unparseable"],
    ["", "unparseable"],
    ["//localhost/x", "unparseable"],
    ["ftp://localhost", "protocol"],
    ["ws://localhost", "protocol"],
    ["file:///etc/hosts", "protocol"],
    ["localhost:3000", "protocol"],
    ["http://example.com", "host"],
    ["http://localhost.", "host"],
    ["http://0.0.0.0", "host"],
    ["http://127.0.0.2", "host"],
    ["http://[::]", "host"],
    ["http://[::ffff:127.0.0.1]", "host"],
    ["http://localhost.example.com", "host"],
    ["http://127.0.0.1.example.com", "host"],
    ["http://localhost@example.com", "host"],
  ])("refuses %j as %s", (input, reason) => {
    expect(bearerOrigin(input)).toStrictEqual(Result.fail(reason))
  })
})
