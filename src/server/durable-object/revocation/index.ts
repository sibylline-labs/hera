import {
  isKeyRevoked,
  nextRevocationExpiryAt,
  pruneRevocations,
  readRevocation,
  recordRevocation,
} from "./ledger.js"

export { type HeraRevocationEntry, type HeraRevocationRecordOptions } from "./ledger.js"

/**
 * Credential-free revocation tombstone ledger (`_hera_revocations`) for caller-keyed resources whose
 * revocation can arrive before creation. Composes inside `SyncTx` transactions and expires finite
 * tombstones automatically on the composite alarm.
 */
export const HeraRevocationLedger = {
  record: recordRevocation,
  read: readRevocation,
  isRevoked: isKeyRevoked,
  prune: pruneRevocations,
  nextExpiryAt: nextRevocationExpiryAt,
} as const
