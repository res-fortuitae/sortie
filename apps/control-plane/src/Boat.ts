/**
 * `SandboxProvider` on Boat. One attempt per call: the SDK's own retries are
 * off, the engine's alarm does the waiting.
 */
import * as AlchemyBoat from "@alchemy.run/boat";
import { bindBoat, bindOwnerLabels, type OwnerLabels } from "@alchemy.run/boat/BoatBindings";
import * as BoatApi from "@distilled.cloud/boat-dev/boat";
import * as Retry from "@distilled.cloud/boat-dev/Retry";
import {
  type CreateSandboxError,
  type DeletionStatus,
  RunnerRejected,
  type Sandbox,
  type SandboxDeletion,
  SandboxId,
  SandboxNoCapacity,
  SandboxNotFound,
  SandboxNotReady,
  SandboxProvider,
  SandboxRateLimited,
  SandboxRejected,
  SandboxStartLimited,
  type SandboxState,
  SandboxUnavailable,
  type StartRunner,
  type StartRunnerError,
  StartRequestJson,
  UnknownEnvironment,
} from "@sortie/core";
import type { EnvironmentSpec } from "@sortie/runner/Environment";
import { awaitTooling, RUNNER_PORT, runnerEnv, runnerStartCommand, SORTIE_DIR } from "@sortie/runner/Sandbox";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { bindKeyExpiry } from "./BoatKey.ts";

/** Labels of a session sandbox; alchemy adds `alchemy.stack`, `.stage` and `.id`. */
const LABEL_ENV = "sortie.env";
const LABEL_SESSION = "sortie.session";

export interface BoatPort {
  readonly url: string;
  readonly token: Redacted.Redacted<string> | undefined;
}

export type BoatFailure = AlchemyBoat.BoatError | BoatApi.BoatOpError;

/** The Boat calls the provider makes. */
export interface BoatCalls {
  /** From the environment's snapshot. */
  readonly create: (
    environmentId: string,
    options: AlchemyBoat.CreateSandboxOptions,
  ) => Effect.Effect<BoatApi.Sandbox, BoatFailure>;
  readonly get: (sandboxId: string) => Effect.Effect<BoatApi.Sandbox, BoatFailure>;
  /** Every page. */
  readonly list: (labels: Readonly<Record<string, string>>) => Effect.Effect<ReadonlyArray<BoatApi.Sandbox>, BoatFailure>;
  readonly run: (
    sandboxId: string,
    command: string,
    env: Readonly<Record<string, string>>,
  ) => Effect.Effect<unknown, BoatFailure>;
  readonly port: (sandboxId: string, port: number) => Effect.Effect<BoatPort, BoatFailure>;
  readonly remove: (sandboxId: string) => Effect.Effect<BoatApi.DeletionOperation, BoatFailure>;
  readonly deletion: (operationId: string) => Effect.Effect<BoatApi.DeletionOperation, BoatFailure>;
  /** The labels every sandbox of this stack and stage has. */
  readonly ownLabels: Effect.Effect<Readonly<Record<string, string>>>;
}

// ── mapping ────────────────────────────────────────────────────────────────

/** Session sandboxes keep no disk, so a stopped one is gone. */
export const sandboxState = (state: string): SandboxState => {
  switch (state) {
    case "ready":
    case "idle":
    case "running":
      return "ready";
    case "archiving":
    case "archived":
      return "gone";
    case "error":
    case "cancelled":
      return "failed";
    default:
      return "starting";
  }
};

const toSandbox = (sandbox: BoatApi.Sandbox): Sandbox => {
  const createdAt = sandbox.createdAt ? Date.parse(sandbox.createdAt) : Number.NaN;
  return {
    sandboxId: SandboxId.make(sandbox.id),
    state: sandboxState(sandbox.state),
    environmentId: sandbox.labels?.[LABEL_ENV] ?? null,
    sessionKey: sandbox.labels?.[LABEL_SESSION] ?? null,
    createdAt: Number.isFinite(createdAt) ? createdAt : null,
    reason: sandbox.error ?? sandbox.healthReason ?? null,
  };
};

