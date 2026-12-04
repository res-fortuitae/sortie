import { PktLine } from "@sortie/core";
import { describe, expect, test } from "bun:test";
import {
  basicAuthorization,
  basicPassword,
  decidePush,
  gitService,
  MAX_COMMAND_BYTES,
  needsMore,
  parseGitRoute,
  pushRejection,
  sameRepo,
  SIBLING_REJECTED,
  upstreamGitHeaders,
} from "../src/GitPolicy.ts";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const encoder = new TextEncoder();

const pushBody = (...updates: ReadonlyArray<readonly [string, string, string]>) => {
  const lines = updates.map(([oldSha, newSha, ref], i) =>
    PktLine.pktLine(`${oldSha} ${newSha} ${ref}${i === 0 ? "\0report-status side-band-64k" : ""}\n`),
  );
  return encoder.encode(`${lines.join("")}0000PACK\u0000\u0000\u0000\u0002`);
};

describe("parseGitRoute", () => {
  test("parses the three smart-HTTP endpoints", () => {
    expect(parseGitRoute("/git/linear_abc/acme/app.git/info/refs")).toEqual({
      sessionKey: "linear_abc",
      owner: "acme",
      name: "app",
      operation: "info-refs",
      suffix: "info/refs",
    });
    expect(parseGitRoute("/git/k/acme/app.git/git-upload-pack")?.operation).toBe("upload-pack");
    expect(parseGitRoute("/git/k/acme/app.git/git-receive-pack")?.operation).toBe("receive-pack");
  });

  test("accepts repo names without .git and with dots", () => {
    expect(parseGitRoute("/git/k/acme/my.site/info/refs")?.name).toBe("my.site");
  });

  test("rejects traversal and unknown paths", () => {
    expect(parseGitRoute("/git/k/acme/app.git/objects/info/packs")).toBeUndefined();
    expect(parseGitRoute("/git/k/../app.git/info/refs")).toBeUndefined();
    expect(parseGitRoute("/git/k/acme/..git/info/refs")).toBeUndefined();
    expect(parseGitRoute("/git/k%2F/acme/app.git/info/refs")).toBeUndefined();
    expect(parseGitRoute("/llm/k/v1/messages")).toBeUndefined();
  });
});

describe("gitService", () => {
  const route = parseGitRoute("/git/k/acme/app.git/info/refs")!;
  test("info/refs takes the service from the query", () => {
    expect(gitService(route, new URLSearchParams("service=git-receive-pack"))).toBe("git-receive-pack");
    expect(gitService(route, new URLSearchParams("service=git-upload-pack"))).toBe("git-upload-pack");
    expect(gitService(route, new URLSearchParams(""))).toBeUndefined();
    expect(gitService(route, new URLSearchParams("service=git-upload-archive"))).toBeUndefined();
  });
  test("POST endpoints imply the service", () => {
    expect(gitService(parseGitRoute("/git/k/a/b.git/git-receive-pack")!, new URLSearchParams())).toBe(
      "git-receive-pack",
    );
  });
});

describe("basic auth", () => {
  test("extracts the password (the session token)", () => {
    expect(basicPassword(basicAuthorization("x-access-token", "tok:en"))).toBe("tok:en");
    expect(basicPassword(`basic ${btoa("anything:secret")}`)).toBe("secret");
  });
  test("rejects other schemes and empty passwords", () => {
    expect(basicPassword(undefined)).toBeUndefined();
    expect(basicPassword("Bearer abc")).toBeUndefined();
    expect(basicPassword(`Basic ${btoa("user:")}`)).toBeUndefined();
    expect(basicPassword(`Basic ${btoa("nocolon")}`)).toBeUndefined();
    expect(basicPassword("Basic !!!not-base64")).toBeUndefined();
  });
});

describe("repo scoping", () => {
  test("is case-insensitive and exact", () => {
    expect(sameRepo({ owner: "Acme", name: "App" }, { owner: "acme", name: "app" })).toBe(true);
    expect(sameRepo({ owner: "acme", name: "app2" }, { owner: "acme", name: "app" })).toBe(false);
    expect(sameRepo({ owner: "evil", name: "app" }, { owner: "acme", name: "app" })).toBe(false);
  });
});

