/** The runner's side of the control channel. */
import { FrameMetaJson, RunnerChannel, RunnerEventJson } from "@sortie/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Machine from "../Machine.ts";
import { LIVE, type SessionState } from "../Record.ts";
import { type Op, SessionCommit } from "./SessionCommit.ts";

export class RunnerLink extends Context.Service<
  RunnerLink,
  { readonly connected: Op<void>; readonly frame: (text: string) => Op<void> }
>()("@sortie/session/RunnerLink") {}

const decodeFrame = Schema.decodeUnknownOption(RunnerEventJson);
const decodeMeta = Schema.decodeUnknownOption(FrameMetaJson);

export const layerRunnerLink: Layer.Layer<RunnerLink, never, SessionCommit | RunnerChannel> = Layer.effect(
  RunnerLink,
  Effect.gen(function* () {
    const { commit } = yield* SessionCommit;
    const channel = yield* RunnerChannel;

    const resend = (state: SessionState | null) =>
      Effect.forEach(state?.record.commands ?? [], (entry) => channel.send(entry), { discard: true });

    const frame = (text: string): Op<void> =>
      Effect.gen(function* () {
        const meta = Option.getOrUndefined(decodeMeta(text));
        const event = Option.getOrUndefined(decodeFrame(text));
        if (event === undefined) {
          yield* Effect.logWarning(`ignoring malformed runner frame: ${text.slice(0, 200)}`);
          // Acknowledged all the same, or the runner would resend it forever.
          if (meta?.seq === undefined) return;
        }
        const after = yield* commit((s, now) =>
          Machine.frame(s, { event: event ?? { _tag: "Heartbeat" }, seq: meta?.seq, ack: meta?.ack }, now),
        );
        // Persisted (or no longer wanted): only now acknowledged.
        yield* channel.ack(after === null || !LIVE.has(after.record.status) ? (meta?.seq ?? 0) : after.record.runnerSeq);
        // Committed and perhaps never sent; the runner takes each `seq` once.
        if (event?._tag === "Heartbeat") yield* resend(after);
      });

    // A reconnect: whatever it has not acknowledged.
    return RunnerLink.of({ frame, connected: commit(Machine.connected).pipe(Effect.flatMap(resend)) });
  }),
);
