import { describe, expect, test } from "bun:test";
import { ingressRules, readBoardIngressConfig } from "./config.ts";

const env = {
  BOARD_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  BOARD_CLOUDFLARE_ZONE_ID: "b".repeat(32),
  BOARD_INGRESS_HOSTNAME: "board-ingress.example.com",
};

describe("Board machine ingress", () => {
  test("only exact callback and MCP routes reach the loopback machine listener", () => {
    const rules = ingressRules(readBoardIngressConfig(env));
    const accepted = (path: string) => rules.some((rule) => new RegExp(rule.path).test(path));
    for (const path of ["/sortie", "/mcp"]) expect(accepted(path)).toBe(true);
    for (const path of ["/", "/board", "/mcp/admin", "/sortie/", "/api/board", "/api/board/webhooks/slack"]) {
      expect(accepted(path)).toBe(false);
    }
    expect(rules.every(({ service }) => service === "http://127.0.0.1:4200")).toBe(true);
  });

  test("provider webhooks are explicit and cannot inject path regexes", () => {
    const config = readBoardIngressConfig({ ...env, BOARD_WEBHOOK_PROVIDERS: "slack,linear,slack" });
    expect(config.webhooks).toEqual(["slack", "linear"]);
    expect(ingressRules(config).map(({ path }) => path)).toContain("^/api/board/webhooks/linear$");
    expect(() => readBoardIngressConfig({ ...env, BOARD_WEBHOOK_PROVIDERS: ".*" })).toThrow();
  });

  test("missing identifiers and URL-shaped hostnames fail before resource declaration", () => {
    expect(() => readBoardIngressConfig({})).toThrow();
    for (const hostname of ["https://board.example.com", "localhost", "127.0.0.1", "x.example.com/path", "x.example.com:443"]) {
      expect(() => readBoardIngressConfig({ ...env, BOARD_INGRESS_HOSTNAME: hostname })).toThrow();
    }
  });
});
