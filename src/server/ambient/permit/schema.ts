import { defineStateMachine } from "../../durable-object/state-machine/define.js"
import type { HeraMigration } from "../../durable-object/types.js"
import type { HeraAmbientBackoff, HeraAmbientFloors } from "./types.js"

/** The states of a post that can still change, or still hold a payload. */
export const LIVE_STATES = "state IN ('reserved', 'open', 'claimed')"

/** The kinds that wait for a confirmation once posted. */
export const PROPOSAL_KINDS = "kind IN ('proposal', 'invited_proposal')"

/**
 * A post's lifecycle. A proposal goes `reserved → open → claimed → settled`, back to `open` when its
 * work fails, and `claimed → claimed` when a lapsed lease is taken over; any other post ends `posted`.
 */
function postMachine(table: string) {
  return defineStateMachine({
    table,
    pk: "id",
    column: "state",
    states: ["reserved", "posted", "open", "claimed", "settled", "expired"],
    initial: ["reserved"],
    terminal: ["posted", "settled", "expired"],
    transitions: {
      reserved: ["posted", "open", "expired"],
      open: ["claimed", "expired"],
      claimed: ["claimed", "open", "settled", "expired"],
    },
  })
}

/** A declared permit: its tables, its post lifecycle and its settings with every default applied. */
export interface PermitContext {
  readonly scopes: string
  readonly posts: string
  readonly machine: ReturnType<typeof postMachine>
  readonly defaults: HeraAmbientFloors & { readonly dailyProposalBudget: number }
  readonly backoff: HeraAmbientBackoff
  readonly leaseMs: number
  readonly proposalTtlMs: number
}

export function permitTables(prefix: string): Pick<PermitContext, "scopes" | "posts" | "machine"> {
  const posts = `${prefix}_posts`
  return { scopes: `${prefix}_scopes`, posts, machine: postMachine(posts) }
}

export function permitMigration(
  prefix: string,
  { scopes, posts }: Pick<PermitContext, "scopes" | "posts">,
  version: number
): HeraMigration {
  return {
    version,
    name: `${prefix}_permit`,
    sql: [
      `CREATE TABLE ${scopes} (
        scope TEXT PRIMARY KEY,
        posture TEXT NOT NULL,
        reply_floor REAL NOT NULL,
        work_floor REAL NOT NULL,
        uninvited_budget INTEGER NOT NULL,
        proposal_budget INTEGER NOT NULL,
        actor TEXT,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE ${posts} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        thread TEXT,
        ref TEXT,
        kind TEXT NOT NULL,
        work_kind TEXT,
        payload TEXT,
        state TEXT NOT NULL,
        at INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        lease_until INTEGER,
        receipt TEXT,
        feedback TEXT
      )`,
      `CREATE INDEX ${posts}_scope_at ON ${posts} (scope, at)`,
      `CREATE INDEX ${posts}_at ON ${posts} (at)`,
      `CREATE UNIQUE INDEX ${posts}_ref ON ${posts} (scope, ref) WHERE ref IS NOT NULL`,
    ],
  }
}
