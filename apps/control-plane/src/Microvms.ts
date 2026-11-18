/**
 * MicroVM control-plane operations, bound per environment image.
 *
 * Bindings are yielded in a construction phase (Worker or Durable Object):
 * Alchemy grants the host the IAM statements at deploy and resolves the
 * image ARN + credentials at runtime. Under `alchemy dev` these calls go to
 * the Floci emulator.
 */
import * as AWS from "@alchemy.run/aws";
import type { EnvironmentSpec } from "@sortie/runner/Environment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** The port the runner's HTTP server listens on inside the VM. */
export const RUNNER_PORT = 8080;

export interface LaunchedVm {
  readonly microvmId: string;
  readonly endpoint: string;
}

export interface VmItem {
  readonly microvmId: string;
  readonly state: string;
  readonly startedAt: number;
}

/** What a SessionDO needs to run one session VM. */
export interface SessionVmOps {
  readonly run: (request: AWS.Lambda.RunMicrovmRequest) => Effect.Effect<LaunchedVm, unknown>;
  readonly state: (microvmId: string) => Effect.Effect<{ readonly state: string; readonly reason?: string }, unknown>;
  /** Mint a data-plane token; returns the request headers to send. */
  readonly authHeaders: (microvmId: string, minutes: number) => Effect.Effect<Record<string, string>, unknown>;
  readonly terminate: (microvmId: string) => Effect.Effect<void, unknown>;
  /** Resume a SUSPENDED VM (AWS auto-resume reacts only to inbound requests). */
  readonly resume: (microvmId: string) => Effect.Effect<void, unknown>;
}

/** What the sweeper needs per environment. */
export interface SweeperVmOps {
  readonly list: () => Effect.Effect<ReadonlyArray<VmItem>, unknown>;
  readonly terminate: (microvmId: string) => Effect.Effect<void, unknown>;
}

export const SessionVmBindings = Layer.mergeAll(
  AWS.Lambda.RunMicrovmHttp,
  AWS.Lambda.GetMicrovmHttp,
  AWS.Lambda.CreateAuthTokenHttp,
  AWS.Lambda.TerminateMicrovmHttp,
  AWS.Lambda.ResumeMicrovmHttp,
);

export const SweeperVmBindings = Layer.mergeAll(AWS.Lambda.ListMicrovmsHttp, AWS.Lambda.TerminateMicrovmHttp);

export const bindSessionVmOps = (spec: EnvironmentSpec) =>
  Effect.gen(function* () {
    const run = yield* AWS.Lambda.RunMicrovm(spec.image);
    const get = yield* AWS.Lambda.GetMicrovm(spec.image);
    const createAuthToken = yield* AWS.Lambda.CreateAuthToken(spec.image);
    const terminate = yield* AWS.Lambda.TerminateMicrovm(spec.image);
    const resume = yield* AWS.Lambda.ResumeMicrovm(spec.image);
    const ops: SessionVmOps = {
      run: (request) => run(request).pipe(Effect.map((vm) => ({ microvmId: vm.microvmId, endpoint: vm.endpoint }))),
      state: (microvmId) =>
        get({ microvmIdentifier: microvmId }).pipe(
          Effect.map((vm) => (vm.stateReason ? { state: vm.state, reason: vm.stateReason } : { state: vm.state })),
        ),
      authHeaders: (microvmId, minutes) =>
        createAuthToken({
          microvmIdentifier: microvmId,
          expirationInMinutes: minutes,
          allowedPorts: [{ port: RUNNER_PORT }],
        }).pipe(Effect.map(({ authToken }) => AWS.Lambda.microvmAuthHeaders(authToken))),
      terminate: (microvmId) => terminate({ microvmIdentifier: microvmId }).pipe(Effect.asVoid),
      resume: (microvmId) => resume({ microvmIdentifier: microvmId }).pipe(Effect.asVoid),
    };
    return ops;
  });

export const bindSweeperVmOps = (spec: EnvironmentSpec) =>
  Effect.gen(function* () {
    const list = yield* AWS.Lambda.ListMicrovms(spec.image);
    const terminate = yield* AWS.Lambda.TerminateMicrovm(spec.image);
    const listAll = Effect.gen(function* () {
      const items: VmItem[] = [];
      let nextToken: string | undefined;
      for (let page = 0; page < 50; page++) {
        const response = yield* list(nextToken ? { nextToken } : {});
        for (const item of response.items) {
          items.push({ microvmId: item.microvmId, state: item.state, startedAt: new Date(item.startedAt).getTime() });
        }
        nextToken = response.nextToken;
        if (!nextToken) break;
      }
      return items as ReadonlyArray<VmItem>;
    });
    const ops: SweeperVmOps = {
      list: () => listAll,
      terminate: (microvmId) => terminate({ microvmIdentifier: microvmId }).pipe(Effect.asVoid),
    };
    return ops;
  });
