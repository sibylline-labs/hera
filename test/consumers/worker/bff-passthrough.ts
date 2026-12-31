// A portal on Cloudflare's own types: a `Fetcher` binding, each kind of logger, and the code's shape.
import { createHeraLogger, Hera, HeraError } from "@sibylline-labs/hera"

declare const ACCOUNTS: Fetcher | undefined

const events = createHeraLogger({
  service: "acme-portal",
  events: ["hera.bff.failed", "hera.bff.upstream_error", "portal.started"] as const,
})
const otherEvents = createHeraLogger({ service: "acme-portal", events: ["portal.started"] as const })
const refusals = HeraError.codes("acme-portal", { gateway_unbound: { status: 503 } })

const base = {
  service: "acme-portal",
  binding: ACCOUNTS,
  origin: "https://acme-accounts",
  code: "accounts_unavailable",
} as const

export const accepted = [
  Hera.bffPassthrough(base),
  Hera.bffPassthrough({ ...base, logger: createHeraLogger({ service: "acme-portal" }) }),
  Hera.bffPassthrough({ ...base, logger: events }),
  Hera.bffPassthrough({ ...base, logger: events.sync, unboundCode: refusals.codes.gateway_unbound }),
]

// @ts-expect-error the registry lacks the events a pass-through writes
export const wrongLogger = Hera.bffPassthrough({ ...base, logger: otherEvents })
// @ts-expect-error a code ends in `_unavailable`
export const wrongCode = Hera.bffPassthrough({ ...base, code: "accounts_down" })
