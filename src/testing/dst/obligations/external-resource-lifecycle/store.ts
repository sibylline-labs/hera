import type { DoStorage } from "../../storage.js";
import type { ResourceLifecycleBugs } from "./model.js";

export type RunState = "provisioning" | "settling" | "terminal" | "purged";

export interface RunRecord {
  readonly runId: string;
  readonly state: RunState;
  readonly nextAttemptSeq: number;
}

export interface FenceState {
  readonly closed: boolean;
  readonly attempts: Record<string, number>;
  readonly abandonedUntil: number | null;
  readonly scalarHoldUntil: number | null;
}

export interface PendingRemoteCall {
  readonly kind: "compute" | "grant";
  readonly runId: string;
  readonly deliverAt: number;
  readonly attemptId: string;
}

export interface LifecycleEvents {
  readonly secondHopAfterCancel: ReadonlyArray<{ readonly runId: string; readonly attemptId: string }>;
  readonly purgedWhileOpen: ReadonlyArray<{ readonly runId: string; readonly waitUntilMs: number; readonly atMs: number }>;
  readonly lateProvisionAfterRevoke: ReadonlyArray<{ readonly runId: string; readonly atMs: number }>;
}

export interface GrantStoreState {
  readonly initialized: boolean;
  readonly active: Record<string, boolean>;
  readonly revoked: Record<string, boolean>;
  readonly seenRevoke: Record<string, boolean>;
}

export interface ComputeStoreState {
  readonly live: Record<string, number>;
}

const runKey = (runId: string): string => `run:${runId}`;
const fenceKey = (runId: string): string => `fence:${runId}`;

export function readRun(storage: DoStorage, runId: string): RunRecord {
  return storage.get<RunRecord>(runKey(runId)) ?? { runId, state: "provisioning", nextAttemptSeq: 0 };
}

export function writeRun(storage: DoStorage, row: RunRecord): void {
  storage.put(runKey(row.runId), row);
}

export function readFence(storage: DoStorage, runId: string): FenceState {
  return (
    storage.get<FenceState>(fenceKey(runId)) ?? {
      closed: false,
      attempts: {},
      abandonedUntil: null,
      scalarHoldUntil: null,
    }
  );
}

export function writeFence(storage: DoStorage, runId: string, state: FenceState): void {
  storage.put(fenceKey(runId), state);
}

export function readEvents(storage: DoStorage): LifecycleEvents {
  return (
    storage.get<LifecycleEvents>("events") ?? {
      secondHopAfterCancel: [],
      purgedWhileOpen: [],
      lateProvisionAfterRevoke: [],
    }
  );
}

export function recordEvent(
  storage: DoStorage,
  patch: Partial<LifecycleEvents>
): void {
  const cur = readEvents(storage);
  const next: LifecycleEvents = {
    secondHopAfterCancel: patch.secondHopAfterCancel ?? cur.secondHopAfterCancel,
    purgedWhileOpen: patch.purgedWhileOpen ?? cur.purgedWhileOpen,
    lateProvisionAfterRevoke: patch.lateProvisionAfterRevoke ?? cur.lateProvisionAfterRevoke,
  };
  storage.put("events", next);
}

export function readGrants(storage: DoStorage): GrantStoreState {
  return storage.get<GrantStoreState>("grants") ?? { initialized: false, active: {}, revoked: {}, seenRevoke: {} };
}

export function readCompute(storage: DoStorage): ComputeStoreState {
  return storage.get<ComputeStoreState>("compute") ?? { live: {} };
}

export function readPendingRemote(storage: DoStorage): ReadonlyArray<PendingRemoteCall> {
  return storage.get<ReadonlyArray<PendingRemoteCall>>("pending-remote") ?? [];
}

export function scheduleRemote(storage: DoStorage, call: PendingRemoteCall): void {
  storage.put("pending-remote", [...readPendingRemote(storage), call]);
}

export function createRemoteCompute(computeStorage: DoStorage, runId: string): void {
  const cur = readCompute(computeStorage);
  const next: ComputeStoreState = {
    live: { ...cur.live, [runId]: (cur.live[runId] ?? 0) + 1 },
  };
  computeStorage.put("compute", next);
}

export function deleteRemoteCompute(computeStorage: DoStorage, runId: string): void {
  const cur = readCompute(computeStorage);
  if (!(runId in cur.live)) return;
  const next = { ...cur.live };
  delete next[runId];
  computeStorage.put("compute", { live: next } satisfies ComputeStoreState);
}

export function provisionRemoteGrant(
  grantStorage: DoStorage,
  eventsStorage: DoStorage,
  runId: string,
  atMs: number
): boolean {
  const cur = readGrants(grantStorage);
  if (cur.revoked[runId]) return false;
  if (cur.seenRevoke[runId]) {
    const events = readEvents(eventsStorage);
    recordEvent(eventsStorage, {
      lateProvisionAfterRevoke: [...events.lateProvisionAfterRevoke, { runId, atMs }],
    });
  }
  const next: GrantStoreState = {
    initialized: true,
    active: { ...cur.active, [runId]: true },
    revoked: cur.revoked,
    seenRevoke: cur.seenRevoke,
  };
  grantStorage.put("grants", next);
  return true;
}

export function revokeRemoteGrant(
  grantStorage: DoStorage,
  runId: string,
  bugs: ResourceLifecycleBugs
): void {
  const cur = readGrants(grantStorage);
  const nextSeen = { ...cur.seenRevoke, [runId]: true };
  if (!cur.initialized && bugs.coldRevokeSkip) {
    grantStorage.put("grants", { ...cur, seenRevoke: nextSeen } satisfies GrantStoreState);
    return;
  }
  const existed = Boolean(cur.active[runId] || cur.revoked[runId]);
  const nextActive = { ...cur.active };
  delete nextActive[runId];
  const shouldTombstone = existed || !bugs.missingRevokeTombstone;
  const next: GrantStoreState = {
    initialized: shouldTombstone ? true : cur.initialized,
    active: nextActive,
    revoked: shouldTombstone ? { ...cur.revoked, [runId]: true } : cur.revoked,
    seenRevoke: nextSeen,
  };
  grantStorage.put("grants", next);
}

export function flushRemoteDue(
  remoteStorage: DoStorage,
  computeStorage: DoStorage,
  grantStorage: DoStorage,
  eventsStorage: DoStorage,
  nowMs: number
): void {
  const all = readPendingRemote(remoteStorage);
  const keep: Array<PendingRemoteCall> = [];
  for (const call of all) {
    if (call.deliverAt <= nowMs) {
      if (call.kind === "compute") createRemoteCompute(computeStorage, call.runId);
      else provisionRemoteGrant(grantStorage, eventsStorage, call.runId, nowMs);
    } else {
      keep.push(call);
    }
  }
  if (keep.length !== all.length) remoteStorage.put("pending-remote", keep);
}
