/** The session engine as a Durable Object's RPC surface. */
import { SessionMcpCredential } from "@sortie/core";
import type { SessionEngine } from "@sortie/session";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SessionRpc } from "./Rpc.ts";

const decodeCredentials = Schema.decodeEffect(Schema.Record(Schema.String, SessionMcpCredential));

/** A store that fails is a failed call: the caller, or the queue, tries again. */
export const engineRpc = (engine: SessionEngine["Service"]): SessionRpc => ({
  start: (event, origin) => Effect.orDie(engine.start(event, origin)),
  prompt: (event, credentials) =>
    decodeCredentials(credentials ?? {}).pipe(
      Effect.flatMap((given) => engine.prompt(event, given)),
      Effect.orDie,
    ),
  stop: () => Effect.orDie(engine.stop),
  resume: () => Effect.orDie(engine.resume),
  status: () => Effect.orDie(engine.view),
  events: (after, limit) => Effect.orDie(engine.events(after, limit)),
  authorize: (token) => Effect.orDie(engine.authorize(token)),
  audit: (calls) => Effect.orDie(engine.audit(calls)),
  sweep: () => engine.alarm,
});
