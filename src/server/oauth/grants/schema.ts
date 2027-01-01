import type { HeraMigration } from "../../durable-object/types.js"

/**
 * The tables of a grants object. A `user:` object fills the first four and a `client:` object the last.
 * A consumer that brings its own `migrations` creates these tables with these columns.
 */
export const OAUTH_GRANTS_MIGRATIONS: ReadonlyArray<HeraMigration> = [
  {
    version: 1,
    name: "oauth_grants",
    sql: [
      "CREATE TABLE closed (id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL)",
      "CREATE TABLE grants (id TEXT NOT NULL PRIMARY KEY, client_id TEXT NOT NULL, scopes TEXT NOT NULL, created_at INTEGER NOT NULL)",
      // A code that was used names the grant that came of it, so that a second use can end it.
      `CREATE TABLE codes (
        hash TEXT NOT NULL PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
        scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, grant_id TEXT
      )`,
      `CREATE TABLE refresh_tokens (
        hash TEXT NOT NULL PRIMARY KEY, grant_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        spent INTEGER NOT NULL CHECK (spent IN (0, 1))
      )`,
      "CREATE INDEX refresh_tokens_by_grant ON refresh_tokens (grant_id)",
      "CREATE TABLE assertions (jti TEXT NOT NULL PRIMARY KEY, expires_at INTEGER NOT NULL)",
    ],
  },
]
