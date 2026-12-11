import { AgentName, layerMcpServers, McpServerName, type AgentSpec } from "@sortie/core";
import { GitHubApp } from "@sortie/github";
import { SessionSettings } from "@sortie/session";
import { answer, layerAgentRegistryTest, makeAgentBundle, webRequest } from "@sortie/testing";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { githubOperation, githubTools, handleGitHubMcp } from "../src/GitHubMcp.ts";
import type { BranchLeaseStore } from "../src/BranchLeases.ts";
import { layerLeases, layerSessionsOf, grant } from "./Harness.ts";

const github = McpServerName.make("github");
interface Options {
  bearer?: string;
  allow?: string[];
  live?: boolean;
  granted?: boolean;
  /** The body GitHub answers with. */
  upstream?: string;
  /** The calling agent's spec: repositories, allowAgentSource. */
  agent?: Partial<AgentSpec>;
  /** `SORTIE_AGENT_SOURCE_REPOSITORY`; `null`: the setting is not wired at all. */
  source?: string | null;
  /** No agent of the grant's name is registered. */
  unknownAgent?: boolean;
  /** The branch leases (default: the grant's session holds its branch). */
  leases?: Layer.Layer<BranchLeaseStore>;
  /** The grant's lease generation. */
  leaseGeneration?: number | null;
}
const invoke = async (message: unknown, options: Options = {}) => {
  const calls: unknown[] = [];
  const audits: unknown[] = [];
  const app = Layer.mock(GitHubApp, {
    settings: { apiUrl: "https://api.github.test" } as GitHubApp["Service"]["settings"],
    token: (scope) => { calls.push(scope); return Effect.succeed({ token: "private-token", expiresAt: 10000 }); },
    transport: {
      call: () => Effect.die("unused"),
      send: (name, request) => { calls.push({ name, url: request.url, headers: request.headers, body: request.body }); return Effect.succeed(options.upstream ?? '{"number":12}'); },
    },
  });
  const sessions = layerSessionsOf(() => ({
    authorize: (token) => Effect.succeed(token === "good" && options.live !== false
      ? { ...grant, ...(options.leaseGeneration === undefined ? {} : { leaseGeneration: options.leaseGeneration }), mcp: options.granted === false ? {} : { [github]: options.allow ? { allow: options.allow } : {} } } : null),
    audit: (entries) => Effect.sync(() => { audits.push(...entries); }),
  }));
  const registry = layerAgentRegistryTest([makeAgentBundle({ name: AgentName.make(options.unknownAgent ? "someone-else" : grant.agent), ...options.agent })]);
  // Unless a test says otherwise the deployment names its agent-source repository, as production does.
  const source = options.source === undefined ? "res-fortuitae/sortie" : options.source;
  const settings = source === null ? Layer.empty : Layer.succeed(SessionSettings, {
    vmOrigin: Option.none(), maxSessionSeconds: Option.none(), agentSourceRepository: Option.some(source),
  });
  const result = await Effect.runPromise(answer(handleGitHubMcp(webRequest("POST", "https://sortie.test/mcp/s1/github", {
    headers: { authorization: `Bearer ${options.bearer ?? "good"}`, "content-type": "application/json" }, body: JSON.stringify(message),
  }))).pipe(Effect.provide(Layer.mergeAll(app, sessions, registry, settings, options.leases ?? layerLeases(), layerMcpServers([{ name: github, description: "GitHub", auth: { _tag: "None" }, denyTools: [] }])))));
  return { ...result, calls, audits };
};
const call = (name: string, args = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const reply = (result: { text: string }): { content?: Array<{ text: string }>; isError?: boolean } => JSON.parse(result.text).result;
const replyText = (result: { text: string }) => reply(result).content?.[0]?.text ?? "";
const errorOf = (result: { text: string }) => JSON.parse(result.text).error?.message;
const base64 = (text: string | Uint8Array) => Buffer.from(text).toString("base64");
const owned: Options["agent"] = { repositories: ["res-fortuitae/*", "StvyaSharma/*", "acme-labs/spec"] };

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

test("the repository and file tools are listed, and only read tools take a repository", async () => {
  const list = await invoke({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; required: string[] }; annotations: { readOnlyHint: boolean } }> = JSON.parse(list.text).result.tools;
  const names = tools.map((tool) => tool.name);
  for (const name of ["get_repository", "get_file_contents", "list_repository_files"]) expect(names).toContain(name);
  for (const tool of tools) expect(Object.hasOwn(tool.inputSchema.properties, "repository")).toBe(tool.annotations.readOnlyHint);
  expect(tools.find((tool) => tool.name === "get_file_contents")?.inputSchema.required).toEqual(["path"]);
  expect(githubTools.length).toBe(tools.length);
});

test("an agent reads another repository of its configured owners with a token for that repository alone", async () => {
  const cases = [
    { name: "get_repository", args: { repository: "StvyaSharma/Other-App" }, owner: "StvyaSharma", repo: "Other-App", url: "/repos/StvyaSharma/Other-App", permissions: { metadata: "read" } },
    { name: "get_file_contents", args: { repository: "res-fortuitae/docs", path: "src/a b/é.ts", ref: "feature/x" }, owner: "res-fortuitae", repo: "docs", url: "/repos/res-fortuitae/docs/contents/src/a%20b/%C3%A9.ts?ref=feature%2Fx", permissions: { contents: "read" } },
    { name: "list_repository_files", args: { repository: "acme-labs/spec" }, owner: "acme-labs", repo: "spec", url: "/repos/acme-labs/spec/contents", permissions: { contents: "read" } },
    { name: "list_issues", args: { repository: "StvyaSharma/site", state: "all" }, owner: "StvyaSharma", repo: "site", url: "/repos/StvyaSharma/site/issues?state=all&per_page=100&page=1", permissions: { issues: "read" } },
    { name: "get_pull_request", args: { repository: "res-fortuitae/docs", number: 4 }, owner: "res-fortuitae", repo: "docs", url: "/repos/res-fortuitae/docs/pulls/4", permissions: { pull_requests: "read" } },
  ];
  for (const { name, args, owner, repo, url, permissions } of cases) {
    const result = await invoke(call(name, args), { agent: owned, upstream: name === "get_file_contents" ? "[]" : "{}" });
    expect(result.calls).toMatchObject([{ _tag: "Named", owner, name: repo, permissions }, { url: `https://api.github.test${url}` }]);
    expect(result.calls).toHaveLength(2);
    expect(result.text).not.toContain("private-token");
    expect(result.audits).toMatchObject([{ tool: name, decision: "allowed" }]);
  }
});
test("the session repository may always be named, in any case, without consulting the agent's repositories", async () => {
  const result = await invoke(call("get_issue", { repository: "ACME/App", number: 3 }), { unknownAgent: true });
  expect(result.calls).toMatchObject([{ _tag: "Named", owner: "acme", name: "app" }, { url: "https://api.github.test/repos/acme/app/issues/3" }]);
});
test("repositories outside the agent's configured patterns are refused before any token is minted", async () => {
  const outside = ["evil/repo", "StvyaSharma-evil/x", "res-fortuitae2/x", "stvya/x", "acme-labs/other", "acme/app2"];
  for (const repository of outside) {
    for (const [name, args] of [["get_repository", {}], ["get_file_contents", { path: "README.md" }], ["list_repository_files", {}], ["list_issues", {}]] as const) {
      const result = await invoke(call(name, { ...args, repository }), { agent: owned });
      expect(reply(result).isError).toBe(true);
      expect(replyText(result)).toContain("outside");
      expect(result.calls).toEqual([]);
    }
  }
  // An agent with no repositories can read nowhere but its own.
  const bare = await invoke(call("get_repository", { repository: "StvyaSharma/x" }));
  expect(reply(bare).isError).toBe(true);
  expect(bare.calls).toEqual([]);
  // The registry no longer knows the agent: nothing is assumed.
  const gone = await invoke(call("get_repository", { repository: "StvyaSharma/x" }), { unknownAgent: true, agent: owned });
  expect(reply(gone).isError).toBe(true);
  expect(gone.calls).toEqual([]);
});
test("a repository that is not owner/name is invalid, never a path", async () => {
  for (const repository of ["StvyaSharma", "StvyaSharma/x/y", "../x", "StvyaSharma/..", "./x", "StvyaSharma/x?a=1", "https://github.com/StvyaSharma/x", "StvyaSharma/x#", "Stvya Sharma/x", "", 7]) {
    const result = await invoke(call("get_repository", { repository }), { agent: owned });
    expect(errorOf(result)).toBe("invalid tool arguments");
    expect(result.calls).toEqual([]);
  }
});
test("write tools always use the session repository and reject any repository, even the session's own", async () => {
  const writes = [
    ["create_pull_request", { title: "t", base: "main" }], ["update_pull_request", { number: 1, title: "t" }], ["create_issue", { title: "t" }],
    ["update_issue", { number: 1, state: "closed" }], ["create_comment", { number: 1, body: "b" }],
  ] as const;
  for (const repository of ["StvyaSharma/other", "res-fortuitae/docs", "acme/app", "evil/repo"]) {
    for (const [name, args] of writes) {
      const result = await invoke(call(name, { ...args, repository }), { agent: owned });
      expect(errorOf(result)).toBe("repository override is not allowed for write tools");
      expect(result.calls).toEqual([]);
    }
  }
  const own = await invoke(call("create_issue", { title: "t" }), { agent: owned });
  expect(own.calls).toMatchObject([{ owner: "acme", name: "app", permissions: { issues: "write" } }, { url: "https://api.github.test/repos/acme/app/issues" }]);
});
test("the agent-source repository needs allowAgentSource; without the setting wired nothing is assumed", async () => {
  const read = { repository: "res-fortuitae/Sortie", path: "agents/alex/agent.ts" };
  const refused = await invoke(call("get_file_contents", read), { agent: owned });
  expect(reply(refused).isError).toBe(true);
  expect(replyText(refused)).toContain("allowAgentSource");
  expect(refused.calls).toEqual([]);
  const allowed = await invoke(call("get_file_contents", read), { agent: { ...owned, allowAgentSource: true } });
  expect(allowed.calls).toMatchObject([{ owner: "res-fortuitae", name: "Sortie" }, { url: expect.stringContaining("/repos/res-fortuitae/Sortie/contents/agents/alex/agent.ts") }]);
  // Other repositories of the same owner are unaffected.
  const sibling = await invoke(call("get_repository", { repository: "res-fortuitae/docs" }), { agent: owned });
  expect(sibling.calls).toHaveLength(2);
  // No settings service: an agent that may not read the source cannot tell where it is, so it reads no other repository.
  const unwired = await invoke(call("get_repository", { repository: "res-fortuitae/docs" }), { agent: owned, source: null });
  expect(reply(unwired).isError).toBe(true);
  expect(unwired.calls).toEqual([]);
  const unwiredAllowed = await invoke(call("get_repository", { repository: "res-fortuitae/docs" }), { agent: { ...owned, allowAgentSource: true }, source: null });
  expect(unwiredAllowed.calls).toHaveLength(2);
});

test("file paths are encoded per segment and can neither traverse nor smuggle a query", async () => {
  expect(githubOperation("get_file_contents", { path: "a b/c#d?e/%2e%2e/f.ts", ref: "v1.0" }, "b")).toEqual({
    method: "GET", path: "/contents/a%20b/c%23d%3Fe/%252e%252e/f.ts?ref=v1.0",
  });
  expect(githubOperation("list_repository_files", {}, "b")).toEqual({ method: "GET", path: "/contents" });
  expect(githubOperation("list_repository_files", { path: "src/dir", ref: "main" }, "b")).toEqual({ method: "GET", path: "/contents/src/dir?ref=main" });
  for (const path of ["../secrets", "a/../../b", "a/./b", "/etc/passwd", "a//b", "a/", "a\\b", "a\u0000b", "a\nb", ".", "..", "x".repeat(1025), 3]) {
    const result = await invoke(call("get_file_contents", { path }), { agent: owned });
    expect(errorOf(result)).toBe("invalid tool arguments");
    expect(result.calls).toEqual([]);
  }
  for (const ref of ["main..other", "a b", "-flag", "x?y=1", "x#y", "a//b", "main/", "x.lock", "x".repeat(256), "a\u0000"]) {
    const result = await invoke(call("get_file_contents", { path: "README.md", ref }), { agent: owned });
    expect(errorOf(result)).toBe("invalid tool arguments");
    expect(result.calls).toEqual([]);
  }
  expect(errorOf(await invoke(call("get_file_contents", {})))).toBe("invalid tool arguments");
});
test("environment files are never read, however they are named or nested", async () => {
  for (const path of [".env.prod", ".env", "apps/web/.env.prod", ".ENV.production", "config/.env.local/x", ".envrc"]) {
    for (const name of ["get_file_contents", "list_repository_files"]) {
      for (const repository of [undefined, "StvyaSharma/x"]) {
        const result = await invoke(call(name, { path, ...(repository ? { repository } : {}) }), { agent: owned });
        expect(errorOf(result)).toBe("path is not readable");
        expect(result.calls).toEqual([]);
      }
    }
  }
  // They are not listed, and a PR's patch of one is withheld.
  const listing = JSON.stringify([
    { name: ".env.prod", path: ".env.prod", type: "file", size: 9, sha: "1" },
    { name: "src", path: "src", type: "dir", size: 0, sha: "2", url: "https://api.github.test/x" },
    { name: ".env.example", path: ".env.example", type: "file", size: 3, sha: "3" },
    { name: "README.md", path: "README.md", type: "file", size: 5, sha: "4", download_url: "https://raw.test/x?token=secret" },
  ]);
  for (const name of ["list_repository_files", "get_file_contents"]) {
    const result = await invoke(call(name, name === "get_file_contents" ? { path: "docs" } : {}), { upstream: listing });
    const entries = JSON.parse(replyText(result)).entries;
    expect(entries.map((entry: { name: string }) => entry.name)).toEqual(["src", "README.md"]);
    expect(replyText(result)).not.toContain("secret");
    expect(replyText(result)).not.toContain("download_url");
  }
  const files = JSON.stringify([{ filename: "apps/.env.prod", status: "added", patch: "+SECRET=hunter2" }, { filename: "a.ts", status: "added", patch: "+ok" }]);
  const patch = await invoke(call("list_pull_request_files", { number: 1 }), { upstream: files });
  expect(replyText(patch)).not.toContain("hunter2");
  expect(replyText(patch)).toContain("+ok");
});
test("a file is returned as bounded UTF-8 text with no upstream links or tokens", async () => {
  const file = (content: string, extra = {}) => JSON.stringify({ type: "file", name: "a.ts", path: "src/a.ts", sha: "abc", size: 12, encoding: "base64", content, download_url: "https://raw.test/a?token=ghs_leak", url: "https://api.github.test/a", ...extra });
  const small = await invoke(call("get_file_contents", { path: "src/a.ts" }), { upstream: file(base64("héllo ✓\nworld\n").replace(/(.{8})/g, "$1\n")) });
  expect(JSON.parse(replyText(small))).toEqual({ type: "file", path: "src/a.ts", sha: "abc", size: 12, truncated: false, content: "héllo ✓\nworld\n" });
  expect(small.text).not.toContain("ghs_leak");
  expect(small.text).not.toContain("private-token");

  const huge = "é".repeat(150_000); // 300 kB
  const big = JSON.parse(replyText(await invoke(call("get_file_contents", { path: "src/a.ts" }), { upstream: file(base64(huge), { size: 300_000 }) })));
  expect(big.truncated).toBe(true);
  expect(Buffer.byteLength(big.content)).toBeLessThanOrEqual(100_000);
  expect(big.content).not.toContain("�");
  expect(big.content.length).toBeGreaterThan(10_000);

  const binary = JSON.parse(replyText(await invoke(call("get_file_contents", { path: "logo.png" }), { upstream: file(base64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]))) })));
  expect(binary.content).toBeNull();
  expect(binary.note).toContain("binary");

  const tooLarge = JSON.parse(replyText(await invoke(call("get_file_contents", { path: "big.bin" }), { upstream: file("", { encoding: "none", size: 5_000_000 }) })));
  expect(tooLarge.content).toBeNull();
  expect(tooLarge.size).toBe(5_000_000);

  const broken = await invoke(call("get_file_contents", { path: "x" }), { upstream: "not json" });
  expect(reply(broken).isError).toBe(true);
  expect(broken.text).not.toContain("private-token");
});
test("get_repository answers only the facts an agent needs", async () => {
  const upstream = JSON.stringify({ full_name: "StvyaSharma/x", description: "d", private: true, default_branch: "trunk", archived: false, language: "TypeScript", topics: ["a"], html_url: "https://github.com/StvyaSharma/x", clone_url: "https://x-access-token:ghs_leak@github.com/StvyaSharma/x.git", owner: { login: "StvyaSharma", email: "me@example.com" } });
  const result = await invoke(call("get_repository", { repository: "StvyaSharma/x" }), { agent: owned, upstream });
  expect(JSON.parse(replyText(result))).toMatchObject({ full_name: "StvyaSharma/x", default_branch: "trunk", private: true });
  expect(result.text).not.toContain("ghs_leak");
  expect(result.text).not.toContain("example.com");
});

