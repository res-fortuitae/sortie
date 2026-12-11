/** Timers, and every provider or store effect the record owes, one after the other. */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Machine from "../Machine.ts";
import type { SessionRecord } from "../Record.ts";
import { Admission } from "./Admission.ts";
import { Cleanup } from "./Cleanup.ts";
import { Provisioning } from "./Provisioning.ts";
import { Reclaim } from "./Reclaim.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

/** Steps per pass; the alarm continues where it stopped. */
const MAX_STEPS = 200;

export class SandboxLane extends Context.Service<SandboxLane, { readonly run: Op<void> }>()("@sortie/session/SandboxLane") {}

export const layerSandboxLane: Layer.Layer<
  SandboxLane,
  never,
  SessionCommit | Admission | Provisioning | Reclaim | Cleanup
> = Layer.effect(
  SandboxLane,
  Effect.gen(function* () {
    const { commitIf } = yield* SessionCommit;
    const admission = yield* Admission;
    const provisioning = yield* Provisioning;
    const reclaim = yield* Reclaim;
    const cleanup = yield* Cleanup;

    const perform = (record: SessionRecord, work: Machine.Work): Op<unknown> => {
      switch (work.kind) {
        case "cooldown":
          return cleanup.cooldown(record);
        case "admit":
          return admission.admit(record);
        case "create":
          return provisioning.create(record);
        case "register":
          return provisioning.register(record);
        case "await":
          return record.vm === null ? Effect.void : provisioning.await(record.vm.sandboxId);
        case "start":
          return record.vm === null ? Effect.void : provisioning.start(record.vm.sandboxId);
        case "probe":
          return reclaim.probe(work.sandboxId);
        case "terminate":
          return reclaim.terminate(record.key, work.sandboxId);
        case "verify":
          return reclaim.verify(work.deletion);
        case "release-slot":
          return cleanup.releaseSlot(record);
        case "release-lease":
          return cleanup.releaseLease(record);
        case "remove-credentials":
          return cleanup.removeCredentials(record);
        case "forget":
          return cleanup.forget(record);
      }
    };

    return SandboxLane.of({
      run: Effect.gen(function* () {
        for (let step = 0; step < MAX_STEPS; step++) {
          const state = yield* commitIf(Machine.advance);
          if (state === null) return;
          const now = yield* Clock.currentTimeMillis;
          const work = Machine.owedWork(state.record).find((candidate) => candidate.at <= now);
          if (work === undefined) return;
          yield* perform(state.record, work);
        }
      }),
    });
  }),
);
