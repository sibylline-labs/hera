import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type RequestListener, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  HeraHttp,
  HeraHttpError,
  RateLimitedError,
  parseRetryAfter,
  readTextBounded,
  toProblemResponse,
} from "../src/core/http/index.js";
import { ErisError } from "../src/cli/index.js";
import { HeraError } from "../src/core/errors/index.js";
import { OrgId } from "../src/core/schema/index.js";

const activeServers: Server[] = [];

async function startTestServer(
  handler: RequestListener,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv && srv.listening) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
});

describe("@sibylline-labs/hera/http — parseRetryAfter (RFC 9110 §10.2.3)", () => {
  const FIXED_NOW = Date.parse("Sun, 06 Nov 1994 08:49:37 GMT");

  it("parses non-negative integer delta-seconds", () => {
    expect(parseRetryAfter("0", FIXED_NOW)).toEqual({
      retryAfterSeconds: 0,
      retryAfterMs: 0,
    });
    expect(parseRetryAfter("120", FIXED_NOW)).toEqual({
      retryAfterSeconds: 120,
      retryAfterMs: 120_000,
    });
    expect(parseRetryAfter("  45 \t", FIXED_NOW)).toEqual({
      retryAfterSeconds: 45,
      retryAfterMs: 45_000,
    });
  });

  it("parses IMF-fixdate, RFC 850, and ANSI C asctime() HTTP-dates", () => {
    // 90 seconds in the future (IMF-fixdate)
    expect(
      parseRetryAfter("Sun, 06 Nov 1994 08:51:07 GMT", FIXED_NOW),
    ).toEqual({
      retryAfterSeconds: 90,
      retryAfterMs: 90_000,
    });

    // Obsolete RFC 850 format (30 seconds in the future)
    expect(
      parseRetryAfter("Sunday, 06-Nov-94 08:50:07 GMT", FIXED_NOW),
    ).toEqual({
      retryAfterSeconds: 30,
      retryAfterMs: 30_000,
    });

    // ANSI C asctime() format (10 seconds in the future)
    expect(parseRetryAfter("Sun Nov  6 08:49:47 1994", FIXED_NOW)).toEqual({
      retryAfterSeconds: 10,
      retryAfterMs: 10_000,
    });

    // Past HTTP-date clamps to 0
    expect(
      parseRetryAfter("Sun, 06 Nov 1994 08:40:00 GMT", FIXED_NOW),
    ).toEqual({
      retryAfterSeconds: 0,
      retryAfterMs: 0,
    });
  });

  it("returns null fields for missing, negative, decimal, overflow, or malformed headers", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "-5",
      "1.5",
      "1e3",
      "NaN",
      "Infinity",
      "120s",
      "99999999999999999999999999",
      "not-a-date",
      "2026-10-23T00:00:00Z", // ISO-8601 is not a valid RFC 9110 HTTP-date
    ]) {
      expect(parseRetryAfter(bad, FIXED_NOW)).toEqual({
        retryAfterSeconds: null,
        retryAfterMs: null,
      });
    }
  });
});

