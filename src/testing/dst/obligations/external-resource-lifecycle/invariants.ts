import type { DstCheck } from "../../types.js";
import type { ExternalResourceLifecycleMessage } from "./model.js";
import { flushRemoteDue, readCompute, readEvents, readGrants, readRun } from "./store.js";

type Check = DstCheck<ExternalResourceLifecycleMessage, undefined, string>;

const noSecondHopAfterCancel: Check = ({ node }) => {
  const hit = readEvents(node("events").storage).secondHopAfterCancel[0];
  return hit === undefined ? true : `attempt ${hit.attemptId} of run ${hit.runId} started hop 2 after its fence closed`;
};

const noPurgeWhileFenceOpen: Check = ({ node }) => {
  const hit = readEvents(node("events").storage).purgedWhileOpen[0];
  return hit === undefined
    ? true
    : `run ${hit.runId} purged at ${hit.atMs} while fence was open until ${hit.waitUntilMs}`;
};

const noLateProvisionAfterRevoke: Check = ({ node }) => {
  const hit = readEvents(node("events").storage).lateProvisionAfterRevoke[0];
  return hit === undefined
    ? true
    : `grant for run ${hit.runId} became active at ${hit.atMs} after revoke had already landed`;
};

export const checks: Readonly<Record<string, Check>> = {
  "no-second-hop-after-cancel": noSecondHopAfterCancel,
  "no-purge-while-fence-open": noPurgeWhileFenceOpen,
  "no-late-provision-after-revoke": noLateProvisionAfterRevoke,
};

function flushAllPending(world: Parameters<Check>[0]): void {
  flushRemoteDue(
    world.node("remote").storage,
    world.node("compute").storage,
    world.node("grants").storage,
    world.node("events").storage,
    Number.MAX_SAFE_INTEGER
  );
}

const noOrphanGrantAfterSettle: Check = (world) => {
  flushAllPending(world);
  const late = noLateProvisionAfterRevoke(world);
  if (late !== true) return late;
  const active = readGrants(world.node("grants").storage).active;
  for (const runId of Object.keys(active)) {
    const state = readRun(world.node().storage, runId).state;
    if (state === "terminal" || state === "purged") {
      return `run ${runId} is ${state} with an active remote grant still open`;
    }
  }
  return true;
};

const noOrphanComputeAfterSettle: Check = (world) => {
  flushAllPending(world);
  const live = readCompute(world.node("compute").storage).live;
  for (const [runId, count] of Object.entries(live)) {
    if (count <= 0) continue;
    const state = readRun(world.node().storage, runId).state;
    if (state === "terminal" || state === "purged") {
      return `run ${runId} is ${state} with ${count} live compute resource(s) orphaned`;
    }
  }
  return true;
};

const convergesToTerminal: Check = (world) => {
  const runs = new Set(world.replies.map((r) => r.message.runId));
  for (const runId of runs) {
    const state = readRun(world.node().storage, runId).state;
    if (state !== "terminal" && state !== "purged") {
      return `run ${runId} did not converge (ended in ${state})`;
    }
  }
  return true;
};

export const settledChecks: Readonly<Record<string, Check>> = {
  "no-late-provision-after-revoke": noLateProvisionAfterRevoke,
  "no-orphan-grant-after-settle": noOrphanGrantAfterSettle,
  "no-orphan-compute-after-settle": noOrphanComputeAfterSettle,
  "converges-to-terminal": convergesToTerminal,
};
