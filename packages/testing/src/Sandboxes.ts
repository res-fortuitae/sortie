import {
  type CreateSandbox,
  type CreateSandboxError,
  type DeletionStatus,
  type Sandbox,
  type SandboxDeletion,
  SandboxId,
  SandboxNotFound,
  SandboxNotReady,
  SandboxProvider,
  SandboxRejected,
  type SandboxState,
  type SandboxUnavailable,
  type StartRequest,
  type StartRunnerError,
} from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

interface State {
  readonly sandboxes: ReadonlyMap<string, Sandbox>;
  readonly created: ReadonlyMap<string, { readonly options: CreateSandbox; readonly sandboxId: SandboxId }>;
  readonly started: ReadonlyArray<{ readonly sandboxId: SandboxId; readonly request: StartRequest }>;
  readonly deletions: ReadonlyMap<string, DeletionStatus>;
  readonly terminated: ReadonlyArray<SandboxId>;
  readonly createFailures: ReadonlyArray<CreateSandboxError>;
  readonly startFailures: ReadonlyArray<StartRunnerError>;
  readonly terminateFailures: ReadonlyArray<SandboxRejected | SandboxUnavailable>;
  readonly ignoredTerminates: number;
  readonly lostCreates: ReadonlyArray<SandboxUnavailable>;
  readonly initialState: SandboxState;
}

/** Scripts the fake provider and shows what happened to it. */
export class TestSandboxes extends Context.Service<
  TestSandboxes,
  {
    /** State new sandboxes are created in. @default "ready" */
    readonly setInitialState: (state: SandboxState) => Effect.Effect<void>;
    readonly setState: (sandboxId: SandboxId, state: SandboxState, reason?: string) => Effect.Effect<void>;
    /** The next creates fail with these, in order, creating nothing. */
    readonly failCreates: (...errors: ReadonlyArray<CreateSandboxError>) => Effect.Effect<void>;
    /** The next creates succeed but their response is lost. */
    readonly loseCreates: (...errors: ReadonlyArray<SandboxUnavailable>) => Effect.Effect<void>;
    readonly failStarts: (...errors: ReadonlyArray<StartRunnerError>) => Effect.Effect<void>;
    readonly failTerminates: (...errors: ReadonlyArray<SandboxRejected | SandboxUnavailable>) => Effect.Effect<void>;
    /** The next terminates are accepted but delete nothing. */
    readonly ignoreTerminates: (count: number) => Effect.Effect<void>;
    readonly completeDeletions: Effect.Effect<void>;
    readonly started: Effect.Effect<State["started"]>;
    readonly terminated: Effect.Effect<ReadonlyArray<SandboxId>>;
    /** Sandboxes that still exist. */
    readonly live: Effect.Effect<ReadonlyArray<Sandbox>>;
  }
>()("@sortie/testing/TestSandboxes") {}

const sameOptions = (a: CreateSandbox, b: CreateSandbox) =>
  a.sessionKey === b.sessionKey && a.environmentId === b.environmentId && a.autoStopSeconds === b.autoStopSeconds && a.boatCredentials === b.boatCredentials;

/** Take the head of a scripted failure queue. */
const shift = <K extends "createFailures" | "startFailures" | "terminateFailures" | "lostCreates">(
  state: Ref.Ref<State>,
  field: K,
): Effect.Effect<State[K][number] | undefined> =>
  Ref.modify(state, (current): readonly [State[K][number] | undefined, State] => [
    current[field][0],
    { ...current, [field]: current[field].slice(1) },
  ]);

