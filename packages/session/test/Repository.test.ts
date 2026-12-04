import { describe, expect, test } from "bun:test";
import { resolveRepository } from "../src/engine/Repository.ts";
import { makeAgentBundle } from "@sortie/testing";
import { environment } from "./harness.ts";

const resolve = (repositories: ReadonlyArray<string>, repository?: string) =>
  resolveRepository(makeAgentBundle({ repositories }), environment, repository === undefined ? {} : { repository });

describe("which repository a session works in", () => {
  test("no repository asked: the environment's", () => {
    expect(resolve([])).toEqual(environment.repo);
  });

  test("an owner wildcard covers every repository of that owner, any spelling", () => {
    expect(resolve(["Acme/*"], "acme/web")).toEqual({ owner: "Acme", name: "web", baseBranch: "main" });
    expect(resolve(["acme/*"], "https://github.com/ACME/Docs.git")).toEqual({ owner: "acme", name: "docs", baseBranch: "main" });
  });

  test("an owner wildcard covers no other owner", () => {
    expect(resolve(["acme/*"], "acme-evil/web")).toHaveProperty("refused");
    expect(resolve(["acme/*"], "evil/acme")).toHaveProperty("refused");
  });

  test("only real repository names pass, even under a wildcard", () => {
    for (const asked of ["acme/..", "acme/.", "../acme", "acme/web/extra", "acme/*", "acme/we b"]) {
      expect(resolve(["acme/*"], asked)).toHaveProperty("refused");
    }
  });

  test("an exact grant still works", () => {
    expect(resolve(["acme/other"], "acme/other")).toEqual({ owner: "acme", name: "other", baseBranch: "main" });
    expect(resolve(["acme/other"], "acme/third")).toHaveProperty("refused");
  });
});
