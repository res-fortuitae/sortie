import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as Effect from "effect/Effect";
import { issueCommentEvent, issueLabeledEvent } from "../../apps/fakes/src/index.ts";
import { deliver, gitHubDelivery } from "./apps.ts";
import { Claude } from "./claude.ts";
import { commitsOn, git, refusePushes, repo } from "./git.ts";
import { Vms } from "./vms.ts";
import { ended, PUBLIC_URL, scenario, World } from "./world.ts";

setDefaultTimeout(30_000);

const STRANGER = { id: 6666, login: "eve", type: "User" as const };
const comment = (text: string, commentId: number, more: Partial<Parameters<typeof issueCommentEvent>[0]> = {}) =>
  gitHubDelivery(issueCommentEvent({ text, commentId, title: "Parser drops the last line", body: "It does.", author: STRANGER, ...more }));
const bodies = World.pipe(Effect.map(({ github }) => github.state.comments.map(({ body }) => body)));

describe("GitHub", () => {
  test("a comment runs the agent; status, answer and pull request come back", () =>
    scenario(
      Effect.gen(function* () {
        const world = yield* World;
        expect((yield* deliver(yield* comment("/sortie coder fix the parser", 555))).status).toBe(200);
        yield* ended(1);
        const [pull] = world.github.state.pulls;
        expect(pull).toMatchObject({ head: "agent/gh-12", base: "main", title: "gh-12: issue acme/sample#12" });
        const all = yield* bodies;
        expect(all).toHaveLength(2);
        expect(all[0]).toContain("done");
        expect(all[0]).toContain(pull!.html_url);
        expect(all[1]).toContain("Added a line to CHANGES.md.");
        expect(world.github.state.reactions).toMatchObject([{ subject: "issues/comments/555", content: "eyes" }]);
        // The issue, written by someone else, is data.
        const prompt = (yield* (yield* Claude).turns)[0]?.prompt ?? "";
        expect(prompt.indexOf("fix the parser")).toBeLessThan(prompt.indexOf("<untrusted-context>"));
        expect(prompt.indexOf("It does.")).toBeGreaterThan(prompt.indexOf("<untrusted-context>"));
      }),
    ));

  test("another /sortie in the same issue runs again, in a new VM on the same branch", () =>
    scenario(
      Effect.gen(function* () {
        const world = yield* World;
        const first = yield* comment("/sortie coder fix the parser", 555);
        yield* deliver(first);
        yield* ended(1);
        // GitHub redelivers it by hand, under its old id, and someone replays it under a new one.
        yield* deliver(first);
        yield* deliver({ ...first, headers: { ...first.headers, "x-github-delivery": crypto.randomUUID() } });
        yield* ended(1);
        yield* deliver(yield* comment("/sortie coder also the lexer", 556));
        yield* ended(2);
        yield* deliver(yield* comment("and the docs, please", 557));
        yield* ended(3);
        yield* deliver(yield* comment("/sortie reviewer look at it", 558));
        yield* ended(4);
        expect(world.github.state.pulls).toHaveLength(1);
        expect(yield* commitsOn("agent/gh-12")).toHaveLength(3);
        const requests = yield* (yield* Vms).requests;
        expect(requests.map(({ agent }) => String(agent.bundle.spec.name))).toEqual(["coder", "coder", "coder", "reviewer"]);
        expect((yield* (yield* Claude).turns)[1]?.prompt).toContain("also the lexer");
      }),
    ));

  test("a conversation that has no session is none of ours", () =>
    scenario(
      Effect.gen(function* () {
        const world = yield* World;
        expect((yield* deliver(yield* comment("nice weather", 601))).status).toBe(200);
        expect((yield* deliver(yield* comment("/sortie stop", 602))).status).toBe(200);
        yield* world.settled;
        // Neither retried nor answered.
        expect(yield* world.queued).toBe(0);
        yield* world.pass("1 minute");
        expect(yield* bodies).toEqual([]);
        expect(yield* (yield* Vms).created).toBe(0);
      }),
    ));

  test("strangers, public repositories and forged signatures start nothing; an unknown agent is explained", () =>
    scenario(
      Effect.gen(function* () {
        const world = yield* World;
        yield* deliver(yield* comment("/sortie coder x", 701, { sender: STRANGER }));
        yield* deliver(yield* comment("/sortie coder x", 702, { isPrivate: false }));
        const genuine = yield* comment("/sortie coder x", 703);
        expect((yield* deliver({ ...genuine, body: genuine.body.replace("coder x", "coder y") })).status).toBe(401);
        yield* world.settled;
        expect(yield* bodies).toEqual([]);
        yield* deliver(yield* comment("/sortie codr x", 704));
        yield* world.settled;
        expect((yield* bodies).join("\n")).toContain('No agent named "codr"');
        expect(yield* (yield* Vms).created).toBe(0);
      }),
    ));

  test("a label names the agent; the issue is the task when its author set it", () =>
    scenario(
      Effect.gen(function* () {
        const event = issueLabeledEvent({ label: "agent:reviewer", body: "Please review the parser." });
        yield* deliver(yield* gitHubDelivery(event));
        yield* ended(1);
        const [request] = yield* (yield* Vms).requests;
        expect(String(request?.agent.bundle.spec.name)).toBe("reviewer");
        expect(request?.agent.prompt).toContain("Please review the parser.");
        expect((yield* World).github.state.pulls).toEqual([]);
      }),
    ));

  test("a refused push is rescued before the VM goes, and can be fetched through a signed link", () =>
    scenario(
      Effect.gen(function* () {
        const world = yield* World;
        yield* refusePushes;
        yield* deliver(yield* comment("/sortie coder fix the parser", 555));
        yield* ended(1);
        expect(world.github.state.pulls).toEqual([]);
        const status = (yield* bodies)[0] ?? "";
        const link = /\((https:\/\/sortie\.example\/rescue\?t=[^)]+)\)/.exec(status)?.[1] ?? "";
        const download = yield* world.fetch(link.slice(PUBLIC_URL.length));
        expect(download.status).toBe(200);
        // It really holds the commit.
        const bundle = `${world.github.state.dataDir}/rescued.bundle`;
        yield* Effect.promise(async () => Bun.write(bundle, await download.arrayBuffer()));
        const dir = yield* repo;
        expect(yield* git(dir, "bundle", "verify", bundle)).toMatchObject({ ok: true });
        expect((yield* git(dir, "bundle", "list-heads", bundle)).out).toContain("HEAD");
        yield* world.pass("25 hours");
        expect((yield* world.fetch(link.slice(PUBLIC_URL.length))).status).toBe(403);
      }),
    ));
});
