import { describe, expect, test } from "bun:test";
import { makeStartRequest } from "../src/index.ts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { RunnerEvent, SESSION_EVENT_TYPE, StartRequestJson } from "@sortie/core";

describe("StartRequest", () => {
  const request = makeStartRequest();

  test("its codec carries the secrets and nothing else prints them", () => {
    const wire = Schema.encodeSync(StartRequestJson)(request);
    expect(wire).toContain("oauth-token");
    const decoded = Schema.decodeSync(StartRequestJson)(wire);
    expect(Redacted.value(decoded.sessionToken)).toBe("tok");
    expect(decoded).toEqual(request);
    for (const printed of [JSON.stringify(decoded), String(Bun.inspect(decoded))]) {
      expect(printed).not.toContain("oauth-token");
      expect(printed).not.toContain('"tok"');
    }
  });

  test("a decode failure does not print the token", () => {
    const wire = Schema.encodeSync(StartRequestJson)(request).replace('"maxTurns":20', '"maxTurns":"x"');
    const result = Schema.decodeResult(StartRequestJson)(wire);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(String(result.failure)).not.toContain("oauth-token");
  });

  test("an api_key agent needs a base URL", () => {
    const wire = JSON.parse(Schema.encodeSync(StartRequestJson)(request));
    wire.agent.auth = { _tag: "api_key", key: "k" };
    expect(Schema.decodeResult(StartRequestJson)(JSON.stringify(wire))._tag).toBe("Failure");
  });
});

describe("RunnerEvent", () => {
  const decode = Schema.decodeUnknownSync(RunnerEvent);

  test("accepts the push, rescue, usage and rate limit events", () => {
    const events = [
      { _tag: "Pushed", branch: "b", headSha: "s", commits: 1, dirty: true },
      { _tag: "PushFailed", branch: "b", reason: "rejected", message: "m", attempt: 1, final: true },
      { _tag: "RescueUploaded", kind: "git-bundle", key: "k", bytes: 3, headSha: null },
      { _tag: "Checkpoint", branch: "b", headSha: "s" },
      { _tag: "Usage", costUsd: 1, numTurns: 2 },
      { _tag: "RateLimited", status: "rejected", resetsAt: 5, usingOverage: false },
      { _tag: "TurnCompleted", text: "t", isError: false, costUsd: 1, numTurns: 1, structured: { verdict: "approve" } },
    ];
    for (const event of events) expect<unknown>(decode(event)).toEqual(event);
  });

  test("Pushed without dirty is rejected", () => {
    expect(() => decode({ _tag: "Pushed", branch: "b", headSha: "s", commits: 1 })).toThrow();
  });

  test("public event types are distinct", () => {
    const types = Object.values(SESSION_EVENT_TYPE);
    expect(new Set(types).size).toBe(types.length);
  });
});
