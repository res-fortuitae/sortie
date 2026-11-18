import { describe, expect, test } from "bun:test";
import {
  defaultEnvironmentId,
  environments,
  makeRouter,
  monorepoSnapshotEnvironment,
  normalizeRepository,
  routeEnvironment,
  sampleEnvironment,
} from "../index.ts";
import type { EnvironmentSpec } from "../index.ts";

const web: EnvironmentSpec = {
  ...sampleEnvironment,
  id: "web",
  repo: { owner: "acme", name: "web", baseBranch: "main" },
  workdir: "/workspace/web",
  match: { teams: ["WEB"], labels: ["frontend"] },
};

const registry = [sampleEnvironment, monorepoSnapshotEnvironment, web];
const route = makeRouter(registry, "sample");

describe("registry", () => {
  test("sample (default) and docs are registered", () => {
    expect(environments.map((e) => e.id)).toEqual(["sample", "docs"]);
    expect(defaultEnvironmentId).toBe("sample");
    expect(routeEnvironment({}).id).toBe("sample");
    expect(routeEnvironment({ team: "ENG" }).id).toBe("sample");
    expect(routeEnvironment({ environment: "monorepo" }).id).toBe("sample");
  });

  test("docs routes by team DOCS, label env:docs or its repository", () => {
    expect(routeEnvironment({ team: "DOCS" }).id).toBe("docs");
    expect(routeEnvironment({ team: "ENG", labels: ["env:docs"] }).id).toBe("docs");
    expect(routeEnvironment({ repository: "acme/docs" }).id).toBe("docs");
    expect(routeEnvironment({ team: "ENG", labels: ["bug"] }).id).toBe("sample");
  });
});

describe("makeRouter", () => {
  test("explicit environment wins over everything", () => {
    expect(route({ environment: "web", labels: ["env:monorepo"], repository: "acme/monorepo", team: "ENG" }).id).toBe(
      "web",
    );
  });

  test("env:<id> label comes next", () => {
    expect(route({ labels: ["bug", "env:Monorepo"], repository: "acme/web", team: "WEB" }).id).toBe("monorepo");
  });

  test("unknown explicit ids fall through", () => {
    expect(route({ environment: "nope", labels: ["env:nope"], team: "WEB" }).id).toBe("web");
  });

  test("repository match (match.repositories, then the env's own repo, any URL form)", () => {
    expect(route({ repository: "acme/monorepo", team: "WEB" }).id).toBe("monorepo");
    expect(route({ repository: "https://github.com/acme/web.git" }).id).toBe("web");
    expect(route({ repository: "git@github.com:ACME/Sample.git", team: "WEB" }).id).toBe("sample");
  });

  test("labels in match.labels, then team", () => {
    expect(route({ labels: ["frontend"], team: "ENG" }).id).toBe("web");
    expect(route({ team: "web" }).id).toBe("web");
    expect(route({ team: "ENG" }).id).toBe("sample");
  });

  test("default when nothing matches", () => {
    expect(route({ team: "OPS", labels: ["x"], repository: "other/repo" }).id).toBe("sample");
    expect(route({}).id).toBe("sample");
  });

  test("empty registry throws", () => {
    expect(() => makeRouter([], "sample")).toThrow();
  });

  test("normalizeRepository", () => {
    expect(normalizeRepository("https://github.com/Acme/Web/")).toBe("acme/web");
    expect(normalizeRepository("acme/web")).toBe("acme/web");
    expect(normalizeRepository("http://localhost:8788/git/s1/acme/web.git")).toBe("acme/web");
  });
});
