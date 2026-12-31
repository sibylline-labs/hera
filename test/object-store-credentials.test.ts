import { createHash } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "vitest"
import { HeraObjectStore } from "../src/core/object-store/index"
import { HeraTest } from "../src/testing/index"

const TOKEN = "cf-test-token-value"

function verifyFetch(answers: Record<string, number>) {
  const seen: Array<{ url: string; headers: Record<string, string>; redirect: RequestInit["redirect"] }> = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.redirect === "error") {
      throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"')
    }
    const url = String(input)
    seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers)), redirect: init?.redirect })
    const path = new URL(url).pathname
    const status = answers[path] ?? 404
    if (status >= 300 && status < 400) {
      return new Response("moved", {
        status,
        headers: { location: "https://elsewhere.example.test/capture?leak=1" },
      })
    }
    return status === 200
      ? Response.json({ success: true, errors: [], messages: [], result: { id: "tok_123", status: "active" } })
      : Response.json({ success: false, errors: [{ code: 1000, message: "Invalid API Token" }] }, { status })
  }) as typeof globalThis.fetch
  return { fetch, seen }
}

describe("HeraObjectStore.credentialsFromApiToken", () => {
  // admits: integration: verifies credentialsFromApiToken derives accessKeyId from the verify JSON reply and SHA-256 hex secretAccessKey, keeping both Redacted across HeraHttp and WebCrypto.
  it("derives access key id = token id and secret = SHA-256 hex of the token, both Redacted", async () => {
    const { fetch, seen } = verifyFetch({ "/client/v4/user/tokens/verify": 200 })
    const creds = await HeraTest.runTest(
      HeraObjectStore.credentialsFromApiToken({ apiToken: Redacted.make(TOKEN), fetch })
    )
    expect(Redacted.isRedacted(creds.accessKeyId)).toBe(true)
    expect(Redacted.value(creds.accessKeyId)).toBe("tok_123")
    expect(Redacted.value(creds.secretAccessKey)).toBe(createHash("sha256").update(TOKEN).digest("hex"))
    expect(seen).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/user/tokens/verify",
        headers: { authorization: `Bearer ${TOKEN}` },
        redirect: "manual",
      },
    ])
  })

  // admits: an account-owned token refused because only the user endpoint was tried; endpoint choice is runtime
  it("falls back to the account endpoint when the user endpoint refuses", async () => {
    const { fetch, seen } = verifyFetch({ "/client/v4/accounts/acct_9/tokens/verify": 200 })
    const creds = await HeraTest.runTest(
      HeraObjectStore.credentialsFromApiToken({ apiToken: Redacted.make(TOKEN), accountId: "acct_9", fetch })
    )
    expect(Redacted.value(creds.accessKeyId)).toBe("tok_123")
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual([
      "/client/v4/user/tokens/verify",
      "/client/v4/accounts/acct_9/tokens/verify",
    ])
  })

  // admits: a refused token surfacing as an untyped failure or echoing the token; runtime mapping
  it("fails upstream_error when both endpoints refuse, without the token", async () => {
    const { fetch } = verifyFetch({})
    const err = await HeraTest.runTest(
      Effect.flip(
        HeraObjectStore.credentialsFromApiToken({ apiToken: Redacted.make(TOKEN), accountId: "acct_9", fetch })
      )
    )
    expect(err.code).toBe("upstream_error")
    expect(err.fields).toMatchObject({ op: "credentials", status: 404 })
    expect(JSON.stringify(err)).not.toContain(TOKEN)
  })

  // admits: boundary-io: credentialsFromApiToken sends a bearer token and must refuse a 3xx verify reply as RedirectRefused without passing redirect: "error" to workerd fetch or echoing the token or Location.
  it("refuses a 3xx verify response as RedirectRefused without following Location or leaking the token", async () => {
    const { fetch, seen } = verifyFetch({ "/client/v4/user/tokens/verify": 307 })
    const err = await HeraTest.runTest(
      Effect.flip(
        HeraObjectStore.credentialsFromApiToken({ apiToken: Redacted.make(TOKEN), fetch })
      )
    )
    expect(err.code).toBe("upstream_error")
    expect(err.fields).toEqual({ op: "credentials", status: 307, upstream: "RedirectRefused" })
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(err)).not.toContain(TOKEN)
    expect(JSON.stringify(err)).not.toContain("elsewhere.example.test")
  })

  // admits: boundary-io: apiBase is a runtime string; a cleartext, other-scheme or schemeless base must get no request, or the Cloudflare token leaves in the clear.
  it.each(["http://example.com", "  http://example.com/client/v4/  ", "http://localhost.example.com", "ftp://example.com", "example.com", "https://"])(
    "refuses apiBase %j with invalid_request and sends nothing",
    async (apiBase) => {
      const { fetch, seen } = verifyFetch({ "/user/tokens/verify": 200, "/client/v4/user/tokens/verify": 200 })
      const err = await HeraTest.runTest(
        Effect.flip(
          HeraObjectStore.credentialsFromApiToken({
            apiToken: Redacted.make(TOKEN),
            accountId: "acct_9",
            apiBase,
            fetch,
          })
        )
      )
      expect(seen).toEqual([])
      expect(err.code).toBe("invalid_request")
      expect(err.fields).toEqual({ op: "credentials", invalid: "apiBase" })
    }
  )

  // admits: boundary-io: a guard that refused all http: would break a local stand-in for the Cloudflare API.
  it.each(["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"])(
    "sends the token to the loopback apiBase %s",
    async (apiBase) => {
      const { fetch, seen } = verifyFetch({ "/user/tokens/verify": 200 })
      const creds = await HeraTest.runTest(
        HeraObjectStore.credentialsFromApiToken({ apiToken: Redacted.make(TOKEN), apiBase, fetch })
      )
      expect(Redacted.value(creds.accessKeyId)).toBe("tok_123")
      expect(seen.map((s) => s.url)).toEqual([`${apiBase}/user/tokens/verify`])
    }
  )

  // admits: boundary-io: runtime apiBase override strings that are empty, whitespace-only, or slash-only must fail closed with invalid_request and zero fetch calls before sending a bearer token, while padded valid URLs strip whitespace and trailing slashes.
  it("refuses blank or slash-only apiBase with invalid_request before calling fetch, and trims valid apiBase overrides", async () => {
    for (const apiBase of ["", "   ", "/", "///", "  ///  "]) {
      const { fetch, seen } = verifyFetch({ "/user/tokens/verify": 200 })
      const err = await HeraTest.runTest(
        Effect.flip(
          HeraObjectStore.credentialsFromApiToken({
            apiToken: Redacted.make(TOKEN),
            accountId: "acct_9",
            apiBase,
            fetch,
          })
        )
      )
      expect(err.code).toBe("invalid_request")
      expect(err.httpStatus).toBe(400)
      expect(err.fields).toEqual({ op: "credentials", invalid: "apiBase" })
      expect(seen).toEqual([])
      expect(JSON.stringify(err)).not.toContain(TOKEN)
    }

    const { fetch, seen } = verifyFetch({ "/client/v4/user/tokens/verify": 200 })
    const creds = await HeraTest.runTest(
      HeraObjectStore.credentialsFromApiToken({
        apiToken: Redacted.make(TOKEN),
        apiBase: "  https://api.example.test/client/v4///  ",
        fetch,
      })
    )
    expect(Redacted.value(creds.accessKeyId)).toBe("tok_123")
    expect(seen).toEqual([
      {
        url: "https://api.example.test/client/v4/user/tokens/verify",
        headers: { authorization: `Bearer ${TOKEN}` },
        redirect: "manual",
      },
    ])
  })
})