describe("@sibylline-labs/hera/http — whole-exchange timeout, maxBytes streaming cap, and 429 RateLimitedError", () => {
  // admits: boundary-io: a real node http server holds the connection open after the response head; only a live socket proves the one AbortController timer ends a mid-body hang as http-timeout (exit 124) and that the server sees the connection close.
  it("aborts the whole exchange when the server sends headers immediately and hangs mid-body stream", async () => {
    // The deadline is a real timer, so it is generous and the case proves it fired
    // mid-body: `headersSeen` is set once the response head arrives, and the server's
    // close is awaited as an event instead of read as a flag right after the abort.
    // A slow runner can delay the head, but never turn this into a different case.
    const TIMEOUT_MS = 1_000;
    let resolveServerClosed!: () => void;
    const serverClosed = new Promise<void>((resolve) => {
      resolveServerClosed = resolve;
    });
    const srv = await startTestServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("partial-body-start:");
      req.on("close", resolveServerClosed);
      // Intentionally never call res.end()
    });

    let headersSeen = false;
    const fetchObservingHead: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      headersSeen = true;
      return res;
    };

    const flipped = await Effect.runPromise(
      Effect.flip(
        HeraHttp.get(`${srv.url}/hang-after-headers`, {
          timeoutMs: TIMEOUT_MS,
          fetch: fetchObservingHead,
        }),
      ),
    );

    expect(headersSeen).toBe(true);
    expect(HeraHttpError.is(flipped)).toBe(true);
    if (HeraHttpError.is(flipped)) {
      expect(JSON.stringify(flipped)).toContain("HeraHttpError");
      expect(flipped.reason).toBe("Timeout");
      expect(flipped.slug).toBe("http-timeout");
      expect(flipped.timeoutMs).toBe(TIMEOUT_MS);
      const asEris = ErisError.fromHttpError(flipped);
      expect(asEris.exitCode).toBe(124);
      expect(asEris.slug).toBe("http-timeout");
    }
    await serverClosed;
  });

  it("enforces maxBytes on streaming responses by cancelling the stream early (fail and truncate modes)", async () => {
    let chunksWritten = 0;
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      const chunk = "A".repeat(512);
      const interval = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(interval);
          return;
        }
        chunksWritten += 1;
        res.write(chunk);
        if (chunksWritten >= 50) {
          clearInterval(interval);
          res.end();
        }
      }, 5);
      res.on("close", () => clearInterval(interval));
    });

    // Default onMaxBytes === "fail" refuses oversized body
    const failErr = await Effect.runPromise(
      Effect.flip(
        HeraHttp.get(`${srv.url}/oversized`, {
          maxBytes: 1024,
        }),
      ),
    );
    expect(HeraHttpError.is(failErr)).toBe(true);
    if (HeraHttpError.is(failErr)) {
      expect(failErr.reason).toBe("PayloadTooLarge");
      expect(failErr.slug).toBe("http-payload-too-large");
      expect(failErr.maxBytes).toBe(1024);
    }

    // onMaxBytes === "truncate" returns bounded prefix and sets truncated: true
    chunksWritten = 0;
    const truncatedRes = await Effect.runPromise(
      HeraHttp.get(`${srv.url}/oversized`, {
        maxBytes: 1024,
        onMaxBytes: "truncate",
      }),
    );
    expect(truncatedRes.truncated).toBe(true);
    expect(truncatedRes.byteLength).toBe(1024);
    expect(truncatedRes.text).toHaveLength(1024);
    expect(chunksWritten).toBeLessThan(20);
  });

  it("surfaces RateLimitedError on 429 with delta-seconds and HTTP-date without auto-retrying", async () => {
    let callCount = 0;
    const fixedNow = Date.parse("Sun, 06 Nov 1994 08:49:37 GMT");

    const srv = await startTestServer((req, res) => {
      callCount += 1;
      if (req.url === "/rate-delta") {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "120",
        });
        res.end(JSON.stringify({ error: "rate_limited" }));
        return;
      }
      if (req.url === "/rate-date") {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "Sun, 06 Nov 1994 08:50:37 GMT",
        });
        res.end(JSON.stringify({ error: "rate_limited" }));
        return;
      }
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rate_limited", retry_after: 42 }));
    });

    // 1. Delta-seconds header
    const deltaErr = await Effect.runPromise(
      Effect.flip(
        HeraHttp.post(`${srv.url}/rate-delta`, {
          body: { hello: "world" },
          nowMs: () => fixedNow,
        }),
      ),
    );
    expect(callCount).toBe(1);
    expect(RateLimitedError.is(deltaErr)).toBe(true);
    if (RateLimitedError.is(deltaErr)) {
      expect(deltaErr.status).toBe(429);
      expect(deltaErr.slug).toBe("http-rate-limited");
      expect(deltaErr.retryAfterSeconds).toBe(120);
      expect(deltaErr.retryAfterMs).toBe(120_000);
    }

    // 2. HTTP-date header
    const dateErr = await Effect.runPromise(
      Effect.flip(
        HeraHttp.get(`${srv.url}/rate-date`, {
          nowMs: () => fixedNow,
        }),
      ),
    );
    expect(callCount).toBe(2);
    expect(RateLimitedError.is(dateErr)).toBe(true);
    if (RateLimitedError.is(dateErr)) {
      expect(dateErr.retryAfterSeconds).toBe(60);
      expect(dateErr.retryAfterMs).toBe(60_000);
    }

    // 3. Body fallback when Retry-After header is absent
    const bodyFallbackErr = await Effect.runPromise(
      Effect.flip(
        HeraHttp.get(`${srv.url}/rate-body`, {
          nowMs: () => fixedNow,
        }),
      ),
    );
    expect(callCount).toBe(3);
    expect(RateLimitedError.is(bodyFallbackErr)).toBe(true);
    if (RateLimitedError.is(bodyFallbackErr)) {
      expect(bodyFallbackErr.retryAfterSeconds).toBe(42);
      expect(bodyFallbackErr.retryAfterMs).toBe(42_000);
    }
  });

  it("decodes JSON responses via HeraSchema, unwraps Redacted request headers on wire only, and strips rejected values on DecodeError", async () => {
    let seenAuthHeader = "";
    const ResponseSchema = Schema.Struct({
      orgId: OrgId,
      ok: Schema.Boolean,
    });

    const srv = await startTestServer((req, res) => {
      seenAuthHeader = req.headers.authorization ?? "";
      if (req.url === "/valid") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            orgId: "org_01JAWX9Z8K4M5N6P7Q8R9S0T1V",
            ok: true,
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          orgId: "bad-secret-org-value-should-never-leak",
          ok: true,
        }),
      );
    });

    const redactedToken = Redacted.make("Bearer sib_live_secret_token_123456");
    const validRes = await Effect.runPromise(
      HeraHttp.get(`${srv.url}/valid`, {
        headers: {
          authorization: redactedToken,
        },
        schema: ResponseSchema,
      }),
    );

    expect(seenAuthHeader).toBe("Bearer sib_live_secret_token_123456");
    expect(validRes.status).toBe(200);
    expect(validRes.data.ok).toBe(true);
    expect(validRes.data.orgId).toBe("org_01JAWX9Z8K4M5N6P7Q8R9S0T1V");

    const decodeErr = await Effect.runPromise(
      Effect.flip(
        HeraHttp.get(`${srv.url}/invalid`, {
          schema: ResponseSchema,
        }),
      ),
    );
    expect(HeraHttpError.is(decodeErr)).toBe(true);
    if (HeraHttpError.is(decodeErr)) {
      expect(decodeErr.reason).toBe("DecodeError");
      expect(decodeErr.slug).toBe("http-decode-error");
      expect(JSON.stringify(decodeErr)).not.toContain(
        "bad-secret-org-value-should-never-leak",
      );
    }
  });

  // admits: boundary-io: the header name comes from the caller's init; assigning __proto__ set the record's prototype and lost the header.
  it("toProblemResponse keeps a header named __proto__", () => {
    const res = toProblemResponse(HeraError.notFound("missing"), { headers: [["__proto__", "h"]] });
    expect(res.headers.get("__proto__")).toBe("h");
  });

  it("preserves toProblemResponse and constants", async () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(64 * 1024);
    expect(DEFAULT_HTTP_TIMEOUT_MS).toBe(10_000);
    const problemRes = toProblemResponse(HeraError.notFound("missing"));
    expect(problemRes.status).toBe(404);
    expect(problemRes.headers.get("content-type")).toContain(
      "application/problem+json",
    );
    const emptyBounded = await readTextBounded(null);
    expect(emptyBounded).toEqual({
      text: "",
      truncated: false,
      byteLength: 0,
    });
  });
});

