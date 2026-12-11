import * as BoatApi from "@distilled.cloud/boat-dev/boat";
import * as BoatErrors from "@distilled.cloud/boat-dev/Errors";
import { SandboxId, SandboxProvider, SessionKey } from "@sortie/core";
import { makeStartRequest } from "@sortie/testing";
import { describe, expect, test } from "bun:test";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { type BoatCalls, type BoatFailure, layerBoatProvider, sandboxState, stageLabels, startCommand, toCreateError } from "../src/Boat.ts";

const id = SandboxId.make("sbx_1");
const sandbox = (overrides: Partial<BoatApi.Sandbox> = {}): BoatApi.Sandbox => ({
  id,
  name: "n",
  state: "ready",
  desktopAvailable: false,
  snapshotAvailable: false,
  createdAt: "2026-12-03T00:00:00Z",
  labels: { "sortie.session": "s", "sortie.env": "sample" },
  ...overrides,
});
const operation = (status: BoatApi.DeletionOperationStatus): BoatApi.DeletionOperation => ({
  id: "bdop_1",
  kind: "sandbox",
  targetId: id,
  reason: "explicit",
  status,
  attemptCount: 1,
  requestedAt: "",
  completedAt: null,
});

interface Answer {
  readonly status: number;
  readonly body?: string;
}

const provide = (calls: Partial<BoatCalls>, http: (url: string, body: string) => Answer = () => ({ status: 200 }), boatEnvironment: Option.Option<string> = Option.some("sortie")) => {
  const unused = () => Effect.die(new Error("unused"));
  const seen: Array<{ readonly url: string; readonly cookie: string | undefined }> = [];
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      seen.push({ url: url.href, cookie: request.headers["cookie"] });
      const answer = http(url.href, body);
      return HttpClientResponse.fromWeb(request, new Response(answer.body ?? "", { status: answer.status }));
    }),
  );
  const layer = layerBoatProvider({
    calls: {
      create: unused,
      get: unused,
      list: unused,
      run: unused,
      port: unused,
      remove: unused,
      deletion: unused,
      ownLabels: Effect.succeed({ "alchemy.stack": "Sortie", "alchemy.stage": "dev" }),
      ...calls,
    },
    environments: new Map([["sample", { sandboxType: "small" }]]),
    boatEnvironment,
  }).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client)));
  return {
    seen,
    run: <A, E>(f: (provider: SandboxProvider["Service"]) => Effect.Effect<A, E>) =>
      Effect.runPromise(SandboxProvider.pipe(Effect.flatMap(f), Effect.provide(layer), Effect.provide(TestClock.layer()))),
  };
};

const create = {
  idempotencyKey: "s:1",
  sessionKey: SessionKey.make("s"),
  environmentId: "sample",
  autoStopSeconds: 600,
};

describe("create", () => {
  test("is idempotent, ephemeral and bare", async () => {
    const calls: Array<unknown> = [];
    const boat = provide({ create: (environmentId, options) => Effect.sync(() => (calls.push([environmentId, options]), sandbox())) });
    expect(await boat.run((provider) => provider.create(create))).toMatchObject({ sandboxId: id, state: "ready", sessionKey: "s" });
    expect(calls).toEqual([
      [
        "sample",
        {
          idempotencyKey: "s:1",
          type: "small",
          noEnv: true,
          snapshots: false,
          monitoring: false,
          failFast: true,
          autoStop: Duration.seconds(600),
          labels: { "sortie.env": "sample", "sortie.session": "s" },
          environment: "sortie",
        },
      ],
    ]);
  });

  test("only explicit Boat authentication enables environment credentials", async () => {
    const calls: Array<unknown> = [];
    const boat = provide({ create: (_environmentId, options) => Effect.sync(() => (calls.push(options), sandbox())) });
    await boat.run((provider) => provider.create({ ...create, boatCredentials: true }));
    expect(calls[0]).toMatchObject({ noEnv: false, environment: "sortie", snapshots: false, monitoring: false });
  });

  test("Boat authentication requires an explicit environment", async () => {
    const boat = provide({}, undefined, Option.none());
    const error = await boat.run((provider) => Effect.flip(provider.create({ ...create, boatCredentials: true })));
    expect(error._tag).toBe("SandboxRejected");
  });

  test("of an unknown environment calls nothing", async () => {
    const error = await provide({}).run((provider) => Effect.flip(provider.create({ ...create, environmentId: "x" })));
    expect(error._tag).toBe("UnknownEnvironment");
  });

  test("errors keep what matters for a retry", () => {
    const cases: ReadonlyArray<readonly [BoatFailure, string]> = [
      [new BoatErrors.TooManyRequests({ message: "m", retryAfter: Duration.seconds(7) }), "SandboxRateLimited"],
      [new BoatApi.SandboxStartLimitExceeded({ message: "m" }), "SandboxStartLimited"],
      [new BoatErrors.ServiceUnavailable({ message: "no_ready_machine" }), "SandboxNoCapacity"],
      [new BoatApi.Conflict({ message: "idempotency key is in progress" }), "SandboxUnavailable"],
      [new BoatApi.Conflict({ message: "idempotency key reused" }), "SandboxRejected"],
      [new BoatApi.Forbidden({ message: "plan" }), "SandboxRejected"],
      [new BoatErrors.UnknownBoatError({ message: "pay", status: 402, code: "payment_required", body: {} }), "SandboxRejected"],
      [new BoatErrors.BadGateway({ message: "m" }), "SandboxUnavailable"],
    ];
    expect(cases.map(([error]) => toCreateError(error)._tag)).toEqual(cases.map(([, tag]) => tag as never));
    expect(toCreateError(cases[0]![0])).toMatchObject({ retryAfterMs: 7000 });
  });
});