const messageOf = (error: BoatFailure): string =>
  ("message" in error && typeof error.message === "string" && error.message.length > 0 ? error.message : error._tag).slice(0, 300);

const unavailable = (operation: string) => (error: BoatFailure) =>
  new SandboxUnavailable({ operation, message: messageOf(error) });

const isClientError = (error: BoatFailure): boolean => {
  switch (error._tag) {
    case "BadRequest":
    case "Forbidden":
    case "NotFound":
    case "Unauthorized":
    case "UnprocessableEntity":
    case "InvalidInput":
      return true;
    case "UnknownBoatError":
      return typeof error.status === "number" && error.status >= 400 && error.status < 500 && error.status !== 408;
    default:
      return false;
  }
};

export const toCreateError = (error: BoatFailure): CreateSandboxError => {
  const message = messageOf(error);
  switch (error._tag) {
    case "TooManyRequests":
      return new SandboxRateLimited({
        message,
        retryAfterMs: error.retryAfter === undefined ? null : Duration.toMillis(error.retryAfter),
      });
    case "SandboxStartLimitExceeded":
      return new SandboxStartLimited({ message });
    // Sent with `failFast`.
    case "ServiceUnavailable":
      return new SandboxNoCapacity({ message });
    // Boat's code is lost on typed errors; the text tells a retry in flight from a reused key.
    case "Conflict":
      return /in.?progress/i.test(message)
        ? new SandboxUnavailable({ operation: "create", message })
        : new SandboxRejected({ message });
    default:
      return isClientError(error) ? new SandboxRejected({ message }) : new SandboxUnavailable({ operation: "create", message });
  }
};

const toRunnerError = (sandboxId: string) => (error: BoatFailure): StartRunnerError => {
  const message = messageOf(error);
  switch (error._tag) {
    case "NotFound":
      return new SandboxNotFound({ sandboxId });
    case "SandboxNotRunning":
    case "Conflict":
      return new SandboxNotReady({ sandboxId, message });
    default:
      return isClientError(error)
        ? new SandboxRejected({ message })
        : new SandboxUnavailable({ operation: "startRunner", message });
  }
};

const toDeletionStatus = (operation: BoatApi.DeletionOperation): DeletionStatus =>
  operation.status === "completed" ? "completed" : operation.status === "blocked" ? "blocked" : "pending";

/** Started at most once, and only when it can be: a second attempt while the first boots must not fight over the port. */
export const startCommand = (): string =>
  `${awaitTooling()}; mkdir ${SORTIE_DIR}/.started 2>/dev/null || exit 0; ${runnerStartCommand()}`;

// ── the provider ───────────────────────────────────────────────────────────

export interface BoatProviderOptions {
  readonly calls: BoatCalls;
  /** Machine size per environment id. */
  readonly environments: ReadonlyMap<string, Pick<EnvironmentSpec, "sandboxType">>;
  /** Boat environment that carries the network policy. */
  readonly boatEnvironment: Option.Option<string>;
}