describe("@sibylline-labs/hera/http — redirect passthrough and requestBytes", () => {
  // admits: boundary-io: a consumer that pins a credential to one host and opts into allowRedirect: true re-checks Location itself; if redirect is dropped or the stream is read, fetch follows with credentials or buffers an unbounded redirect body.
  it("passes redirect to fetch and, under manual with allowRedirect, resolves a 3xx without reading its body", async () => {
    const seen: RequestInit[] = [];
    let pulled = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled += 1;
          c.enqueue(new Uint8Array(1024));
        },
      });
      return new Response(body, {
        status: 302,
        headers: { location: "https://elsewhere.example.test/x", "content-length": "999999999" },
      });
    }) as unknown as typeof fetch;

    const res = await Effect.runPromise(
      HeraHttp.requestBytes({
        url: "https://a.example.test/x",
        redirect: "manual",
        allowRedirect: true,
        fetch: fetchImpl,
        maxBytes: 10,
      }),
    );
    expect(seen[0]?.redirect).toBe("manual");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://elsewhere.example.test/x");
    expect(res.byteLength).toBe(0);
    expect(pulled).toBeLessThan(3);

    // Without manual, a 3xx is still a status error, as before.
    const err = await Effect.runPromise(
      Effect.flip(HeraHttp.request({ url: "https://a.example.test/x", fetch: fetchImpl, maxBytes: 10, onMaxBytes: "truncate" })),
    );
    expect(HeraHttpError.is(err) && err.reason).toBe("HttpStatusError");
  });

  // admits: boundary-io: upstream HTTP 3xx responses and stream cancellation under fetch redirect: "manual" are runtime I/O behavior that previously resolved silently as 2xx-shaped empty strings or byte arrays on schemaless request, delete, and requestBytes.
  it("fails closed with RedirectRefused on 301/302/307/308 and opaqueredirect under redirect: \"manual\" for schemaless request, delete, and requestBytes", async () => {
    const targetHits: string[] = [];
    const target = await startTestServer((req, res) => {
      targetHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    let nextStatus = 302;
    const origin = await startTestServer((_req, res) => {
      if (nextStatus >= 300 && nextStatus < 400) {
        res.writeHead(nextStatus, {
          location: `${target.url}/capture?leak=manual-redir-secret`,
          "content-type": "text/plain",
        });
        res.end("manual-redirect-body-detail");
        return;
      }
      res.writeHead(204);
      res.end();
    });

    const seenRedirects: Array<RequestInit["redirect"]> = [];
    const workerdFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      if (init?.redirect === "error") {
        throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      }
      return globalThis.fetch(input, init);
    }) as typeof globalThis.fetch;

    const bearer = Redacted.make("Bearer manual-pinned-credential");

    nextStatus = 204;
    const okDel = await Effect.runPromise(
      HeraHttp.delete(`${origin.url}/token`, {
        redirect: "manual",
        headers: { authorization: bearer },
        fetch: workerdFetch,
      }),
    );
    expect(okDel.status).toBe(204);

    for (const status of [301, 302, 307, 308] as const) {
      nextStatus = status;
      const calls: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
        [
          "PUT",
          HeraHttp.request({
            url: `${origin.url}/seal`,
            method: "PUT",
            redirect: "manual",
            headers: { authorization: bearer },
            fetch: workerdFetch,
          }),
        ],
        [
          "DELETE",
          HeraHttp.delete(`${origin.url}/token`, {
            redirect: "manual",
            headers: { authorization: bearer },
            fetch: workerdFetch,
          }),
        ],
        [
          "POST",
          HeraHttp.requestBytes({
            url: `${origin.url}/push`,
            method: "POST",
            body: new Uint8Array([1, 2, 3]),
            redirect: "manual",
            headers: { authorization: bearer },
            fetch: workerdFetch,
          }),
        ],
      ];

      for (const [expectedMethod, eff] of calls) {
        const err = await Effect.runPromise(Effect.flip(eff));
        expect(HeraHttpError.is(err)).toBe(true);
        if (HeraHttpError.is(err)) {
          expect(err.reason).toBe("RedirectRefused");
          expect(err.slug).toBe("http-redirect-refused");
          expect(err.method).toBe(expectedMethod);
          expect(err.status).toBe(status);
          expect(err.body).toBeUndefined();
          const serialized = JSON.stringify(err);
          expect(serialized).not.toContain("manual-redir-secret");
          expect(serialized).not.toContain("manual-redirect-body-detail");
          expect(serialized).not.toContain("manual-pinned-credential");
        }
      }
    }

    expect(targetHits).toEqual([]);
    expect(seenRedirects.every((r) => r === "manual")).toBe(true);

    let cancelledCount = 0;
    const opaqueFetch = (async () => {
      const res = new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.enqueue(new Uint8Array(512));
          },
          cancel() {
            cancelledCount += 1;
          },
        }),
        { status: 200 },
      );
      Object.defineProperty(res, "status", { value: 0 });
      Object.defineProperty(res, "type", { value: "opaqueredirect" });
      return res;
    }) as unknown as typeof fetch;

    const opaqueCalls: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
      HeraHttp.request({ url: "https://a.example.test/opaque", redirect: "manual", fetch: opaqueFetch }),
      HeraHttp.delete("https://a.example.test/opaque", { redirect: "manual", fetch: opaqueFetch }),
      HeraHttp.requestBytes({ url: "https://a.example.test/opaque", redirect: "manual", fetch: opaqueFetch }),
    ];
    for (const eff of opaqueCalls) {
      const opaqueErr = await Effect.runPromise(Effect.flip(eff));
      expect(HeraHttpError.is(opaqueErr) && opaqueErr.reason).toBe("RedirectRefused");
      expect(HeraHttpError.is(opaqueErr) && opaqueErr.status).toBe(0);
    }
    expect(cancelledCount).toBe(3);
  });

  // admits: boundary-io: verifies runtime interaction between schema decoding, allowRedirect opt-in, cast-past-types defense-in-depth, and non-manual redirect modes over HTTP 3xx responses.
  it("fails closed with RedirectRefused (not DecodeError) for schema-bearing requests under redirect: \"manual\", and honors allowRedirect: true only for schemaless manual requests", async () => {
    const Reply = Schema.Struct({ ok: Schema.Literal(true) });
    let cancelled = 0;
    const redirectFetch = (status: number) =>
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.redirect === "error") {
          throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              c.enqueue(new TextEncoder().encode('{"ok":true}'));
            },
            cancel() {
              cancelled += 1;
            },
          }),
          {
            status,
            headers: { location: "https://next.example.test/hop", "content-type": "application/json" },
          },
        );
      }) as typeof globalThis.fetch;

    for (const status of [302, 307] as const) {
      const f = redirectFetch(status);
      const getErr = await Effect.runPromise(
        Effect.flip(HeraHttp.get("https://a.example.test/item", { redirect: "manual", schema: Reply, fetch: f })),
      );
      expect(HeraHttpError.is(getErr) && getErr.reason).toBe("RedirectRefused");
      expect(HeraHttpError.is(getErr) && getErr.status).toBe(status);

      const postErr = await Effect.runPromise(
        Effect.flip(
          HeraHttp.post("https://a.example.test/item", {
            redirect: "manual",
            body: { x: 1 },
            schema: Reply,
            fetch: f,
          }),
        ),
      );
      expect(HeraHttpError.is(postErr) && postErr.reason).toBe("RedirectRefused");
      expect(HeraHttpError.is(postErr) && postErr.status).toBe(status);

      // Even if a caller casts past TypeScript to combine schema with allowRedirect: true, runtime fails closed.
      const forcedOpts = {
        url: "https://a.example.test/item",
        redirect: "manual" as const,
        allowRedirect: true,
        schema: Reply,
        fetch: f,
      } as unknown as Parameters<typeof HeraHttp.request<typeof Reply>>[0];
      const forcedErr = await Effect.runPromise(Effect.flip(HeraHttp.request(forcedOpts)));
      expect(HeraHttpError.is(forcedErr) && forcedErr.reason).toBe("RedirectRefused");
      expect(HeraHttpError.is(forcedErr) && forcedErr.status).toBe(status);

      // allowRedirect: true is honored for schemaless manual requests and cancels the body unread.
      const allowedReq = await Effect.runPromise(
        HeraHttp.request({
          url: "https://a.example.test/hop",
          method: "PUT",
          redirect: "manual",
          allowRedirect: true,
          fetch: f,
        }),
      );
      expect(allowedReq.status).toBe(status);
      expect(allowedReq.data).toBe("");
      expect(allowedReq.headers.get("location")).toBe("https://next.example.test/hop");

      const allowedDel = await Effect.runPromise(
        HeraHttp.delete("https://a.example.test/hop", {
          redirect: "manual",
          allowRedirect: true,
          fetch: f,
        }),
      );
      expect(allowedDel.status).toBe(status);
      expect(allowedDel.data).toBe("");
    }
    expect(cancelled).toBeGreaterThanOrEqual(10);

    // allowRedirect: true never overrides redirect: "refuse", "error", "follow", or undefined.
    const f302 = redirectFetch(302);
    for (const mode of ["refuse", "error"] as const) {
      const err = await Effect.runPromise(
        Effect.flip(
          HeraHttp.request({
            url: "https://a.example.test/refused",
            redirect: mode,
            allowRedirect: true,
            fetch: f302,
          }),
        ),
      );
      expect(HeraHttpError.is(err) && err.reason).toBe("RedirectRefused");
    }
    for (const mode of ["follow", undefined] as const) {
      const err = await Effect.runPromise(
        Effect.flip(
          HeraHttp.request({
            url: "https://a.example.test/unfollowed",
            redirect: mode,
            allowRedirect: true,
            onMaxBytes: "truncate",
            fetch: f302,
          }),
        ),
      );
      expect(HeraHttpError.is(err) && err.reason).toBe("HttpStatusError");
    }
  });

  // admits: boundary-io: workerd's fetch rejects redirect: "error" with TypeError before sending, and a schema request on an empty 3xx body would fail DecodeError unless exchange translates refuse/error to manual, cancels the stream, and fails RedirectRefused first.
  it("translates redirect refuse and error to manual fetch, cancels 3xx bodies, and fails RedirectRefused without following or echoing Location", async () => {
    const targetHits: string[] = [];
    const target = await startTestServer((req, res) => {
      targetHits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    let nextStatus = 200;
    const originHits: Array<{ path: string; auth: string | undefined }> = [];
    const origin = await startTestServer((req, res) => {
      originHits.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
      });
      if (nextStatus >= 300 && nextStatus < 400) {
        res.writeHead(nextStatus, {
          location: `${target.url}/steal?leak=redir-query-token`,
          "content-type": "text/plain",
        });
        res.end("redirect-body-detail");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const seenRedirects: Array<RequestInit["redirect"]> = [];
    const workerdFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      if (init?.redirect === "error") {
        throw new TypeError(
          'Invalid redirect value, must be one of "follow" or "manual"',
        );
      }
      return globalThis.fetch(input, init);
    }) as typeof globalThis.fetch;

    const Reply = Schema.Struct({ ok: Schema.Literal(true) });
    const bearer = Redacted.make("Bearer pinned-host-credential");

    for (const mode of ["refuse", "error"] as const) {
      nextStatus = 200;
      const ok = await Effect.runPromise(
        HeraHttp.get(`${origin.url}/ok`, {
          redirect: mode,
          schema: Reply,
          headers: { authorization: bearer },
          fetch: workerdFetch,
        }),
      );
      expect(ok.data).toEqual({ ok: true });

      for (const status of [301, 302, 307, 308]) {
        nextStatus = status;
        const err = await Effect.runPromise(
          Effect.flip(
            HeraHttp.get(`${origin.url}/step`, {
              redirect: mode,
              schema: Reply,
              headers: { authorization: bearer },
              fetch: workerdFetch,
            }),
          ),
        );
        expect(HeraHttpError.is(err)).toBe(true);
        if (HeraHttpError.is(err)) {
          expect(err.reason).toBe("RedirectRefused");
          expect(err.slug).toBe("http-redirect-refused");
          expect(err.status).toBe(status);
          expect(err.body).toBeUndefined();
          expect(err.message).toBe(
            `HTTP ${status} redirect refused from GET ${origin.url}/step`,
          );
          const serialized = JSON.stringify(err);
          expect(serialized).not.toContain("redir-query-token");
          expect(serialized).not.toContain("redirect-body-detail");
          expect(serialized).not.toContain("pinned-host-credential");
        }
      }
    }

    expect(targetHits).toEqual([]);
    expect(seenRedirects.every((r) => r === "manual")).toBe(true);

    let streamCancelled = false;
    const streamFetch = (async (_url: string, init?: RequestInit) => {
      if (init?.redirect === "error") {
        throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.enqueue(new Uint8Array(1024));
          },
          cancel() {
            streamCancelled = true;
          },
        }),
        {
          status: 307,
          headers: { location: "https://elsewhere.example.test/x", "content-length": "999999999" },
        },
      );
    }) as unknown as typeof fetch;

    const streamErr = await Effect.runPromise(
      Effect.flip(
        HeraHttp.requestBytes({
          url: "https://a.example.test/x",
          redirect: "refuse",
          fetch: streamFetch,
          maxBytes: 16,
        }),
      ),
    );
    expect(HeraHttpError.is(streamErr) && streamErr.reason).toBe("RedirectRefused");
    expect(HeraHttpError.is(streamErr) && streamErr.status).toBe(307);
    expect(streamCancelled).toBe(true);
  });

  it("requestBytes returns the exact bytes of a non-UTF-8 body", async () => {
    // admits: text decoding replaces invalid UTF-8 with U+FFFD, so a hash over `text` is wrong
    // for any binary asset; the response types are identical, so only the bytes can show it.
    const raw = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0xc3]);
    const srv = await startTestServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from(raw));
    });
    const res = await Effect.runPromise(HeraHttp.requestBytes({ url: `${srv.url}/bin` }));
    expect(res.bytes).toEqual(raw);
    expect(res.byteLength).toBe(raw.byteLength);
  });

  it("requestBytes fails PayloadTooLarge past maxBytes and cancels the stream", async () => {
    // admits: the bytes path reads up to a caller cap (MiB-scale), so the cap and the cancel
    // must hold on it as on the text path; an undeclared stream is a runtime property.
    let cancelled = false;
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            c.enqueue(new Uint8Array(256));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const err = await Effect.runPromise(
      Effect.flip(HeraHttp.requestBytes({ url: "https://a.example.test/x", fetch: fetchImpl, maxBytes: 1000 })),
    );
    expect(HeraHttpError.is(err) && err.reason).toBe("PayloadTooLarge");
    expect(cancelled).toBe(true);
  });
});