describe("states", () => {
  test("a stopped sandbox is gone: it has no disk", () => {
    expect(["init", "cloning", "something-new"].map(sandboxState)).toEqual(["starting", "starting", "starting"]);
    expect(["ready", "idle", "running"].map(sandboxState)).toEqual(["ready", "ready", "ready"]);
    expect(["archiving", "archived"].map(sandboxState)).toEqual(["gone", "gone"]);
    expect(["error", "cancelled"].map(sandboxState)).toEqual(["failed", "failed"]);
  });

  test("get tells a missing sandbox from an outage", async () => {
    const missing = provide({ get: () => Effect.fail(new BoatApi.NotFound({ message: "gone" })) });
    expect((await missing.run((provider) => Effect.flip(provider.get(id))))._tag).toBe("SandboxNotFound");
    const down = provide({ get: () => Effect.fail(new BoatErrors.BadGateway({ message: "502" })) });
    expect((await down.run((provider) => Effect.flip(provider.get(id))))._tag).toBe("SandboxUnavailable");
  });

  test("list asks for this stage only and skips what is not a session", async () => {
    const asked: Array<unknown> = [];
    const boat = provide({
      list: (labels) => Effect.sync(() => (asked.push(labels), [sandbox(), sandbox({ id: "builder", labels: {} })])),
    });
    expect((await boat.run((provider) => provider.list)).map((item) => String(item.sandboxId))).toEqual(["sbx_1"]);
    expect(asked).toEqual([{ "alchemy.stack": "Sortie", "alchemy.stage": "dev" }]);
    expect(stageLabels({ "alchemy.stack": "a", "alchemy.stage": "b", "alchemy.id": "Worker" })).toEqual({
      "alchemy.stack": "a",
      "alchemy.stage": "b",
    });
  });
});

describe("startRunner", () => {
  const request = makeStartRequest();
  const start = { sandboxId: id, environmentId: "sample", request };
  const port = () => Effect.succeed({ url: "https://8080-x.boat.test/?_token=t", token: Redacted.make("port-token") });

  test("starts the process and reports not ready until it answers", async () => {
    const commands: string[] = [];
    const boat = provide(
      { port, run: (_, command) => Effect.sync(() => void commands.push(command)) },
      () => ({ status: 502 }),
    );
    expect((await boat.run((provider) => Effect.flip(provider.startRunner(start))))._tag).toBe("SandboxNotReady");
    expect(commands).toEqual([startCommand()]);
    expect(commands[0]).toContain("|| exit 0");
  });

  test("hands over the request once; a lost answer's repeat succeeds", async () => {
    for (const status of [202, 409]) {
      let body = "";
      const boat = provide({ port }, (url, sent) => {
        if (url.endsWith("/health")) return { status: 200 };
        body = sent;
        return { status };
      });
      await boat.run((provider) => provider.startRunner(start));
      expect(JSON.parse(body).agent.auth).toEqual({ _tag: "oauth", token: "oauth-token" });
      expect(boat.seen.map((entry) => entry.cookie)).toEqual(["_port_auth=port-token", "_port_auth=port-token"]);
      expect(boat.seen.map((entry) => entry.url)).toEqual(["https://8080-x.boat.test/health", "https://8080-x.boat.test/start"]);
    }
  });

  test("a refused request is final, anything else is not", async () => {
    const attempt = (status: number) =>
      provide({ port }, (url) => ({ status: url.endsWith("/health") ? 200 : status, body: "why" })).run((provider) =>
        Effect.flip(provider.startRunner(start)),
      );
    expect(await attempt(400)).toMatchObject({ _tag: "RunnerRejected", message: "why" });
    expect((await attempt(503))._tag).toBe("SandboxNotReady");
  });

  test("a sandbox that is not running yet, or is gone", async () => {
    const attempt = (error: BoatFailure) =>
      provide({ port: () => Effect.fail(error) }).run((provider) => Effect.flip(provider.startRunner(start)));
    expect((await attempt(new BoatApi.SandboxNotRunning({ message: "m" })))._tag).toBe("SandboxNotReady");
    expect((await attempt(new BoatApi.NotFound({ message: "m" })))._tag).toBe("SandboxNotFound");
  });
});

describe("deletion", () => {
  test("keeps the operation; deleting what is gone succeeds", async () => {
    const boat = provide({ remove: () => Effect.succeed(operation("pending")) });
    expect(await boat.run((provider) => provider.terminate(id))).toEqual({ sandboxId: id, operationId: "bdop_1" });
    const gone = provide({ remove: () => Effect.fail(new BoatApi.NotFound({ message: "" })) });
    expect(await gone.run((provider) => provider.terminate(id))).toEqual({ sandboxId: id, operationId: null });
    const foreign = provide({ remove: () => Effect.fail(new BoatApi.Forbidden({ message: "not yours" })) });
    expect((await foreign.run((provider) => Effect.flip(provider.terminate(id))))._tag).toBe("SandboxRejected");
  });

  test("status: what may not be read is left to the sandbox's own absence", async () => {
    const status = (deletion: BoatCalls["deletion"]) =>
      provide({ deletion }).run((provider) => provider.deletionStatus({ sandboxId: id, operationId: "bdop_1" }));
    expect(await status(() => Effect.succeed(operation("processing")))).toBe("pending");
    expect(await status(() => Effect.succeed(operation("blocked")))).toBe("blocked");
    expect(await status(() => Effect.succeed(operation("completed")))).toBe("completed");
    expect(await status(() => Effect.fail(new BoatApi.Forbidden({ message: "" })))).toBe("completed");
  });
});
