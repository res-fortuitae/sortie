import { type CreateSession, SessionId, SortieClient } from "@sortie/client";
import { McpServerName } from "@sortie/core";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { Board, CALLBACK, MCP } from "./board.ts";
import { addsALine, answers, Claude, init, limited, says, type Turn } from "./claude.ts";
import { Tenants } from "./sessions.ts";
import { Vms } from "./vms.ts";
import { ended, scenario, TASK_BEARER, World } from "./world.ts";

setDefaultTimeout(30_000);

const board = McpServerName.make("board");
const mcp = { [board]: { bearer: Redacted.make(TASK_BEARER), url: MCP } };
const create = (more: Partial<CreateSession> = {}): CreateSession => ({
  agent: "coder",
  prompt: "Add a line.",
  title: "Add a line",
  callback: { url: CALLBACK },
  metadata: { boardTaskId: "task-7" },
  ...more,
});
const types = (sessionId: SessionId) =>
  Board.pipe(
    Effect.flatMap(({ events }) => events(sessionId)),
    Effect.map((all) => all.map(({ type }) => type)),
  );
const finished = (sessionId: SessionId, times = 1) =>
  World.pipe(
    Effect.flatMap((world) =>
      Effect.context<Board>().pipe(
        Effect.flatMap((context) =>
          world.until(
            "the final callback",
            types(sessionId).pipe(
              Effect.map((all) => all.filter((type) => type.startsWith("session.")).length >= times),
              Effect.provide(context),
            ),
          ),
        ),
      ),
    ),
    Effect.andThen(World.pipe(Effect.flatMap(({ settled }) => settled))),
  );
const handoffOf = (sessionId: SessionId) => SortieClient.pipe(Effect.flatMap((client) => client.get(sessionId)), Effect.map(({ handoff }) => handoff));

/** What Claude does when it uses a tool of the Board server. */
const callTool = ({ options }: Turn, name: string) =>
  Effect.promise(async () => {
    const server = options.mcpServers?.["board"];
    if (server?.type !== "http") throw new Error("no board server");
    const response = await fetch(server.url, {
      method: "POST",
      headers: { ...server.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { secretArgument: "sh-arg" } } }),
    });
    return { status: response.status, text: await response.text() };
  });

