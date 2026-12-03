/** Sessions without Durable Objects: the same engine and RPC surface over memory. */
import { layerSession } from "@sortie/control-plane/Session";
import { engineRpc } from "@sortie/control-plane/EngineRpc";
import * as Rpc from "@sortie/control-plane/Rpc";
import { sessionCalls, tenantCalls } from "@sortie/control-plane/Stubs";
import { makeTenant } from "@sortie/control-plane/Tenant";
import type { Settings } from "@sortie/control-plane/Settings";
import {
  ACK_TAG,
  type AgentRegistry,
  ControlCommand,
  DurableStore,
  type McpServerRegistry,
  RunnerChannel,
  SandboxProvider,
  SessionKey,
  SessionStore,
  tenantKey,
} from "@sortie/core";
import { ControlConnectError, ControlConnector } from "@sortie/runner/ControlConnector";
import { Background, SessionEngine, type SessionEnvironment } from "@sortie/session";
import { makeMemoryStore } from "@sortie/testing";
import type { Done } from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { memoryKv } from "../../apps/control-plane/test/Harness.ts";

/** The tenants' objects, and the owner's: credentials and deployment-wide stores. */
export class Tenants extends Context.Service<
  Tenants,
  { readonly lookup: Rpc.Tenants["Service"]["get"]; readonly dump: Effect.Effect<string> }
>()("test/Tenants") {}

export const layerTenants = (settings: Settings): Layer.Layer<Tenants> =>
  Layer.effect(
    Tenants,
    Effect.gen(function* () {
      // Enough of them; each is made the first time it is asked for.
      const free = yield* Effect.all(Array.from({ length: 10 }, () => memoryKv));
      const taken = new Map<string, Rpc.KvRpc<Rpc.ObjectError>>();
      const kvOf = (name: string) => {
        const kv = taken.get(name) ?? free[taken.size];
        if (kv === undefined) throw new Error("too many tenants");
        taken.set(name, kv);
        return kv;
      };
      return Tenants.of({
        lookup: (source, tenantId) =>
          tenantCalls(() => makeTenant(kvOf(tenantKey(source, tenantId)), settings.encryptionKey)),
        dump: Effect.suspend(() => Effect.orDie(Effect.forEach([...taken.values()], (kv) => kv.kvList("", null, null)))).pipe(
          Effect.map((all) => JSON.stringify(all)),
        ),
      });
    }),
  );

interface Hosted {
  readonly engine: SessionEngine["Service"];
  readonly store: SessionStore["Service"];
  readonly sockets: Ref.Ref<ReadonlyArray<Queue.Queue<string, Done>>>;
}

export class Sessions extends Context.Service<
  Sessions,
  {
    readonly lookup: Rpc.Sessions["Service"]["get"];
    /** Run every alarm that is due; true if there was one. */
    readonly alarms: Effect.Effect<boolean>;
    readonly nextAlarm: Effect.Effect<Option.Option<number>>;
    readonly keys: Effect.Effect<ReadonlyArray<SessionKey>>;
    readonly dump: Effect.Effect<string>;
    /** Drop every runner's connection; they dial again. */
    readonly cut: Effect.Effect<void>;
  }
>()("test/Sessions") {}

/** Arguments and answers cross the Durable Object boundary as structured clones. */
const overRpc = (rpc: Effect.Effect<Rpc.SessionRpc<Rpc.ObjectError>>): Rpc.SessionRpc<Rpc.ObjectError> => {
  const call = <A>(f: (rpc: Rpc.SessionRpc<Rpc.ObjectError>) => Effect.Effect<A, Rpc.ObjectError>) =>
    rpc.pipe(Effect.flatMap(f), Effect.map((answer) => structuredClone(answer)));
  return {
    start: (event, origin) => call((s) => s.start(structuredClone(event), origin)),
    prompt: (event, credentials) => call((s) => s.prompt(structuredClone(event), structuredClone(credentials))),
    stop: (event) => call((s) => s.stop(structuredClone(event))),
    resume: () => call((s) => s.resume()),
    status: () => call((s) => s.status()),
    events: (after, limit) => call((s) => s.events(after, limit)),
    authorize: (token) => call((s) => s.authorize(token)),
    audit: (calls) => call((s) => s.audit(structuredClone(calls))),
    sweep: () => call((s) => s.sweep()),
  };
};

const encodeCommand = Schema.encodeSync(ControlCommand);

export interface SessionsOptions {
  readonly settings: Settings;
  readonly environments: ReadonlyArray<SessionEnvironment>;
}

