import { expect, test } from "bun:test";
import {
  assertLatestIsLive,
  assertLatestForDeploy,
  bindingDifference,
  bindingShapes,
  inheritAll,
  liveDurableObjects,
  plainTextValue,
  sameCompatibility,
  sameDurableObjects,
  soleLiveVersion,
} from "./guards.ts";

test("only a single version at 100% is live", () => {
  expect(soleLiveVersion([{ versions: [{ versionId: "a", percentage: 100 }] }])).toBe("a");
  expect(() => soleLiveVersion([{ versions: [{ versionId: "a", percentage: 90 }, { versionId: "b", percentage: 10 }] }])).toThrow();
  expect(() => soleLiveVersion([])).toThrow();
});

test("inherit needs the latest upload to be the live version", () => {
  expect(() => assertLatestIsLive("a", "a")).not.toThrow();
  expect(() => assertLatestIsLive("b", "a")).toThrow();
  expect(() => assertLatestIsLive(undefined, "a")).toThrow();
});

test("rollouts and explicit rollbacks refuse intervening uploads", () => {
  expect(() => assertLatestForDeploy("new", "old", "new", false)).not.toThrow();
  expect(() => assertLatestForDeploy("new", "new", "old", true)).not.toThrow();
  expect(() => assertLatestForDeploy("new", "new", "old", false)).toThrow();
  expect(() => assertLatestForDeploy("other", "old", "new", false)).toThrow();
  expect(() => assertLatestForDeploy("other", "new", "old", true)).toThrow();
});

test("bindings are compared by name and type, never value, and inherited whole", () => {
  const live = [
    { name: "ENCRYPTION_KEY", type: "secret_text", text: "do-not-print" },
    { name: "SessionDO", type: "durable_object_namespace", class_name: "SessionDO" },
  ];
  const shapes = bindingShapes(live);
  expect(JSON.stringify(shapes)).not.toContain("do-not-print");
  expect(inheritAll(shapes)).toEqual([{ type: "inherit", name: "ENCRYPTION_KEY" }, { type: "inherit", name: "SessionDO" }]);
  expect(bindingDifference(shapes, shapes)).toEqual([]);
  expect(bindingDifference(shapes, shapes.slice(1))).toEqual(["-ENCRYPTION_KEY:secret_text"]);
  expect(bindingDifference(shapes.slice(1), [...shapes, { name: "NEW", type: "plain_text" }])).toEqual(["+ENCRYPTION_KEY:secret_text", "+NEW:plain_text"]);
});

test("the stack identity is the only plain text read", () => {
  const bindings = [{ name: "ALCHEMY_STAGE", type: "plain_text", text: "prod" }];
  expect(plainTextValue(bindings, "ALCHEMY_STAGE")).toBe("prod");
  expect(() => plainTextValue(bindings, "ALCHEMY_STACK_NAME")).toThrow();
});

test("Durable Object exports and compatibility must be unchanged", () => {
  const a = liveDurableObjects({ SessionDO: { type: "durable-object", storage: "sqlite" }, Main: { type: "worker" } });
  expect(Object.keys(a)).toEqual(["SessionDO"]);
  expect(sameDurableObjects(a, liveDurableObjects({ SessionDO: { type: "durable-object", storage: "sqlite" } }))).toBe(true);
  expect(sameDurableObjects(a, liveDurableObjects({ Other: { type: "durable-object", storage: "sqlite" } }))).toBe(false);
  expect(() => liveDurableObjects(undefined)).toThrow();
  expect(sameCompatibility({ date: "d", flags: ["x", "y"] }, { date: "d", flags: ["y", "x"] })).toBe(true);
  expect(sameCompatibility({ date: "d" }, { date: "e" })).toBe(false);
});
