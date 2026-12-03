import { describe, expect, test } from "bun:test";
import { McpServerName, type McpServerSpec } from "@sortie/core";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Policy from "../src/Policy.ts";

const spec = (overrides: Partial<McpServerSpec> = {}): McpServerSpec => ({
  name: McpServerName.make("linear"),
  description: "test",
  url: "https://mcp.test/mcp",
  auth: { _tag: "None" },
  denyTools: ["delete_issue"],
  ...overrides,
});
const deny: Policy.ToolPolicy = { spec: spec(), agentAllow: undefined };
const allow: Policy.ToolPolicy = { spec: spec({ denyTools: [] }), agentAllow: ["get_issue"] };
const open: Policy.ToolPolicy = { spec: spec({ denyTools: [] }), agentAllow: undefined };

const call = (name: string, id: number | undefined = 1) => ({
  jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method: "tools/call", params: { name, arguments: {} },
});
const outcome = (policy: Policy.ToolPolicy, body: unknown) => {
  const result = Policy.inspect(policy, typeof body === "string" ? body : JSON.stringify(body));
  return Result.isFailure(result) ? result.failure.reason : result.success._tag;
};

describe("tools/call", () => {
  test("allow and deny lists", () => {
    expect(outcome(deny, call("get_issue"))).toBe("Forward");
    expect(outcome(deny, call("delete_issue"))).toBe("Deny");
    expect(outcome(allow, call("get_issue"))).toBe("Forward");
    expect(outcome(allow, call("other"))).toBe("Deny");
    expect(outcome(open, call("anything at all"))).toBe("Forward");
  });

  test("a denied call takes its whole batch with it, one answer per request", () => {
    const result = Policy.inspect(deny, JSON.stringify([call("get_issue", 1), call("delete_issue", 2), { jsonrpc: "2.0", method: "notifications/initialized" }]));
    const decision = Result.getOrThrow(result);
    if (decision._tag !== "Deny" || !Array.isArray(decision.reply)) throw new Error("expected a batch denial");
    expect(decision.reply.map((r) => [r.id, r.error.code])).toEqual([[1, -32001], [2, -32001]]);
  });

  test("a denied notification gets no answer", () => {
    expect(Result.getOrThrow(Policy.inspect(deny, '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"delete_issue"}}'))).toEqual({
      _tag: "Deny",
      calls: [{ tool: "delete_issue", decision: "denied" }],
      reply: undefined,
    });
  });

  test("escapes in the text do not hide a name", () => {
    expect(outcome(deny, '{"jsonrpc":"2.0","id":1,"method":"tools\\u002fcall","params":{"name":"\\u0064elete_issue"}}')).toBe("Deny");
  });

  for (const name of ["DELETE_ISSUE", "Delete_Issue", "delete_issue ", "delete_issue\0", "delete_issue​", "ｄelete_issue", "delete_iſſue", "", "\ud800"]) {
    test(`look-alike name ${JSON.stringify(name)} is denied`, () => {
      expect(outcome(deny, call(name))).toBe("Deny");
      expect(outcome(allow, call(name.replace("delete", "get")))).toBe("Deny");
    });
  }

  const bypasses: ReadonlyArray<readonly [string, string]> = [
    ["duplicate name", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_issue","name":"get_issue"}}'],
    ["duplicate via escape", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_issue","n\\u0061me" : "delete_issue"}}'],
    ["duplicate method", '{"jsonrpc":"2.0","id":1,"method":"tools/call","method":"ping","params":{"name":"delete_issue"}}'],
    ["duplicate params", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_issue"},"params":{"name":"get_issue"}}'],
    ["cased method key", '{"jsonrpc":"2.0","id":1,"method":"ping","Method":"tools/call","params":{"name":"delete_issue"}}'],
    ["folded params key", '{"jsonrpc":"2.0","id":1,"method":"ping","param\\u017f":{"name":"delete_issue"}}'],
    ["cased name key", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_issue","Name":"delete_issue"}}'],
    ["NUL in key", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_issue","name\\u0000":"delete_issue"}}'],
    ["cased method", '{"jsonrpc":"2.0","id":1,"method":"Tools/Call","params":{"name":"delete_issue"}}'],
    ["lower segments", '{"jsonrpc":"2.0","id":1,"method":"tools/CALL","params":{"name":"delete_issue"}}'],
    ["padded method", '{"jsonrpc":"2.0","id":1,"method":"tools/call ","params":{"name":"delete_issue"}}'],
    ["fullwidth slash", '{"jsonrpc":"2.0","id":1,"method":"tools／call","params":{"name":"delete_issue"}}'],
    ["positional params", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":["delete_issue"]}'],
    ["name is an array", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":["delete_issue"]}}'],
    ["call posing as a response", '{"jsonrpc":"2.0","id":1,"method":"tools/call","result":{},"params":{"name":"delete_issue"}}'],
    ["nested batch", '[[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delete_issue"}}]]'],
    ["empty batch", "[]"],
    ["null id", '{"jsonrpc":"2.0","id":null,"method":"ping"}'],
    ["prototype key", '{"jsonrpc":"2.0","id":1,"method":"ping","__proto__":{"method":"tools/call"}}'],
    ["BOM", '﻿{"jsonrpc":"2.0","id":1,"method":"ping"}'],
    ["two documents", '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"delete_issue"}}'],
    ["comment", '{/**/"jsonrpc":"2.0","id":1,"method":"ping"}'],
  ];
  for (const [title, body] of bypasses) {
    test(`bypass refused: ${title}`, () => expect(["Forward", "Deny"]).not.toContain(outcome(deny, body)));
  }

  test("ordinary traffic passes", () => {
    for (const body of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "a", result: { content: [] } },
      { jsonrpc: "2.0", id: 2, method: "logging/setLevel", params: { level: "info" } },
      { ...call("get_issue"), params: { name: "get_issue", arguments: { name: "delete_issue" }, _meta: { progressToken: 1 } } },
    ]) expect(outcome(deny, body)).toBe("Forward");
  });
});

describe("hasDuplicateKey", () => {
  test("property: never on JSON.stringify output, always once a key is repeated", async () => {
    const result = await Effect.runPromise(
      Arbitrary.checkEffect(Arbitrary.schema(Schema.Record(Schema.String, Schema.Json)), (record) => {
        const text = JSON.stringify(record);
        const [key] = Object.keys(record);
        if (Policy.hasDuplicateKey(text)) return false;
        return key === undefined || Policy.hasDuplicateKey(`[${text.slice(0, -1)} , ${JSON.stringify(key)} : 1}]`);
      }, { runs: 300, seed: 1 }),
    );
    expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
  });
  test("same key in sibling objects, and strings that look like keys, are fine", () => {
    expect(Policy.hasDuplicateKey('[{"a":1},{"a":{"a":["a","a"]}},"\\"a\\":"]')).toBe(false);
  });
  test("a megabyte of escapes or brackets", () => {
    expect(Policy.hasDuplicateKey(`["${"\\\\".repeat(500_000)}"]`)).toBe(false);
    expect(outcome(deny, "[".repeat(1_000_000))).not.toBe("Forward");
    expect(outcome(deny, "[".repeat(500_000) + "]".repeat(500_000))).not.toBe("Forward");
  });
});

describe("tools/list", () => {
  const list = (names: ReadonlyArray<unknown>) => ({ jsonrpc: "2.0", id: 1, result: { tools: names.map((name) => ({ name, x: 1 })), nextCursor: "c" } });
  const filter = (policy: Policy.ToolPolicy, value: unknown) => JSON.parse(Option.getOrThrow(Policy.filterText(policy, JSON.stringify(value))));

  test("drops what cannot be called, in single and batch answers", () => {
    expect(filter(deny, list(["get_issue", "delete_issue", "DELETE_issue", 7]))).toEqual(list(["get_issue"]));
    expect(filter(allow, [list(["get_issue", "other"]), { jsonrpc: "2.0", id: 2, result: {} }])).toEqual([list(["get_issue"]), { jsonrpc: "2.0", id: 2, result: {} }]);
    expect(filter(deny, { jsonrpc: "2.0", id: 1, result: { tools: { delete_issue: {} } } }).result.tools).toEqual([]);
  });
  test("other answers are left as they were sent", () => {
    const text = '{ "jsonrpc":"2.0","id":12345678901234567890,"result":{"content":[]} }';
    expect(Policy.filterText(deny, text)).toEqual(Option.some(text));
    expect(Policy.filterText(deny, "nope")).toEqual(Option.none());
  });
});