describe("decidePush", () => {
  const branch = "agent/eng-42";

  test("allows updating the session branch", () => {
    const decision = decidePush(pushBody([OLD, NEW, `refs/heads/${branch}`]), branch);
    expect(decision.ok).toBe(true);
  });

  test("allows creating the session branch", () => {
    expect(decidePush(pushBody([PktLine.ZERO_SHA, NEW, `refs/heads/${branch}`]), branch).ok).toBe(true);
  });

  test("refuses other branches, tags and the base branch", () => {
    for (const ref of ["refs/heads/main", "refs/tags/v1", "refs/heads/agent/eng-43"]) {
      const decision = decidePush(pushBody([OLD, NEW, ref]), branch);
      expect(decision.ok).toBe(false);
      if (!decision.ok) expect(decision.reason).toContain(ref);
    }
  });

  test("refuses a multi-ref push that sneaks in another ref", () => {
    const decision = decidePush(pushBody([OLD, NEW, `refs/heads/${branch}`], [OLD, NEW, "refs/heads/main"]), branch);
    expect(decision.ok).toBe(false);
  });

  test("refuses deletes", () => {
    const decision = decidePush(pushBody([OLD, PktLine.ZERO_SHA, `refs/heads/${branch}`]), branch);
    expect(decision).toMatchObject({ ok: false, reason: `deleting refs/heads/${branch} is not allowed` });
  });

  test("refuses malformed pushes", () => {
    const malformed = decidePush(encoder.encode("zzzz"), branch);
    expect(malformed.ok).toBe(false);
    expect(decidePush(encoder.encode("0000"), branch).ok).toBe(false);
  });
});

describe("pushRejection", () => {
  const branch = "agent/eng-42";
  const decoder = new TextDecoder();
  const refused = (body: Uint8Array) => {
    const decision = decidePush(body, branch);
    if (decision.ok) throw new Error("expected a refusal");
    return decision;
  };

  test("refuses every ref, naming the offender and its siblings", () => {
    const decision = refused(pushBody([OLD, NEW, `refs/heads/${branch}`], [OLD, NEW, "refs/heads/main"]));
    expect(decision.request).toEqual({
      capabilities: ["report-status", "side-band-64k"],
      refs: [
        { ref: `refs/heads/${branch}`, rejection: SIBLING_REJECTED },
        {
          ref: "refs/heads/main",
          rejection: `ref refs/heads/main is not writable by this session (allowed: refs/heads/${branch})`,
        },
      ],
    });
  });

  test("answers 200 with a side-banded report-status when negotiated", () => {
    const rejection = pushRejection(refused(pushBody([OLD, PktLine.ZERO_SHA, `refs/heads/${branch}`])));
    expect(rejection.status).toBe(200);
    expect(rejection.contentType).toBe("application/x-git-receive-pack-result");
    const reason = `deleting refs/heads/${branch} is not allowed`;
    const progress = `\u0002agent git proxy: ${reason}\n`;
    const report = `${PktLine.pktLine("unpack ok\n")}${PktLine.pktLine(`ng refs/heads/${branch} ${reason}\n`)}0000`;
    expect(decoder.decode(rejection.body)).toBe(
      `${PktLine.pktLine(progress)}${PktLine.pktLine(`\u0001${report}`)}0000`,
    );
  });

  test("falls back to HTTP 403 when the body cannot be parsed", () => {
    const rejection = pushRejection(refused(encoder.encode("zzzz")));
    expect(rejection.status).toBe(403);
    expect(decoder.decode(rejection.body)).toContain("agent git proxy: malformed push");
  });

  test("falls back to HTTP 403 when the client reads no status report", () => {
    const body = encoder.encode(`${PktLine.pktLine(`${OLD} ${NEW} refs/heads/main\0side-band-64k\n`)}0000`);
    expect(pushRejection(refused(body)).status).toBe(403);
  });
});

describe("needsMore", () => {
  const body = pushBody([OLD, NEW, "refs/heads/a"]);

  test("until the flush that ends the commands, however the body is cut", () => {
    const flushed = body.length - "PACK".length - 4;
    for (let end = 0; end < body.length; end++) expect(needsMore(body.subarray(0, end))).toBe(end < flushed);
    expect(needsMore(body)).toBe(false);
  });

  test("not of what is refused anyway, nor without end", () => {
    expect(needsMore(encoder.encode("zzzz"))).toBe(false);
    expect(needsMore(encoder.encode("0001"))).toBe(false);
    expect(needsMore(new Uint8Array(MAX_COMMAND_BYTES + 1))).toBe(false);
  });
});

describe("upstreamGitHeaders", () => {
  test("drops the session credential and sets the real one", () => {
    const incoming = new Headers({
      authorization: basicAuthorization("x-access-token", "session-token"),
      "content-type": "application/x-git-receive-pack-request",
      "git-protocol": "version=2",
      cookie: "a=b",
      host: "worker.local",
    });
    const out = upstreamGitHeaders(incoming, basicAuthorization("x-access-token", "ghs_real"));
    expect(out.get("authorization")).toBe(basicAuthorization("x-access-token", "ghs_real"));
    expect(out.get("content-type")).toBe("application/x-git-receive-pack-request");
    expect(out.get("git-protocol")).toBe("version=2");
    expect(out.has("cookie")).toBe(false);
    expect(out.has("host")).toBe(false);
  });
});