test("pull request writes need the branch's current write lease", async () => {
  const none = await invoke(call("create_pull_request", { title: "t", base: "main" }), { leaseGeneration: null });
  expect(reply(none)).toMatchObject({ isError: true });
  expect(replyText(none)).toContain("write lease");
  expect(none.calls).toEqual([]);
  // A stale generation (another session took the branch meanwhile) mints nothing either.
  const taken = layerLeases((store) =>
    store.acquire({ repo: grant.repo, branch: grant.branch, holder: grant.sessionKey, expectedHead: null }).pipe(
      Effect.andThen(store.release({ repo: grant.repo, branch: grant.branch, holder: grant.sessionKey, generation: 1 })),
      Effect.andThen(store.acquire({ repo: grant.repo, branch: grant.branch, holder: "other-session", expectedHead: null })),
    ));
  for (const [name, args] of [["create_pull_request", { title: "t", base: "main" }], ["update_pull_request", { number: 3, title: "t" }]] as const) {
    const stale = await invoke(call(name, args), { leases: taken });
    expect(replyText(stale)).toContain("write lease");
    expect(stale.calls).toEqual([]);
  }
  const held = await invoke(call("create_pull_request", { title: "t", base: "main" }));
  expect(held.calls).toMatchObject([{ permissions: { pull_requests: "write" } }, { url: "https://api.github.test/repos/acme/app/pulls" }]);
});
test("only the session branch's own pull request can be updated", async () => {
  const other = await invoke(call("update_pull_request", { number: 3, title: "t" }), { upstream: JSON.stringify({ number: 3, head: { ref: "someone-else", repo: { full_name: "acme/app" } } }) });
  expect(replyText(other)).toContain("own branch");
  expect(other.calls).toHaveLength(2); // the token and the read, never the PATCH
  const own = await invoke(call("update_pull_request", { number: 3, title: "t" }), { upstream: JSON.stringify({ number: 3, head: { ref: grant.branch, repo: { full_name: "acme/app" } } }) });
  expect(reply(own).isError).toBeUndefined();
  expect(own.calls).toHaveLength(3);
});
