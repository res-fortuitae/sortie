import { layerMcpServers, McpServerName } from "@sortie/core";
import { GitHubApp } from "@sortie/github";
import { answer, webRequest } from "@sortie/testing";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { githubOperation, handleGitHubMcp } from "../src/GitHubMcp.ts";
import { layerSessionsOf, grant } from "./Harness.ts";

const github = McpServerName.make("github");
const invoke = async (message: unknown, options: { bearer?: string; allow?: string[]; live?: boolean; granted?: boolean } = {}) => {
  const calls: unknown[] = [];
  const audits: unknown[] = [];
  const app = Layer.mock(GitHubApp, {
    settings: { apiUrl: "https://api.github.test" } as GitHubApp["Service"]["settings"],
    token: (scope) => { calls.push(scope); return Effect.succeed({ token: "private-token", expiresAt: 10000 }); },
    transport: {
      call: () => Effect.die("unused"),
      send: (name, request) => { calls.push({ name, url: request.url, headers: request.headers, body: request.body }); return Effect.succeed('{"number":12}'); },
    },
  });
  const sessions = layerSessionsOf(() => ({
    authorize: (token) => Effect.succeed(token === "good" && options.live !== false
      ? { ...grant, mcp: options.granted === false ? {} : { [github]: options.allow ? { allow: options.allow } : {} } } : null),
    audit: (entries) => Effect.sync(() => { audits.push(...entries); }),
  }));
  const result = await Effect.runPromise(answer(handleGitHubMcp(webRequest("POST", "https://sortie.test/mcp/s1/github", {
    headers: { authorization: `Bearer ${options.bearer ?? "good"}`, "content-type": "application/json" }, body: JSON.stringify(message),
  }))).pipe(Effect.provide(Layer.mergeAll(app, sessions, layerMcpServers([{ name: github, description: "GitHub", auth: { _tag: "None" }, denyTools: [] }])))));
  return { ...result, calls, audits };
};
const call = (name: string, args = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

test("wrong/expired bearers and absent server grants cannot reach GitHub", async () => {
  for (const options of [{ bearer: "wrong" }, { live: false }, { granted: false }]) {
    const result = await invoke(call("get_issue", { number: 1 }), options);
    expect(result.status).toBe(options.granted === false ? 403 : 401);
    expect(result.calls).toEqual([]);
  }
});
test("reviewer sees and can call only its granted reads; denied writes are audited", async () => {
  const options = { allow: ["get_issue"] };
  const list = await invoke({ jsonrpc: "2.0", id: 1, method: "tools/list" }, options);
  expect(JSON.parse(list.text).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["get_issue"]);
  const denied = await invoke(call("create_issue", { title: "no" }), options);
  expect(JSON.parse(denied.text).error.message).toBe("tool not granted");
  expect(denied.calls).toEqual([]);
  expect(denied.audits).toMatchObject([{ tool: "create_issue", decision: "denied" }]);
});
test("a read uses only the session repository and a read token; no token reaches the reply", async () => {
  const result = await invoke(call("get_pull_request", { number: 8 }));
  expect(result.calls).toMatchObject([
    { _tag: "Named", owner: "acme", name: "app", permissions: { pull_requests: "read" } },
    { url: "https://api.github.test/repos/acme/app/pulls/8" },
  ]);
  expect(result.text).not.toContain("private-token");
  expect(result.audits).toMatchObject([{ tool: "get_pull_request", decision: "allowed" }]);
});
test("caller cannot change repository, head, path, or inject invalid numbers", async () => {
  for (const args of [{ number: 0 }, { number: "1/../../secrets" }, { number: 1, owner: "other" }, { number: 1, url: "https://evil.test" }]) {
    const result = await invoke(call("get_issue", args));
    expect(JSON.parse(result.text).error.message).toBe("invalid tool arguments");
    expect(result.calls).toEqual([]);
  }
  const result = await invoke(call("create_pull_request", { title: "test", base: "main", head: "evil" }));
  expect(result.calls).toEqual([]);
});
test("PR creation fixes the head to the session branch and draft mode; issue writes use issues permission", async () => {
  expect(JSON.parse(JSON.stringify(githubOperation("create_pull_request", { title: "test", base: "main" }, "agent/eng-1")))).toEqual({ method: "POST", path: "/pulls", body: { title: "test", base: "main", head: "agent/eng-1", draft: true } });
  const result = await invoke(call("create_issue", { title: "test" }));
  expect(result.calls[0]).toMatchObject({ permissions: { issues: "write" } });
});
