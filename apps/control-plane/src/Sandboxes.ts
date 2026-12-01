/**
 * Boat sandbox operations, bound per environment snapshot.
 *
 * Bindings are yielded in a construction phase (Worker or Durable Object):
 * `Boat.CreateSandbox(snapshot)` mints the host a scoped Boat API key at
 * deploy (create/read/stop/resume/exec/host, and delete only what it
 * created) and binds the snapshot's name; both are read back at runtime. A
 * Durable Object's bindings live on its Worker, so the Worker (sweeper) and
 * the SessionDO share one key and may delete each other's sandboxes.
 *
 * Boat's states are normalized to the control plane's vocabulary
 * ({@link SandboxState}); a deleted sandbox (404) reads as TERMINATED.
 */
import * as Boat from "@alchemy.run/boat";
import { RUNNER_PORT, runnerEnv, runnerStartCommand } from "@sortie/runner/Sandbox";
import type { EnvironmentSpec } from "@sortie/runner/Environment";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export { RUNNER_PORT };

/** Labels on every session sandbox (alchemy adds `alchemy.stack` / `alchemy.stage` / `alchemy.id`). */
export const LABEL_ENV = "sortie.env";
export const LABEL_SESSION = "sortie.session";

export type SandboxState = "PENDING" | "RUNNING" | "SUSPENDING" | "SUSPENDED" | "TERMINATED" | "FAILED";

/**
 * Boat state → control-plane state. A stopped (`archived`) sandbox keeps
 * its disk and resumes on request, so it maps to SUSPENDED.
 */
export const normalizeState = (state: string): SandboxState => {
  switch (state) {
    case "ready":
    case "idle":
    case "running":
      return "RUNNING";
    case "archiving":
      return "SUSPENDING";
    case "archived":
      return "SUSPENDED";
    case "error":
    case "cancelled":
      return "FAILED";
    default:
      // init, provisioning, provisioned, cloning — and anything new.
      return "PENDING";
  }
};

export interface SandboxItem {
  readonly sandboxId: string;
  readonly state: SandboxState;
  readonly startedAt: number;
}

export interface CreateOptions {
  readonly sessionKey: string;
  /** Boat stops the sandbox after this long (the hard cap). */
  readonly autoStopSeconds: number;
}

type Op<A> = Effect.Effect<A, unknown, RuntimeContext>;

/** What a SessionDO needs to run one session sandbox. */
export interface SessionSandboxOps {
  readonly create: (options: CreateOptions) => Op<{ readonly sandboxId: string }>;
  readonly state: (sandboxId: string) => Op<{ readonly state: SandboxState; readonly reason?: string }>;
  /**
   * Start the runner (background command under tini) and host its port;
   * returns the port's host and Boat's process id of the runner command
   * (its output: `GET /sandboxes/{id}/commands/{processId}`).
   */
  readonly startRunner: (sandboxId: string) => Op<{ readonly endpoint: string; readonly processId: number }>;
  /** Headers that pass Boat's port gate (`_port_auth` cookie). */
  readonly authHeaders: (sandboxId: string) => Op<Record<string, string>>;
  readonly terminate: (sandboxId: string) => Op<void>;
  /** Resume a stopped sandbox, with a new auto-stop. */
  readonly resume: (sandboxId: string, autoStopSeconds: number) => Op<void>;
}

/** What the sweeper needs per environment. */
export interface SweeperSandboxOps {
  readonly list: () => Op<ReadonlyArray<SandboxItem>>;
  readonly terminate: (sandboxId: string) => Op<void>;
}

/** The binding layer both hosts provide. */
export const SandboxBindings = Boat.CreateSandboxHttp;

const portHeaders = (token: Redacted.Redacted<string> | undefined): Record<string, string> =>
  token === undefined ? {} : { cookie: `_port_auth=${Redacted.value(token)}` };

const deleteSandbox = (sandboxes: Boat.SandboxesClient) => (sandboxId: string) =>
  sandboxes.delete(sandboxId).pipe(
    // Another deployment's sandbox (same org, other stage): not ours to delete.
    Effect.catchTag("Forbidden", () => Effect.logInfo(`sandbox ${sandboxId} belongs to another deployment; skipped`)),
  );

export const bindSessionSandboxOps = (spec: EnvironmentSpec) =>
  Effect.gen(function* () {
    const sandboxes = yield* Boat.CreateSandbox(yield* spec.snapshot);
    const ops: SessionSandboxOps = {
      create: ({ sessionKey, autoStopSeconds }) =>
        sandboxes
          .create({
            type: spec.sandboxType,
            // No account secrets in the sandbox: it only ever holds the session token.
            noEnv: true,
            autoStop: Duration.seconds(autoStopSeconds),
            labels: { [LABEL_ENV]: spec.id, [LABEL_SESSION]: sessionKey },
          })
          .pipe(Effect.map((sandbox) => ({ sandboxId: sandbox.sandboxId }))),
      state: (sandboxId) =>
        sandboxes.get(sandboxId).pipe(
          Effect.map((sandbox) => {
            const state = normalizeState(sandbox.state);
            const reason = sandbox.error ?? sandbox.healthReason ?? undefined;
            return reason ? { state, reason } : { state };
          }),
          Effect.catchTag("NotFound", () => Effect.succeed({ state: "TERMINATED" as const })),
        ),
      startRunner: (sandboxId) =>
        Effect.gen(function* () {
          const sandbox = yield* sandboxes.connect(sandboxId);
          const process = yield* sandbox.start(runnerStartCommand(), { env: runnerEnv(RUNNER_PORT) });
          const port = yield* sandbox.getTcpPort(RUNNER_PORT);
          return { endpoint: new URL(port.url).host, processId: process.processId };
        }),
      authHeaders: (sandboxId) =>
        sandboxes.connect(sandboxId).pipe(
          Effect.flatMap((sandbox) => sandbox.getTcpPort(RUNNER_PORT)),
          Effect.map((port) => portHeaders(port.token)),
        ),
      terminate: deleteSandbox(sandboxes),
      resume: (sandboxId, autoStopSeconds) =>
        sandboxes.connect(sandboxId).pipe(
          Effect.flatMap((sandbox) => sandbox.resume({ autoStop: Duration.seconds(Math.max(60, autoStopSeconds)) })),
        ),
    };
    return ops;
  });

export const bindSweeperSandboxOps = (spec: EnvironmentSpec) =>
  Effect.gen(function* () {
    const sandboxes = yield* Boat.CreateSandbox(yield* spec.snapshot);
    const ops: SweeperSandboxOps = {
      list: () =>
        sandboxes.list({ labels: { [LABEL_ENV]: spec.id } }).pipe(
          Effect.map((items) =>
            items.map((item) => ({
              sandboxId: item.id,
              state: normalizeState(item.state),
              // Unknown creation time: never judged an orphan by age.
              startedAt: item.createdAt ? Date.parse(item.createdAt) : Date.now(),
            })),
          ),
        ),
      terminate: deleteSandbox(sandboxes),
    };
    return ops;
  });
