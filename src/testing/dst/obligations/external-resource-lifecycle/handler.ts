import type { DoStorage } from "../../storage.js";
import type { DstContext, DstSuspend } from "../../types.js";
import {
  ATTEMPT_TIMEOUT_MS,
  type ExternalResourceLifecycleMessage,
  FENCE_LEASE_MS,
  type ResourceLifecycleBugs,
} from "./model.js";
import {
  createRemoteCompute,
  deleteRemoteCompute,
  flushRemoteDue,
  provisionRemoteGrant,
  readEvents,
  readFence,
  readRun,
  recordEvent,
  revokeRemoteGrant,
  scheduleRemote,
  writeFence,
  writeRun,
} from "./store.js";

/** Pure fence contract; tests may supply an adapter backed by the real SQLite `HeraResourceFence`. */
export interface ResourceFenceAdapter {
  readonly acquire: (runId: string, attemptId: string, leaseMs: number, nowMs: number) => { readonly ok: boolean; readonly leaseUntil: number };
  readonly renew: (runId: string, attemptId: string, leaseMs: number, nowMs: number) => boolean;
  readonly finish: (runId: string, attemptId: string) => void;
  readonly abandon: (runId: string, attemptId: string, fenceUntil: number, nowMs: number) => void;
  readonly close: (runId: string, nowMs: number) => void;
  readonly drainStatus: (runId: string, nowMs: number) => { readonly drained: boolean; readonly waitUntilMs: number };
}

export function makeMemoryFenceAdapter(storage: DoStorage, bugs: ResourceLifecycleBugs): ResourceFenceAdapter {
  return {
    acquire(runId, attemptId, leaseMs, nowMs) {
      const f = readFence(storage, runId);
      if (f.closed) return { ok: false, leaseUntil: 0 };
      const leaseUntil = nowMs + leaseMs;
      const live: Record<string, number> = {};
      for (const [id, until] of Object.entries(f.attempts)) if (until > nowMs) live[id] = until;
      live[attemptId] = leaseUntil;
      writeFence(storage, runId, { ...f, attempts: live, scalarHoldUntil: leaseUntil });
      return { ok: true, leaseUntil };
    },
    renew(runId, attemptId, leaseMs, nowMs) {
      const f = readFence(storage, runId);
      if (f.closed) return false;
      const existing = f.attempts[attemptId];
      if (existing === undefined || existing <= nowMs) return false;
      const leaseUntil = Math.max(existing, nowMs + leaseMs);
      writeFence(storage, runId, { ...f, attempts: { ...f.attempts, [attemptId]: leaseUntil }, scalarHoldUntil: leaseUntil });
      return true;
    },
    finish(runId, attemptId) {
      const f = readFence(storage, runId);
      const next = { ...f.attempts };
      delete next[attemptId];
      writeFence(storage, runId, {
        ...f,
        attempts: next,
        // The `scalarHoldClear` mutant reproduces clearing a shared scalar hold on a non-timeout attempt.
        ...(bugs.scalarHoldClear ? { abandonedUntil: null, scalarHoldUntil: null } : { scalarHoldUntil: null }),
      });
    },
    abandon(runId, attemptId, fenceUntil) {
      const f = readFence(storage, runId);
      const existing = f.attempts[attemptId] ?? 0;
      const next = { ...f.attempts };
      delete next[attemptId];
      const floor = Math.max(f.abandonedUntil ?? 0, fenceUntil, existing);
      writeFence(storage, runId, { ...f, attempts: next, abandonedUntil: floor, scalarHoldUntil: floor });
    },
    close(runId) {
      const f = readFence(storage, runId);
      writeFence(storage, runId, { ...f, closed: true });
    },
    drainStatus(runId, nowMs) {
      const f = readFence(storage, runId);
      let maxLease = 0;
      for (const until of Object.values(f.attempts)) if (until > nowMs) maxLease = Math.max(maxLease, until);
      const abandoned = f.abandonedUntil !== null && f.abandonedUntil > nowMs ? f.abandonedUntil : 0;
      const waitUntilMs = Math.max(maxLease, abandoned);
      return waitUntilMs > nowMs ? { drained: false, waitUntilMs } : { drained: true, waitUntilMs: 0 };
    },
  };
}

export interface HandlerEnv {
  readonly bugs: ResourceLifecycleBugs;
  readonly fenceFactory: (storage: DoStorage, bugs: ResourceLifecycleBugs) => ResourceFenceAdapter;
}