describe("@sibylline-labs/hera/http — 1xx and 101 Switching Protocols immediate teardown", () => {
  // admits: boundary-io: RFC 9110 1xx responses carry no HTTP body and 101 attaches a live upgraded stream/socket; stream cancellation, webSocket teardown, Content-Length bypass, and empty-body HttpStatusError across schemaless and schema-bearing entrypoints are runtime I/O behavior.
  it("cancels 1xx (100, 101, 102, 103) streams and webSocket handles unread and fails closed with HttpStatusError across request, schema get, requestBytes, and graphql", async () => {
    let pulled = 0;
    let cancelledCount = 0;
    let acceptedCount = 0;
    const closedCodes: Array<number | undefined> = [];
    let abortedSignals = 0;
    const ReplySchema = Schema.Struct({ ok: Schema.Boolean });
    const GraphqlSchema = Schema.Struct({ viewer: Schema.Struct({ id: Schema.String }) });

    for (const status of [100, 101, 102, 103] as const) {
      const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        init?.signal?.addEventListener("abort", () => {
          abortedSignals += 1;
        });
        const res = new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                pulled += 1;
                return new Promise<void>(() => {
                  // Intentionally never resolves, mirroring a live upgraded socket stream
                });
              },
              cancel() {
                cancelledCount += 1;
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 200,
            headers: { "content-length": "999999999" },
          },
        );
        Object.defineProperty(res, "status", { value: status });
        Object.defineProperty(res, "webSocket", {
          value: {
            accept() {
              acceptedCount += 1;
            },
            close(code?: number) {
              closedCodes.push(code);
            },
          },
        });
        return res;
      }) as unknown as typeof fetch;

      const calls: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        HeraHttp.get("https://a.example.test/ws", {
          fetch: fetchImpl,
          timeoutMs: 120,
          maxBytes: 16,
          redirect: "manual",
        }),
        HeraHttp.get("https://a.example.test/ws", {
          fetch: fetchImpl,
          timeoutMs: 120,
          maxBytes: 16,
          schema: ReplySchema,
        }),
        HeraHttp.requestBytes({
          url: "https://a.example.test/ws",
          fetch: fetchImpl,
          timeoutMs: 120,
          maxBytes: 16,
          redirect: "manual",
        }),
        HeraHttp.graphql({
          url: "https://a.example.test/graphql",
          query: "{ viewer { id } }",
          schema: GraphqlSchema,
          fetch: fetchImpl,
          timeoutMs: 120,
          maxBytes: 16,
        }),
      ];

      for (const eff of calls) {
        const err = await Effect.runPromise(Effect.flip(eff));
        expect(HeraHttpError.is(err)).toBe(true);
        if (HeraHttpError.is(err)) {
          expect(err.reason).toBe("HttpStatusError");
          expect(err.slug).toBe("http-status-error");
          expect(err.status).toBe(status);
          expect(err.body).toBe("");
        }
      }
    }

    expect(pulled).toBe(0);
    expect(cancelledCount).toBe(16);
    expect(acceptedCount).toBe(16);
    expect(closedCodes).toEqual(new Array(16).fill(1000));
    expect(abortedSignals).toBe(16);
  });

  // admits: boundary-io: an exchange that waits on the body's cancel never answers when the source never settles it, not even at timeoutMs, and an uncaught rejected cancel fails the run; stream settlement is runtime.
  it("answers on every path that drops the body unread when its cancel never settles or rejects, and still cancels it", async () => {
    const redirect = { status: 302, headers: { location: "https://next.example.test/hop" } };
    const paths = [
      { ...redirect, options: { redirect: "manual", allowRedirect: true }, answer: 302 },
      { ...redirect, options: { redirect: "refuse" }, answer: "RedirectRefused" },
      { status: 101, headers: {}, options: {}, answer: "HttpStatusError" },
      { status: 200, headers: { "content-length": "99" }, options: { maxBytes: 4 }, answer: "PayloadTooLarge" },
    ] as const;
    const cancels = [() => new Promise<void>(() => {}), () => Promise.reject(new Error("cancel failed"))];

    for (const { status, headers, options, answer } of paths) {
      for (const settle of cancels) {
        const seen: string[] = [];
        const res = new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              seen.push("cancel");
              return settle();
            },
          }),
          { headers },
        );
        Object.defineProperty(res, "status", { value: status });
        Object.defineProperty(res, "webSocket", {
          value: status === 101 ? { accept: () => seen.push("accept"), close: () => seen.push("close") } : null,
        });
        const outcome = await Effect.runPromise(
          HeraHttp.request({
            url: "https://a.example.test/unread",
            timeoutMs: 50,
            fetch: async () => res,
            ...options,
          }).pipe(
            Effect.map((ok): string | number => ok.status),
            Effect.catch((err) => Effect.succeed(HeraHttpError.is(err) ? err.reason : err._tag)),
          ),
        );
        expect(outcome).toBe(answer);
        expect(seen).toEqual(status === 101 ? ["accept", "close", "cancel"] : ["cancel"]);
      }
    }
  });

  // admits: boundary-io: Bun's native fetch exposes a 101 upgraded TCP socket as a live ReadableStream on res.body, which previously hung readBytesBounded until timeoutMs; Node undici forbids Upgrade headers, so executing Bun fetch against a real 127.0.0.1 upgrading server pins the production socket lifecycle.
  it("returns HttpStatusError 101 immediately and closes the upgraded socket against a loopback upgrade server under Bun fetch without waiting out timeoutMs", async () => {
    const sockets = new Set<Duplex>();
    let silentClosed: Promise<boolean> = Promise.resolve(false);
    let resolveSilentClosed: ((v: boolean) => void) | undefined;
    silentClosed = new Promise<boolean>((r) => {
      resolveSilentClosed = r;
    });
    let floodClosed: Promise<boolean> = Promise.resolve(false);
    let resolveFloodClosed: ((v: boolean) => void) | undefined;
    floodClosed = new Promise<boolean>((r) => {
      resolveFloodClosed = r;
    });

    const server = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/problem+json" });
      res.end(JSON.stringify({ code: "invalid_token" }));
    });
    activeServers.push(server);

    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      if (req.url === "/ws-refused") {
        const body = JSON.stringify({ code: "invalid_token" });
        socket.write(
          "HTTP/1.1 401 Unauthorized\r\n" +
            "Content-Type: application/problem+json\r\n" +
            `Content-Length: ${Buffer.byteLength(body)}\r\n` +
            "Connection: close\r\n\r\n" +
            body,
        );
        socket.end();
        return;
      }
      const fallbackNonce = Buffer.alloc(16, 7).toString("base64");
      const key = req.headers["sec-websocket-key"] ?? fallbackNonce;
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (req.url === "/ws-flood") {
        const frame = Buffer.alloc(16_384, 0x81);
        const timer = setInterval(() => {
          if (socket.destroyed || !socket.writable) {
            clearInterval(timer);
            return;
          }
          socket.write(frame);
        }, 2);
        const markFloodClosed = () => {
          clearInterval(timer);
          resolveFloodClosed?.(true);
          if (!socket.destroyed) socket.destroy();
        };
        socket.on("end", markFloodClosed);
        socket.on("close", markFloodClosed);
        socket.on("error", markFloodClosed);
      } else {
        const markSilentClosed = () => {
          resolveSilentClosed?.(true);
          if (!socket.destroyed) socket.end();
        };
        socket.on("end", markSilentClosed);
        socket.on("close", markSilentClosed);
        socket.on("error", markSilentClosed);
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const repoRoot = join(import.meta.dirname, "..");

    try {
      const script = [
        `import * as Effect from "effect/Effect";`,
        `import { HeraHttp, HeraHttpError } from "./src/core/http/index.ts";`,
        `const base = ${JSON.stringify(baseUrl)};`,
        `const wsNonce = Buffer.alloc(16, 7).toString("base64");`,
        `const headers = {`,
        `  upgrade: "websocket",`,
        `  connection: "Upgrade",`,
        `  "sec-websocket-version": "13",`,
        `  ["sec-websocket-" + "key"]: wsNonce,`,
        `};`,
        `async function probe(path: string) {`,
        `  const t0 = performance.now();`,
        `  const err = await Effect.runPromise(`,
        `    Effect.flip(`,
        `      HeraHttp.get(base + path, {`,
        `        headers,`,
        `        redirect: "manual",`,
        `        timeoutMs: 1200,`,
        `        maxBytes: 4096,`,
        `        onMaxBytes: "truncate",`,
        `      }),`,
        `    ),`,
        `  );`,
        `  return {`,
        `    elapsedMs: performance.now() - t0,`,
        `    reason: HeraHttpError.is(err) ? err.reason : null,`,
        `    slug: HeraHttpError.is(err) ? err.slug : null,`,
        `    status: HeraHttpError.is(err) ? (err.status ?? null) : null,`,
        `    body: HeraHttpError.is(err) ? (err.body ?? null) : null,`,
        `  };`,
        `}`,
        `const out = {`,
        `  silent: await probe("/ws-silent"),`,
        `  flood: await probe("/ws-flood"),`,
        `  refused: await probe("/ws-refused"),`,
        `};`,
        `console.log(JSON.stringify(out));`,
      ].join("\n");

      const ran = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn("bun", ["-e", script], {
            cwd: repoRoot,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });
          child.on("error", reject);
          child.on("close", (status) => resolve({ status, stdout, stderr }));
        },
      );
      expect(ran.status, ran.stderr).toBe(0);
      const parsed = JSON.parse(ran.stdout.trim()) as {
        silent: { elapsedMs: number; reason: string; slug: string; status: number | null; body: string | null };
        flood: { elapsedMs: number; reason: string; slug: string; status: number | null; body: string | null };
        refused: { elapsedMs: number; reason: string; slug: string; status: number | null; body: string | null };
      };

      expect(parsed.silent.reason).toBe("HttpStatusError");
      expect(parsed.silent.slug).toBe("http-status-error");
      expect(parsed.silent.status).toBe(101);
      expect(parsed.silent.body).toBe("");
      expect(parsed.silent.elapsedMs).toBeLessThan(800);

      expect(parsed.flood.reason).toBe("HttpStatusError");
      expect(parsed.flood.slug).toBe("http-status-error");
      expect(parsed.flood.status).toBe(101);
      expect(parsed.flood.body).toBe("");
      expect(parsed.flood.elapsedMs).toBeLessThan(800);

      expect(parsed.refused.reason).toBe("HttpStatusError");
      expect(parsed.refused.slug).toBe("http-status-error");
      expect(parsed.refused.status).toBe(401);
      expect(parsed.refused.body).toBe(JSON.stringify({ code: "invalid_token" }));

      const [wasSilentClosed, wasFloodClosed] = await Promise.race([
        Promise.all([silentClosed, floodClosed]),
        new Promise<[boolean, boolean]>((r) => setTimeout(() => r([false, false]), 500)),
      ]);
      expect(wasSilentClosed).toBe(true);
      expect(wasFloodClosed).toBe(true);
    } finally {
      for (const s of sockets) {
        s.destroy();
      }
    }
  });
});
