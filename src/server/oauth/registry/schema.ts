import type { HeraMigration } from "../../durable-object/types.js"
import { APPS } from "./lifecycle.js"

const SINGLE = "id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1)"
const STATUSES = APPS.states.map((status) => `'${status}'`).join(", ")

/**
 * The tables of a registry object. An `origin:` object fills `origin_apps` and a `client:` object the rest.
 * A consumer that brings its own `migrations` creates these tables with these columns.
 */
export const CLIENT_REGISTRY_MIGRATIONS: ReadonlyArray<HeraMigration> = [
  {
    version: 1,
    name: "client_registry",
    sql: [
      // A retired app keeps its status and nothing else.
      `CREATE TABLE app (
        ${SINGLE},
        status TEXT NOT NULL CHECK (status IN (${STATUSES})),
        owner_user_id TEXT,
        details_json TEXT,
        contact_verified_at INTEGER,
        created_at INTEGER,
        CHECK (status <> 'deleted_retired' OR COALESCE(owner_user_id, details_json, contact_verified_at, created_at) IS NULL)
      )`,
      `CREATE TABLE contact_code (
        ${SINGLE}, issue_id TEXT NOT NULL, code_hash TEXT NOT NULL, guesses INTEGER NOT NULL, expires_at INTEGER NOT NULL
      )`,
      "CREATE TABLE code_sends (id TEXT NOT NULL PRIMARY KEY, at INTEGER NOT NULL)",
      // The origins whose object has been told of this app, or is about to be.
      "CREATE TABLE listed_origins (origin TEXT NOT NULL PRIMARY KEY, told INTEGER NOT NULL)",
      // The people who let this app act for them, for as long as it may have to be taken back from them.
      // While that is being done, `next_try_at` is when each is next to be told.
      "CREATE TABLE grant_holders (user_id TEXT NOT NULL PRIMARY KEY, next_try_at INTEGER NOT NULL DEFAULT 0)",
      "CREATE INDEX grant_holders_due ON grant_holders (next_try_at)",
      // What the app has used of one UTC day, counted in days since 1970.
      "CREATE TABLE quota (kind TEXT NOT NULL PRIMARY KEY, day INTEGER NOT NULL, used INTEGER NOT NULL)",
      // The last notice of each kind that the contact was owed. It is still to go while `sent` is 0.
      "CREATE TABLE notices (kind TEXT NOT NULL PRIMARY KEY, owed_at INTEGER NOT NULL, sent INTEGER NOT NULL CHECK (sent IN (0, 1)))",
      "CREATE TABLE origin_apps (client_id TEXT NOT NULL PRIMARY KEY)",
    ],
  },
]