export function* handleResourceLifecycle(
  context: DstContext<undefined>,
  env: HandlerEnv,
  message: ExternalResourceLifecycleMessage
): Generator<DstSuspend, string, unknown> {
  const { bugs } = env;
  const fence = env.fenceFactory(context.storage, bugs);
  const compute = context.peer("compute").storage;
  const grants = context.peer("grants").storage;
  const remote = context.peer("remote").storage;
  const events = context.peer("events").storage;

  const flush = () => flushRemoteDue(remote, compute, grants, events, context.now());
  if (message.startDelayMs > 0) yield message.startDelayMs;
  flush();

  if (message.op === "step") {
    const run = readRun(context.storage, message.runId);
    if (run.state !== "provisioning") return "skipped";
    const attemptId = `a-${run.nextAttemptSeq + 1}`;
    writeRun(context.storage, { ...run, nextAttemptSeq: run.nextAttemptSeq + 1 });
    const acquired = fence.acquire(message.runId, attemptId, FENCE_LEASE_MS, context.now());
    if (!acquired.ok) return "closed";
    const leaseUntil = acquired.leaseUntil;

    // Lookup hop (may be slow, unavailable, or missing template).
    yield context.random.int(1, 8);
    flush();
    if (message.lookupUnavailable) {
      fence.finish(message.runId, attemptId);
      return "retry";
    }
    if (message.lookupMissing) {
      fence.finish(message.runId, attemptId);
      if (readRun(context.storage, message.runId).state === "provisioning") {
        writeRun(context.storage, { ...readRun(context.storage, message.runId), state: "settling" });
      }
      fence.close(message.runId, context.now());
      return "no-template";
    }

    // Hop 1: create compute (external, no pre-create tombstone).
    if (!fence.renew(message.runId, attemptId, FENCE_LEASE_MS, context.now())) {
      fence.finish(message.runId, attemptId);
      return "superseded";
    }
    if (message.stallKind === "compute") {
      scheduleRemote(remote, { kind: "compute", runId: message.runId, deliverAt: context.now() + ATTEMPT_TIMEOUT_MS + 15, attemptId });
      yield ATTEMPT_TIMEOUT_MS;
      flush();
      fence.abandon(message.runId, attemptId, leaseUntil, context.now());
      return "timeout";
    }
    yield context.random.int(1, 10);
    flush();
    createRemoteCompute(compute, message.runId);

    // Hop 2: provision grant (must re-check fence before calling).
    const held = fence.renew(message.runId, attemptId, FENCE_LEASE_MS, context.now());
    if (!held) {
      if (!bugs.missingHopRecheck) {
        fence.finish(message.runId, attemptId);
        return "superseded";
      }
      recordEvent(events, {
        secondHopAfterCancel: [...readEvents(events).secondHopAfterCancel, { runId: message.runId, attemptId }],
      });
    }
    if (message.stallKind === "grant") {
      scheduleRemote(remote, { kind: "grant", runId: message.runId, deliverAt: context.now() + ATTEMPT_TIMEOUT_MS + 15, attemptId });
      yield ATTEMPT_TIMEOUT_MS;
      flush();
      fence.abandon(message.runId, attemptId, leaseUntil, context.now());
      return "timeout";
    }
    yield context.random.int(1, 10);
    flush();
    provisionRemoteGrant(grants, events, message.runId, context.now());
    fence.finish(message.runId, attemptId);
    const after = readRun(context.storage, message.runId);
    if (after.state === "provisioning") {
      writeRun(context.storage, { ...after, state: "settling" });
      fence.close(message.runId, context.now());
    }
    return "provisioned";
  }

  if (message.op === "cancel" || message.op === "purge") {
    const run = readRun(context.storage, message.runId);
    if (run.state === "purged") return "purged";
    fence.close(message.runId, context.now());
    if (run.state === "provisioning") {
      writeRun(context.storage, { ...run, state: "settling" });
    }
    // Always revoke immediately (testing commutative revoke-before-provision!).
    revokeRemoteGrant(grants, message.runId, bugs);
    yield context.random.int(1, 5);
    flush();
    const drain = fence.drainStatus(message.runId, context.now());
    if (!drain.drained) {
      if (message.op === "purge" && bugs.earlyPurge) {
        recordEvent(events, {
          purgedWhileOpen: [...readEvents(events).purgedWhileOpen, { runId: message.runId, waitUntilMs: drain.waitUntilMs, atMs: context.now() }],
        });
        revokeRemoteGrant(grants, message.runId, bugs);
        deleteRemoteCompute(compute, message.runId);
        writeRun(context.storage, { ...readRun(context.storage, message.runId), state: "purged" });
        return "purged-early";
      }
      return "waiting-drain";
    }
    revokeRemoteGrant(grants, message.runId, bugs);
    deleteRemoteCompute(compute, message.runId);
    writeRun(context.storage, { ...readRun(context.storage, message.runId), state: message.op === "purge" ? "purged" : "terminal" });
    return message.op === "purge" ? "purged" : "settled";
  }

  // `settle`: drives any run still settling or provisioning to completion once fences drain.
  const run = readRun(context.storage, message.runId);
  if (run.state === "terminal" || run.state === "purged") return run.state;
  fence.close(message.runId, context.now());
  if (run.state === "provisioning") writeRun(context.storage, { ...run, state: "settling" });
  const drain = fence.drainStatus(message.runId, context.now());
  if (!drain.drained) {
    yield Math.max(1, drain.waitUntilMs - context.now());
    flush();
  }
  revokeRemoteGrant(grants, message.runId, bugs);
  deleteRemoteCompute(compute, message.runId);
  writeRun(context.storage, { ...readRun(context.storage, message.runId), state: "terminal" });
  return "settled";
}
