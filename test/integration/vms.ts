/** VMs in memory: each runs the real runner, over a directory of its own. */
import { NodeServices } from "@effect/platform-node";
import {
  RunnerRejected,
  type Sandbox,
  SandboxId,
  SandboxNotFound,
  SandboxProvider,
  StartRequestJson,
} from "@sortie/core";
import { layerAgentPlugin } from "@sortie/runner/AgentPlugin";
import { layerClaudeRunner } from "@sortie/runner/ClaudeRunner";
import type { ClaudeSdk } from "@sortie/runner/ClaudeSdk";
import { ControlConnector } from "@sortie/runner/ControlConnector";
import { Host } from "@sortie/runner/Host";
import { Isolation } from "@sortie/runner/Isolation";
import { layerProcesses, Processes } from "@sortie/runner/Processes";
import { handleRequest } from "@sortie/runner/Server";
import { layerSessionHost, layerSessionLauncher } from "@sortie/runner/SessionHost";
import type { StartRequest } from "@sortie/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as ServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { isolatedGitEnv } from "../../apps/fakes/src/index.ts";
import { Working } from "./working.ts";

interface Vm {
  readonly sandbox: Sandbox;
  readonly scope: Scope.Closeable;
  readonly dir: string;
  readonly request: StartRequest | null;
}

export class Vms extends Context.Service<
  Vms,
  {
    readonly live: Effect.Effect<ReadonlyArray<Sandbox>>;
    readonly created: Effect.Effect<number>;
    /** Every start request ever handed to a runner. */
    readonly requests: Effect.Effect<ReadonlyArray<StartRequest>>;
  }
>()("test/Vms") {}

const hostOf = (dir: string) =>
  Layer.succeed(Host, {
    env: { PATH: isolatedGitEnv()["PATH"] ?? "", HOME: dir },
    pluginsDir: `${dir}/plugins`,
    claudeConfigDir: `${dir}/claude`,
    claudeExecutable: Option.none(),
  });

const layerCountedProcesses = Layer.effect(
  Processes,
  Effect.gen(function* () {
    const { during } = yield* Working;
    const { run } = yield* Processes;
    return Processes.of({ run: (command, args, options) => during(run(command, args, options)) });
  }),
).pipe(Layer.provide(layerProcesses));

export const layerVms = (root: string): Layer.Layer<Vms | SandboxProvider, never, ClaudeSdk | ControlConnector | Working> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const context = yield* Effect.context<ClaudeSdk | ControlConnector | Working>();
      const vms = yield* Ref.make<ReadonlyMap<string, Vm>>(new Map());
      const keys = yield* Ref.make<ReadonlyMap<string, SandboxId>>(new Map());
      const requests = yield* Ref.make<ReadonlyArray<StartRequest>>([]);
      const find = (sandboxId: string) =>
        Ref.get(vms).pipe(
          Effect.flatMap((all) =>
            Effect.fromNullishOr(all.get(sandboxId)).pipe(Effect.mapError(() => new SandboxNotFound({ sandboxId }))),
          ),
        );

      /** Boot the runner's own HTTP server layers, without a socket. */
      const boot = (vm: Vm) =>
        Layer.buildWithScope(
          layerSessionHost.pipe(
            Layer.provide(layerSessionLauncher),
            Layer.provide(Layer.mergeAll(layerClaudeRunner, Layer.succeed(Isolation, { check: Effect.void }))),
            Layer.provide(Layer.mergeAll(layerAgentPlugin, layerCountedProcesses)),
            Layer.provide(hostOf(vm.dir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
            Layer.provide(Layer.succeedContext(context)),
          ),
          vm.scope,
        );

      const provider = SandboxProvider.of({
        create: ({ idempotencyKey, sessionKey, environmentId }) =>
          Effect.gen(function* () {
            const existing = (yield* Ref.get(keys)).get(idempotencyKey);
            if (existing !== undefined) return yield* Effect.orDie(Effect.map(find(existing), ({ sandbox }) => sandbox));
            const now = yield* Clock.currentTimeMillis;
            const { size } = yield* Ref.updateAndGet(keys, (all) =>
              new Map(all).set(idempotencyKey, SandboxId.make(`sbx_${all.size + 1}`)),
            );
            const sandboxId = SandboxId.make(`sbx_${size}`);
            const sandbox: Sandbox = { sandboxId, state: "ready", environmentId, sessionKey, createdAt: now, reason: null };
            const scope = yield* Scope.make();
            yield* Ref.update(vms, (all) => new Map(all).set(sandboxId, { sandbox, scope, dir: `${root}/${sandboxId}`, request: null }));
            return sandbox;
          }),
        get: (sandboxId) => Effect.map(find(sandboxId), ({ sandbox }) => sandbox),
        startRunner: ({ sandboxId, request }) =>
          Effect.gen(function* () {
            const vm = yield* find(sandboxId);
            if (vm.request !== null) return;
            yield* Ref.update(vms, (all) => new Map(all).set(sandboxId, { ...vm, request }));
            yield* Ref.update(requests, (all) => [...all, request]);
            const services = yield* boot(vm);
            // The VM's own disk; everything else as it goes over the wire.
            const body = yield* Effect.orDie(
              Schema.encodeEffect(StartRequestJson)({ ...request, repo: { ...request.repo, workdir: `${vm.dir}/workspace` } }),
            );
            const response = yield* handleRequest.pipe(
              Effect.provideService(
                HttpServerRequest,
                ServerRequest.fromWeb(
                  new Request("http://runner/start", { method: "POST", body, headers: { "content-type": "application/json" } }),
                ),
              ),
              Effect.provide(services),
            );
            if (response.status !== 202) {
              return yield* new RunnerRejected({ status: response.status, message: String(HttpServerResponse.toWeb(response).status) });
            }
          }),
        terminate: (sandboxId) =>
          Effect.gen(function* () {
            const vm = (yield* Ref.get(vms)).get(sandboxId);
            if (vm === undefined) return { sandboxId, operationId: null };
            yield* Ref.update(vms, (all) => new Map([...all].filter(([id]) => id !== sandboxId)));
            // Gone at once; nothing waits for the runner's own goodbye.
            yield* Effect.forkDetach(Scope.close(vm.scope, Exit.void));
            return { sandboxId, operationId: `del_${sandboxId}` };
          }),
        deletionStatus: () => Effect.succeed("completed"),
        list: Ref.get(vms).pipe(Effect.map((all) => [...all.values()].map(({ sandbox }) => sandbox))),
      });

      return Context.make(SandboxProvider, provider).pipe(
        Context.add(Vms, {
          live: provider.list.pipe(Effect.orDie),
          created: Ref.get(keys).pipe(Effect.map(({ size }) => size)),
          requests: Ref.get(requests),
        }),
      );
    }),
  );
