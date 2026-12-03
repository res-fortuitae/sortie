/** The session engine as a Durable Object's RPC surface. */
import { SessionMcpCredential } from "@sortie/core";
import type { SessionEngine } from "@sortie/session";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MalformedCall, type ObjectError, type SessionRpc } from "./Rpc.ts";

const decodeCredentials = Schema.decodeEffect(Schema.Record(Schema.String, SessionMcpCredential));

/** A bug is logged here: the caller only learns that the call failed. */
const logged = <A, E>(method: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  effect.pipe(Effect.tapDefect((defect) => Effect.logError(`session ${method} broke`, defect)));

export const engineRpc = (engine: SessionEngine["Service"]): SessionRpc<ObjectError> => ({
  start: (event, origin) => logged("start", engine.start(event, origin)),
  prompt: (event, credentials) =>
    logged(
      "prompt",
      decodeCredentials(credentials ?? {}).pipe(
        Effect.mapError(() => new MalformedCall({ method: "prompt" })),
        Effect.flatMap((given) => engine.prompt(event, given)),
      ),
    ),
  stop: (event) => logged("stop", event === undefined ? engine.stop : engine.requestStop(event)),
  resume: () => logged("resume", engine.resume),
  status: () => logged("status", engine.view),
  events: (after, limit) => logged("events", engine.events(after, limit)),
  authorize: (token) => logged("authorize", engine.authorize(token)),
  audit: (calls) => logged("audit", engine.audit(calls)),
  sweep: () => logged("sweep", engine.alarm),
});