const makeBoatProvider = ({ calls, environments, boatEnvironment }: BoatProviderOptions) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    const startRunner = ({ sandboxId, environmentId, request }: StartRunner) =>
      Effect.gen(function* () {
        if (!environments.has(environmentId)) return yield* new UnknownEnvironment({ environmentId });
        const toError = toRunnerError(sandboxId);
        const notReady = (message: string) => new SandboxNotReady({ sandboxId, message });
        const port = yield* calls.port(sandboxId, RUNNER_PORT).pipe(Effect.mapError(toError));
        const withAuth = (outgoing: HttpClientRequest.HttpClientRequest) =>
          port.token === undefined
            ? outgoing
            : HttpClientRequest.setHeader(outgoing, "cookie", `_port_auth=${Redacted.value(port.token)}`);
        const origin = new URL(port.url).origin;

        const healthy = yield* http.execute(withAuth(HttpClientRequest.get(`${origin}/health`))).pipe(
          Effect.timeout("10 seconds"),
          Effect.map((response) => response.status === 200),
          Effect.orElseSucceed(() => false),
        );
        if (!healthy) {
          yield* calls.run(sandboxId, startCommand(), runnerEnv(RUNNER_PORT)).pipe(Effect.mapError(toError));
          return yield* notReady("the runner is starting");
        }
        const body = yield* Schema.encodeEffect(StartRequestJson)(request).pipe(
          Effect.mapError((error) => new RunnerRejected({ status: 0, message: error.message.slice(0, 300) })),
        );
        const response = yield* http
          .execute(withAuth(HttpClientRequest.post(`${origin}/start`)).pipe(HttpClientRequest.bodyText(body, "application/json")))
          .pipe(
            // Never the error itself: it carries the request, and with it the token.
            Effect.mapError((error) => notReady(`POST /start: ${error.reason._tag}`)),
            Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(notReady("POST /start timed out")) }),
          );
        // 409: an earlier attempt whose answer was lost.
        if (response.status < 300 || response.status === 409) return;
        const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        if (response.status === 400 || response.status === 422) {
          return yield* new RunnerRejected({ status: response.status, message: text.slice(0, 300) });
        }
        return yield* notReady(`POST /start answered ${response.status}`);
      });

    const attempt = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Retry.none);

    return SandboxProvider.of({
      create: (options) =>
        Effect.gen(function* () {
          const environment = environments.get(options.environmentId);
          if (environment === undefined) return yield* new UnknownEnvironment({ environmentId: options.environmentId });
          if (options.boatCredentials === true && Option.isNone(boatEnvironment)) {
            return yield* new SandboxRejected({ message: "Boat authentication requires an explicit BOAT_ENVIRONMENT." });
          }
          const created = yield* attempt(
            calls.create(options.environmentId, {
              idempotencyKey: options.idempotencyKey,
              type: environment.sandboxType,
              // Only explicit Boat-auth agents receive the named environment's model credential.
              noEnv: options.boatCredentials !== true,
              snapshots: false,
              monitoring: false,
              failFast: true,
              autoStop: Duration.seconds(options.autoStopSeconds),
              labels: { [LABEL_ENV]: options.environmentId, [LABEL_SESSION]: options.sessionKey },
              ...(Option.isNone(boatEnvironment) ? {} : { environment: boatEnvironment.value }),
            }),
          ).pipe(Effect.mapError(toCreateError));
          return toSandbox(created);
        }),
      get: (sandboxId) =>
        attempt(calls.get(sandboxId)).pipe(
          Effect.mapError((error) =>
            error._tag === "NotFound" ? new SandboxNotFound({ sandboxId }) : unavailable("get")(error),
          ),
          Effect.map(toSandbox),
        ),
      startRunner: (options) => attempt(startRunner(options)),
      terminate: (sandboxId) =>
        attempt(calls.remove(sandboxId)).pipe(
          Effect.map((operation): SandboxDeletion => ({ sandboxId, operationId: operation.id })),
          Effect.catch((error): Effect.Effect<SandboxDeletion, SandboxRejected | SandboxUnavailable> =>
            error._tag === "NotFound"
              ? Effect.succeed({ sandboxId, operationId: null })
              : Effect.fail(
                  isClientError(error) ? new SandboxRejected({ message: messageOf(error) }) : unavailable("terminate")(error),
                ),
          ),
        ),
      deletionStatus: ({ operationId }) =>
        operationId === null
          ? Effect.succeed("completed" as const)
          : attempt(calls.deletion(operationId)).pipe(
              Effect.map(toDeletionStatus),
              // Not ours to read (undocumented for this key): the sandbox itself is the proof then.
              Effect.catch((error) =>
                error._tag === "Forbidden" || error._tag === "NotFound"
                  ? Effect.succeed("completed" as const)
                  : Effect.fail(unavailable("deletionStatus")(error)),
              ),
            ),
      list: calls.ownLabels.pipe(
        Effect.flatMap((labels) => attempt(calls.list(labels))),
        Effect.mapError(unavailable("list")),
        // Only session sandboxes; snapshot builders share the stack's labels.
        Effect.map((all) => all.filter((sandbox) => sandbox.labels?.[LABEL_SESSION] !== undefined).map(toSandbox)),
      ),
    });
  });