export const layerSandboxProviderTest: Layer.Layer<SandboxProvider | TestSandboxes> = Layer.effectContext(
  Effect.gen(function* () {
    const state = yield* Ref.make<State>({
      sandboxes: new Map(),
      created: new Map(),
      started: [],
      deletions: new Map(),
      terminated: [],
      createFailures: [],
      startFailures: [],
      terminateFailures: [],
      ignoredTerminates: 0,
      lostCreates: [],
      initialState: "ready",
    });

    const find = (sandboxId: SandboxId) =>
      Ref.get(state).pipe(
        Effect.flatMap((current) => {
          const sandbox = current.sandboxes.get(sandboxId);
          return sandbox ? Effect.succeed(sandbox) : Effect.fail(new SandboxNotFound({ sandboxId }));
        }),
      );

    const insert = (options: CreateSandbox, now: number) =>
      Ref.modify(state, (current): readonly [Sandbox | null, State] => {
        const previous = current.created.get(options.idempotencyKey);
        if (previous) {
          const existing = current.sandboxes.get(previous.sandboxId);
          if (!sameOptions(previous.options, options)) return [null, current];
          if (existing) return [existing, current];
        }
        const sandboxId = previous?.sandboxId ?? SandboxId.make(`sbx_${current.created.size + 1}`);
        const sandbox: Sandbox = {
          sandboxId,
          state: previous ? "gone" : current.initialState,
          environmentId: options.environmentId,
          sessionKey: options.sessionKey,
          createdAt: now,
          reason: null,
        };
        // The key of a deleted sandbox keeps naming it; nothing new is made.
        if (previous) return [sandbox, current];
        return [
          sandbox,
          {
            ...current,
            sandboxes: new Map(current.sandboxes).set(sandboxId, sandbox),
            created: new Map(current.created).set(options.idempotencyKey, { options, sandboxId }),
          },
        ];
      });

    const provider = SandboxProvider.of({
      create: (options) =>
        Effect.gen(function* () {
          const failure = yield* shift(state, "createFailures");
          if (failure) return yield* Effect.fail(failure);
          const sandbox = yield* insert(options, yield* Clock.currentTimeMillis);
          if (sandbox === null) return yield* new SandboxRejected({ message: "idempotency key reused" });
          const lost = yield* shift(state, "lostCreates");
          if (lost) return yield* lost;
          return sandbox;
        }),
      get: find,
      startRunner: ({ sandboxId, request }) =>
        Effect.gen(function* () {
          const failure = yield* shift(state, "startFailures");
          if (failure) return yield* Effect.fail(failure);
          const sandbox = yield* find(sandboxId);
          if (sandbox.state === "gone") return yield* new SandboxNotFound({ sandboxId });
          if (sandbox.state !== "ready") {
            return yield* new SandboxNotReady({ sandboxId, message: sandbox.state });
          }
          yield* Ref.update(state, (current) =>
            current.started.some((entry) => entry.sandboxId === sandboxId)
              ? current
              : { ...current, started: [...current.started, { sandboxId, request }] },
          );
        }),
      terminate: (sandboxId) =>
        Effect.gen(function* () {
          const failure = yield* shift(state, "terminateFailures");
          if (failure) return yield* Effect.fail(failure);
          return yield* Ref.modify(state, (current): readonly [SandboxDeletion, State] => {
            const operationId = `del_${sandboxId}`;
            if (!current.sandboxes.has(sandboxId)) return [{ sandboxId, operationId: null }, current];
            const ignored = current.ignoredTerminates > 0;
            const sandboxes = new Map(current.sandboxes);
            if (!ignored) sandboxes.delete(sandboxId);
            return [
              { sandboxId, operationId },
              {
                ...current,
                sandboxes,
                ignoredTerminates: ignored ? current.ignoredTerminates - 1 : 0,
                deletions: new Map(current.deletions).set(operationId, "pending"),
                terminated: [...current.terminated, sandboxId],
              },
            ];
          });
        }),
      deletionStatus: ({ operationId }) =>
        Ref.get(state).pipe(
          Effect.map((current) =>
            operationId === null ? "completed" : (current.deletions.get(operationId) ?? "completed"),
          ),
        ),
      list: Ref.get(state).pipe(Effect.map((current) => Array.from(current.sandboxes.values()))),
    });

    return Context.make(SandboxProvider, provider).pipe(
      Context.add(TestSandboxes, {
        setInitialState: (initialState) => Ref.update(state, (current) => ({ ...current, initialState })),
        setState: (sandboxId, next, reason) =>
          Ref.update(state, (current) => {
            const sandbox = current.sandboxes.get(sandboxId);
            if (!sandbox) return current;
            const changed: Sandbox = { ...sandbox, state: next, reason: reason ?? null };
            return { ...current, sandboxes: new Map(current.sandboxes).set(sandboxId, changed) };
          }),
        failCreates: (...errors) =>
          Ref.update(state, (current) => ({ ...current, createFailures: [...current.createFailures, ...errors] })),
        loseCreates: (...errors) =>
          Ref.update(state, (current) => ({ ...current, lostCreates: [...current.lostCreates, ...errors] })),
        failStarts: (...errors) =>
          Ref.update(state, (current) => ({ ...current, startFailures: [...current.startFailures, ...errors] })),
        failTerminates: (...errors) =>
          Ref.update(state, (current) => ({ ...current, terminateFailures: [...current.terminateFailures, ...errors] })),
        ignoreTerminates: (count) => Ref.update(state, (current) => ({ ...current, ignoredTerminates: count })),
        completeDeletions: Ref.update(state, (current) => ({
          ...current,
          deletions: new Map(Array.from(current.deletions.keys(), (id) => [id, "completed" as const])),
        })),
        started: Ref.get(state).pipe(Effect.map((current) => current.started)),
        terminated: Ref.get(state).pipe(Effect.map((current) => current.terminated)),
        live: Ref.get(state).pipe(Effect.map((current) => Array.from(current.sandboxes.values()))),
      }),
    );
  }),
);