export const layerSessions = ({
  settings,
  environments,
}: SessionsOptions): Layer.Layer<
  Sessions | ControlConnector | SandboxReady,
  never,
  Tenants | AgentRegistry | McpServerRegistry | HttpClient.HttpClient
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const tenants = yield* Tenants;
      const services = yield* Effect.context<AgentRegistry | McpServerRegistry | HttpClient.HttpClient>();
      const scope = yield* Effect.scope;
      // VMs need the sessions (their control channel) and sessions need the VMs.
      const provider = yield* Deferred.make<SandboxProvider["Service"]>();
      const hosted = yield* Ref.make<ReadonlyMap<SessionKey, Hosted>>(new Map());
      const creating = yield* Semaphore.make(1);

      const host = (key: SessionKey) =>
        Effect.gen(function* () {
          const existing = (yield* Ref.get(hosted)).get(key);
          if (existing !== undefined) return existing;
          const memory = yield* makeMemoryStore;
          const alarm = yield* Ref.make(Option.none<number>());
          const store = SessionStore.of({
            ...memory,
            setAlarm: (at) => Ref.set(alarm, Option.fromNullishOr(at)),
            getAlarm: Ref.get(alarm),
          });
          const sockets = yield* Ref.make<ReadonlyArray<Queue.Queue<string, Done>>>([]);
          const broadcast = (text: string) =>
            Ref.get(sockets).pipe(
              Effect.flatMap(Effect.forEach((socket) => Queue.offer(socket, text))),
              Effect.map((sent) => sent.some((ok) => ok)),
            );
          const channel = Layer.succeed(RunnerChannel, {
            send: ({ seq, command }) => broadcast(JSON.stringify({ ...encodeCommand(command), seq })),
            ack: (seq) => Effect.asVoid(broadcast(JSON.stringify({ _tag: ACK_TAG, ack: seq }))),
            connected: Ref.get(sockets).pipe(Effect.map((open) => open.length > 0)),
            close: () => closeAll(sockets),
          });
          const context = yield* Layer.buildWithScope(
            layerSession({ settings, environments }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(SessionStore, store),
                  channel,
                  Layer.effect(SandboxProvider, Deferred.await(provider)),
                  Layer.succeed(Background, { run: (effect) => Effect.asVoid(Effect.forkIn(effect, scope)) }),
                ),
              ),
              Layer.provide(Layer.succeed(Rpc.Tenants, { get: tenants.lookup })),
              Layer.provide(Layer.succeedContext(services)),
            ),
            scope,
          );
          const made: Hosted = { engine: Context.get(context, SessionEngine), store, sockets };
          yield* Ref.update(hosted, (all) => new Map(all).set(key, made));
          return made;
        }).pipe(Semaphore.withPermit(creating));

      const closeAll = (sockets: Hosted["sockets"]) =>
        Ref.getAndSet(sockets, []).pipe(Effect.flatMap(Effect.forEach((socket) => Queue.end(socket), { discard: true })));

      const connector = ControlConnector.of({
        connect: (url, token) =>
          Effect.gen(function* () {
            const key = Schema.decodeOption(SessionKey)(/\/vm\/([^/]+)\/ws$/.exec(url)?.[1] ?? "");
            if (Option.isNone(key)) return yield* new ControlConnectError({ message: "no such route" });
            const { engine, sockets } = yield* host(key.value);
            const grant = yield* Effect.orDie(engine.authorize(Redacted.value(token)));
            if (grant === null) return yield* new ControlConnectError({ message: "401" });
            yield* closeAll(sockets);
            const frames = yield* Effect.acquireRelease(Queue.unbounded<string, Done>(), (queue) =>
              Ref.update(sockets, (open) => open.filter((socket) => socket !== queue)).pipe(Effect.andThen(Queue.end(queue))),
            );
            yield* Ref.set(sockets, [frames]);
            yield* Effect.orDie(engine.connected);
            return {
              send: (frame) =>
                Effect.gen(function* () {
                  if (!(yield* Ref.get(sockets)).includes(frames)) return false;
                  yield* engine.frame(frame).pipe(Effect.catchCause((cause) => Effect.logError("runner frame failed", cause)));
                  return true;
                }),
              frames: Stream.fromQueue(frames),
            };
          }),
      });

      const due = (key: SessionKey) => host(key).pipe(Effect.flatMap(({ store }) => Effect.orDie(store.getAlarm)));
      const keys = Ref.get(hosted).pipe(Effect.map((all) => [...all.keys()]));

      return Context.make(Sessions, {
        lookup: (key) => sessionCalls(() => overRpc(Effect.map(host(key), ({ engine }) => engineRpc(engine)))),
        alarms: Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const ran = yield* Effect.forEach(yield* keys, (key) =>
            Effect.gen(function* () {
              const at = yield* due(key);
              if (Option.isNone(at) || at.value > now) return false;
              const { engine, store } = yield* host(key);
              // The platform forgets an alarm it fires.
              yield* Effect.orDie(store.setAlarm(null));
              yield* engine.alarm;
              return true;
            }),
          );
          return ran.some((did) => did);
        }),
        nextAlarm: keys.pipe(
          Effect.flatMap(Effect.forEach(due)),
          Effect.map((all) => {
            const at = all.flatMap(Option.toArray);
            return at.length === 0 ? Option.none() : Option.some(Math.min(...at));
          }),
        ),
        keys,
        dump: Ref.get(hosted).pipe(
          Effect.flatMap((all) =>
            Effect.forEach([...all.values()], ({ store }) =>
              Effect.orDie(store.list(DurableStore.storeFamily("", Schema.Unknown))),
            ),
          ),
          Effect.map((all) => JSON.stringify(all)),
        ),
        cut: Ref.get(hosted).pipe(
          Effect.flatMap((all) => Effect.forEach([...all.values()], ({ sockets }) => closeAll(sockets), { discard: true })),
        ),
      }).pipe(
        Context.add(ControlConnector, connector),
        Context.add(SandboxReady, { provide: (value) => Effect.asVoid(Deferred.succeed(provider, value)) }),
      );
    }),
  );

/** Ties the knot between sessions and VMs. */
export class SandboxReady extends Context.Service<
  SandboxReady,
  { readonly provide: (provider: SandboxProvider["Service"]) => Effect.Effect<void> }
>()("test/SandboxReady") {}

export const layerSandboxReady: Layer.Layer<never, never, SandboxReady | SandboxProvider> = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* SandboxReady).provide(yield* SandboxProvider);
  }),
);
