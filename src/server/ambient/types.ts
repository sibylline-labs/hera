import type { HeraKeyedSyncTx } from "../durable-object/types.js"

/**
 * The transaction handle of `db.transactSync`. Every write takes it, not `db`, so an operation's
 * statements always commit together with the caller's own.
 */
export type HeraAmbientTx = HeraKeyedSyncTx<string>

/** What a read needs: the transaction handle, or the object's `db` once storage is initialised. */
export type HeraAmbientReader = Pick<HeraKeyedSyncTx<string>, "query">
