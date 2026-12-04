import { describe, expect, test } from "bun:test";
import { normalizeState } from "../src/Sandboxes.ts";
import { vmStateVerdict } from "../src/SessionModel.ts";

describe("Boat sandbox states", () => {
  test("map onto the control plane's vocabulary", () => {
    for (const s of ["init", "provisioning", "provisioned", "cloning"]) expect(normalizeState(s)).toBe("PENDING");
    for (const s of ["ready", "idle", "running"]) expect(normalizeState(s)).toBe("RUNNING");
    expect(normalizeState("archiving")).toBe("SUSPENDING");
    expect(normalizeState("archived")).toBe("SUSPENDED");
    expect(normalizeState("error")).toBe("FAILED");
    expect(normalizeState("cancelled")).toBe("FAILED");
    expect(normalizeState("something-new")).toBe("PENDING");
  });

  test("a stopped sandbox is resumed, an errored one is gone, a starting one counts", () => {
    expect(vmStateVerdict(normalizeState("archived"))).toBe("resume");
    expect(vmStateVerdict(normalizeState("archiving"))).toBe("resume");
    expect(vmStateVerdict(normalizeState("error"))).toBe("gone");
    expect(vmStateVerdict("TERMINATED")).toBe("gone"); // a deleted sandbox (404)
    expect(vmStateVerdict(normalizeState("provisioning"))).toBe("count");
    expect(vmStateVerdict(normalizeState("running"))).toBe("count");
  });
});
