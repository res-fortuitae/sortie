/** The effects a record still owes. */
import { timers } from "./Timers.ts";
import type { SandboxDeletion, SandboxId } from "@sortie/core";
import { Timing } from "../Limits.ts";
import { type SessionRecord, TERMINAL } from "../Record.ts";
import { silent } from "./State.ts";

export type Work =
  | { readonly kind: "cooldown"; readonly at: number }
  | { readonly kind: "terminate"; readonly at: number; readonly sandboxId: SandboxId }
  | { readonly kind: "verify"; readonly at: number; readonly deletion: SandboxDeletion }
  | { readonly kind: "admit" | "create" | "register" | "await" | "start"; readonly at: number }
  | { readonly kind: "probe"; readonly at: number; readonly sandboxId: SandboxId }
  | { readonly kind: "release-slot" | "release-lease" | "remove-credentials" | "forget"; readonly at: number };

/** Every provider/store effect the record still owes, in the order to do them. */
export const owedWork = (record: SessionRecord): ReadonlyArray<Work> => {
  const terminating = record.deletions.filter((deletion) => !deletion.accepted);
  const work: Array<Work> = [];
  if (record.cooldownDue !== null) work.push({ kind: "cooldown", at: record.cleanupAt });
  for (const deletion of terminating) {
    work.push({ kind: "terminate", at: deletion.nextAt, sandboxId: deletion.sandboxId });
  }
  if (record.status === "provisioning" && record.provision !== null) {
    const at = record.provision.nextAt;
    if (record.vm === null) work.push({ kind: "create", at });
    else if (!record.vm.registered) work.push({ kind: "register", at });
    else if (!record.vm.ready) work.push({ kind: "await", at });
    else work.push({ kind: "start", at });
  }
  // One VM at a time: the previous one's deletion must have been accepted.
  if (record.status === "queued" && terminating.length === 0) {
    work.push({ kind: "admit", at: record.queue.notBefore });
  }
  if (silent(record) && record.vm !== null && record.silentSince === null) {
    work.push({ kind: "probe", at: record.lastFrameAt + Timing.silentMs, sandboxId: record.vm.sandboxId });
  }
  if (TERMINAL.has(record.status)) {
    if (record.slotHeld && terminating.length === 0) work.push({ kind: "release-slot", at: record.cleanupAt });
    if (record.credentialsHeld) work.push({ kind: "remove-credentials", at: record.cleanupAt });
    const leaseHeld = record.lease !== undefined && record.lease !== null && !record.lease.released;
    // The pull request lane still writes as the holder: the lease is given back after it.
    if (leaseHeld && pullDueAt(record) === null) work.push({ kind: "release-lease", at: record.cleanupAt });
    if (!record.slotHeld && !record.credentialsHeld && !leaseHeld && record.deletions.length === 0) {
      work.push({ kind: "forget", at: (record.endedAt ?? record.updatedAt) + Timing.retentionMs });
    }
  }
  for (const deletion of record.deletions.filter((entry) => entry.accepted)) {
    work.push({
      kind: "verify",
      at: deletion.nextAt,
      deletion: { sandboxId: deletion.sandboxId, operationId: deletion.operationId },
    });
  }
  return work;
};

export const pullDueAt = (record: SessionRecord): number | null =>
  record.pull.state === "due" && record.pullRequest === null ? record.pull.nextAt : null;

/** When the engine has to look at the session again; `null`: never. */
export const nextDueAt = (record: SessionRecord): number | null => {
  const all = [
    ...timers(record).map((timer) => timer.at),
    ...owedWork(record).map((work) => work.at),
    ...[pullDueAt(record)].filter((at) => at !== null),
  ];
  return all.length === 0 ? null : Math.min(...all);
};