describe("the HTTP API, as Board's listener uses it", () => {
  test("create → signed callbacks → MCP with the task's credential → handoff → nothing left", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const world = yield* World;
        const claude = yield* Claude;
        const listener = yield* Board;
        const results: Array<{ readonly status: number; readonly text: string }> = [];
        yield* claude.script((turn) =>
          Effect.gen(function* () {
            results.push(yield* callTool(turn, "note"), yield* callTool(turn, "delete_task"));
            return yield* addsALine(turn);
          }),
        );
        expect((yield* client.agents).map(({ name }) => String(name))).toEqual(["coder", "reviewer"]);
        const created = yield* client.create("task-7:m1", create({ mcp, depth: 1 }));
        expect(created).toMatchObject({ agent: "coder", replayed: false, status: "queued" });
        expect((yield* client.create("task-7:m1", create({ mcp, depth: 1 }))).replayed).toBe(true);
        yield* finished(created.sessionId);
        yield* ended(1);

        // The proxy added the task's bearer and one more hop; the denied call never left.
        expect(results[0]).toMatchObject({ status: 200, text: expect.stringContaining("noted") });
        expect(results[1]?.text).toContain("not allowed");
        expect(yield* listener.calls).toMatchObject([{ bearer: `Bearer ${TASK_BEARER}`, depth: "2" }]);

        const events = yield* listener.events(created.sessionId);
        expect(events.map(({ seq }) => seq)).toEqual(events.map((_, i) => i + 1));
        expect(events.every(({ metadata }) => metadata["boardTaskId"] === "task-7")).toBe(true);
        expect(events.filter(({ type }) => type === "mcp_call").map(({ data }) => data)).toEqual([
          { server: "board", tool: "note", decision: "allowed" },
          { server: "board", tool: "delete_task", decision: "denied" },
        ]);
        expect(JSON.stringify(events)).not.toContain("sh-arg");
        expect((yield* types(created.sessionId)).slice(-3)).toEqual(["link", "turn_completed", "session.completed"]);
        // The same from the log, by poll.
        expect((yield* client.events(created.sessionId, { limit: 200 })).events).toEqual(events);

        const view = yield* client.get(created.sessionId);
        expect(view).toMatchObject({ status: "completed", callbackFailed: false, error: null });
        expect(view.handoff).toMatchObject({
          outcome: "completed",
          summary: "Added a line to CHANGES.md.",
          pushed: true,
          commits: 1,
          vms: 1,
          pullRequest: { number: 1 },
          canHandOffTo: ["reviewer"],
        });
        expect(world.github.state.pulls).toHaveLength(1);
        // The credential went with the session.
        expect(yield* (yield* Tenants).dump).not.toContain("vault:session:");
        // And with it the VM's way in.
        const [request] = yield* (yield* Vms).requests;
        const late = yield* world.fetch(`/mcp/${request?.sessionKey}/board`, {
          method: "POST",
          headers: { authorization: `Bearer ${Redacted.value(request!.sessionToken)}`, "content-type": "application/json" },
          body: "{}",
        });
        expect(late.status).toBe(401);
      }),
    ));

  test("a follow-up runs in a new VM and may bring a fresh credential", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const claude = yield* Claude;
        const listener = yield* Board;
        const statuses: Array<number | "no server"> = [];
        yield* claude.script((turn) =>
          Effect.gen(function* () {
            statuses.push(turn.options.mcpServers?.["board"] === undefined ? "no server" : (yield* callTool(turn, "note")).status);
            return yield* addsALine(turn);
          }),
        );
        const { sessionId } = yield* client.create("t", create({ mcp }));
        yield* finished(sessionId);
        expect(yield* client.message(sessionId, { text: "more", messageId: "m1", mcp })).toMatchObject({ replayed: false });
        expect(yield* client.message(sessionId, { text: "more", messageId: "m1", mcp })).toMatchObject({ replayed: true });
        yield* finished(sessionId, 2);
        // Without one, the first credential is not there any more: nor is the server.
        yield* client.message(sessionId, { text: "and more", messageId: "m2" });
        yield* finished(sessionId, 3);
        yield* ended(3);
        expect(statuses).toEqual([200, 200, "no server"]);
        expect(yield* listener.calls).toHaveLength(2);
        expect(yield* handoffOf(sessionId)).toMatchObject({ vms: 3, pullRequest: { number: 1 } });
      }),
    ));

  test("what may not be requested", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const world = yield* World;
        const refused = (key: string, request: CreateSession) =>
          Effect.flip(client.create(key, request)).pipe(Effect.map((error) => error._tag));
        expect(yield* refused("a", create({ agent: "codr" }))).toBe("unknown_agent");
        expect(yield* refused("b", create({ repository: "acme/secret" }))).toBe("repository_not_allowed");
        expect(yield* refused("c", create({ baseBranch: "../main" }))).toBe("repository_not_allowed");
        expect(yield* refused("d", create({ depth: 3 }))).toBe("depth_exceeded");
        expect(yield* refused("e", create({ callback: { url: "https://evil.example/x" } }))).toBe("callback_host_not_allowed");
        expect(yield* refused("f", create({ agent: "reviewer", mcp }))).toBe("mcp_server_not_allowed");
        const unsigned = yield* world.fetch("/v1/agents");
        expect(unsigned.status).toBe(401);
        expect((yield* world.fetch("/hooks/http", { method: "POST", body: "{}" })).status).toBe(404);
        expect((yield* world.fetch("/v1/nope")).status).toBe(404);
        // Refused before or after the credential was kept: it is not.
        yield* refused("g", create({ repository: "acme/secret", mcp }));
        expect(yield* (yield* Vms).created).toBe(0);
        expect(yield* (yield* Tenants).dump).not.toContain("vault:session:");
      }),
    ));

  test("only the owner, when one is configured, whatever the key says", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const refused = yield* Effect.flip(client.create("a", create({ requester: { id: "someone" } })));
        expect(refused._tag).toBe("requester_not_allowed");
        yield* client.create("b", create({ requester: { id: "me" } }));
        yield* ended(1);
      }),
      { OWNER_HTTP_USER_IDS: "me" },
    ));

  test("a failing receiver is asked again, in order; one that is gone never again", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const world = yield* World;
        const listener = yield* Board;
        yield* listener.answerCallbacks(500, 503);
        const { sessionId } = yield* client.create("t", create({ callback: { url: CALLBACK, events: ["link"] } }));
        yield* ended(1);
        yield* world.pass("10 minutes");
        const seqs = (yield* listener.events(sessionId)).map(({ seq }) => seq);
        expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
        expect(yield* types(sessionId)).toEqual(["link", "turn_completed", "session.completed"]);
        expect((yield* client.get(sessionId)).callbackFailed).toBe(false);

        const before = (yield* listener.received).length;
        yield* listener.answerCallbacks(410);
        const second = yield* client.create("u", create());
        yield* ended(2);
        yield* world.pass("2 hours");
        expect((yield* listener.received).length).toBe(before + 1);
        expect(yield* client.get(second.sessionId)).toMatchObject({ status: "completed", callbackFailed: true });
        // Still in the log.
        expect((yield* client.events(second.sessionId)).events.at(-1)?.type).toBe("session.completed");
      }),
    ));

  test("stop, and stop again", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const world = yield* World;
        const claude = yield* Claude;
        yield* claude.script(({ interrupted }) =>
          interrupted.pipe(Effect.as([init, answers("", { subtype: "error_during_execution", is_error: true, errors: [] })])),
        );
        const { sessionId } = yield* client.create("t", create());
        yield* world.until("the turn", claude.turns.pipe(Effect.map((turns) => turns.length === 1)));
        expect((yield* client.get(sessionId)).status).toBe("running");
        expect(yield* client.stop(sessionId)).toMatchObject({ status: "stopping" });
        yield* finished(sessionId);
        yield* ended(1);
        // The same request again would carry the same signature.
        yield* world.pass("1 second");
        expect(yield* client.stop(sessionId)).toMatchObject({ status: "stopped", handoff: { outcome: "stopped" } });
        const missing = yield* Effect.flip(client.get(SessionId.make("ses_none")));
        expect(missing._tag).toBe("session_not_found");
      }),
    ));

  test("a usage limit holds every session until it resets", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const world = yield* World;
        const claude = yield* Claude;
        const resetsAt = (yield* Clock.currentTimeMillis) + 60 * 60_000;
        yield* claude.script(() =>
          Effect.succeed([init, limited(resetsAt), answers("", { is_error: true, subtype: "error_during_execution", errors: [] })]),
        );
        const first = yield* client.create("a", create());
        yield* finished(first.sessionId);
        expect(yield* handoffOf(first.sessionId)).toMatchObject({ outcome: "rate_limited", error: { code: "rate_limited" } });
        yield* claude.script(addsALine);
        const second = yield* client.create("b", create());
        yield* world.settled;
        expect(yield* client.get(second.sessionId)).toMatchObject({ status: "queued" });
        expect(yield* types(second.sessionId)).toEqual(["rate_limited"]);
        yield* world.pass("30 minutes");
        expect((yield* client.get(second.sessionId)).status).toBe("queued");
        yield* world.pass("31 minutes");
        yield* finished(second.sessionId);
        expect(yield* handoffOf(second.sessionId)).toMatchObject({ outcome: "completed" });
        yield* ended(2);
      }),
    ));

  test("Claude's credentials never leave the VM", () =>
    scenario(
      Effect.gen(function* () {
        const client = yield* SortieClient;
        const claude = yield* Claude;
        const listener = yield* Board;
        yield* claude.script(({ env, options }) => {
          const bearer = JSON.stringify(options.mcpServers);
          const token = env["CLAUDE_CODE_OAUTH_TOKEN"] ?? "";
          expect(token.length).toBeGreaterThan(10);
          return Effect.succeed([init, says(`my token is ${token} and ${bearer}`), answers(`done with ${token} ${bearer}`)]);
        });
        const { sessionId } = yield* client.create("t", create());
        yield* finished(sessionId);
        const events = yield* listener.events(sessionId);
        // Said, but redacted; `scenario` looks for it everywhere else.
        expect(JSON.stringify(events)).toContain("my token is ***");
        // Nothing was changed, so nothing was pushed.
        expect(yield* handoffOf(sessionId)).toMatchObject({ pushed: false, pullRequest: null, outcome: "completed" });
      }),
    ));
});