// ── binding (construction phase) ───────────────────────────────────────────

/** What the hosts' Boat key may do; a narrower one than alchemy's default cannot be declared beside it. */
const KEY_ACTIONS = [
  "sandbox.create",
  "sandbox.read",
  "sandbox.update",
  "sandbox.stop",
  "sandbox.resume",
  "sandbox.fork",
  "sandbox.delete-own",
  "exec",
  "file.read",
  "file.write",
  "host",
  // Applying the session environment policy to a saved snapshot requires this, even when tighter.
  "network.write",
  "snapshot.read",
  "snapshot.write",
] as const;

const KEY_ID = "BoatSandboxesKey";

export const SandboxBindings = AlchemyBoat.CreateSandboxHttp;

/** This stack and stage, whichever host (Worker or object) created it. */
export const stageLabels = (labels: OwnerLabels): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(labels).filter(([name]) => name.endsWith(".stack") || name.endsWith(".stage")));

/** Binds the host's Boat key and every environment's snapshot. */
export const bindBoatCalls = (environments: ReadonlyArray<EnvironmentSpec>) =>
  Effect.gen(function* () {
    // Declare the shared key before CreateSandbox: the first declaration owns its scope.
    // The same key creates and deletes session VMs (delete-own is key-specific).
    const auth = yield* bindBoat(KEY_ID, "BOAT_SANDBOXES_KEY", { actions: [...KEY_ACTIONS] });
    const keyExpiresAt = yield* bindKeyExpiry(KEY_ID, { actions: [...KEY_ACTIONS] });
    const clients = new Map<string, AlchemyBoat.SandboxesClient>();
    for (const spec of environments) clients.set(spec.id, yield* AlchemyBoat.CreateSandbox(yield* spec.snapshot));
    const owner = yield* bindOwnerLabels;
    const runtime = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, E> =>
      Effect.provide(effect, RuntimeContext.phantom);
    const any = Effect.suspend(() => {
      const [client] = clients.values();
      return client === undefined ? Effect.die(new Error("no environments are declared")) : Effect.succeed(client);
    });
    const calls: BoatCalls = {
      create: (environmentId, options) => {
        const client = clients.get(environmentId);
        return client === undefined
          ? Effect.die(new Error(`environment ${environmentId} is not bound`))
          : runtime(client.create(options)).pipe(Effect.map((sandbox) => sandbox.info));
      },
      get: (sandboxId) => runtime(Effect.flatMap(any, (client) => client.get(sandboxId))),
      list: (labels) => runtime(Effect.flatMap(any, (client) => client.list({ labels }))),
      run: (sandboxId, command, env) =>
        runtime(
          Effect.flatMap(any, (client) =>
            Effect.flatMap(client.connect(sandboxId), (sandbox) => sandbox.start(command, { env })),
          ),
        ),
      port: (sandboxId, port) =>
        runtime(
          Effect.flatMap(any, (client) =>
            Effect.flatMap(client.connect(sandboxId), (sandbox) => sandbox.getTcpPort(port)),
          ),
        ),
      remove: (sandboxId) =>
        runtime(auth.authorize(BoatApi.deleteSandbox({ sandboxId, xAsciiConfirmDelete: sandboxId }))).pipe(
          Effect.map(({ operation }) => operation),
        ),
      deletion: (operationId) =>
        runtime(auth.authorize(BoatApi.getDeletionOperation({ operationId }))).pipe(
          Effect.map(({ operation }) => operation),
        ),
      ownLabels: runtime(owner).pipe(Effect.map(stageLabels)),
    };
    return { calls, keyExpiresAt };
  });

export const layerBoatProvider = (
  options: BoatProviderOptions,
): Layer.Layer<SandboxProvider, never, HttpClient.HttpClient> => Layer.effect(SandboxProvider, makeBoatProvider(options));
