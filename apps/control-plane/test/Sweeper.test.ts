import { describe, expect, test } from "bun:test";
import { DEADLINE_GRACE_MS, judge, STARTUP_GRACE_MS } from "../src/Sweeper.ts";

const now = Date.now();

describe("sweeper verdicts", () => {
  const registered = [{ sessionKey: "s1", sandboxId: "vm-1", envId: "sample", deadline: now - DEADLINE_GRACE_MS - 1 }];

  test("terminates unregistered VMs after the startup grace", () => {
    expect(
      judge(
        [
          { sandboxId: "vm-orphan", state: "RUNNING", startedAt: now - STARTUP_GRACE_MS - 1 },
          { sandboxId: "vm-young", state: "PENDING", startedAt: now - 1000 },
        ],
        [],
        now,
      ),
    ).toEqual([{ sandboxId: "vm-orphan", reason: "orphan" }]);
  });

  test("terminates registered VMs past deadline + grace, ignores terminated ones", () => {
    expect(
      judge(
        [
          { sandboxId: "vm-1", state: "RUNNING", startedAt: now - 5 * 3600_000 },
          { sandboxId: "vm-gone", state: "TERMINATED", startedAt: now - 9 * 3600_000 },
        ],
        registered,
        now,
      ),
    ).toEqual([{ sandboxId: "vm-1", reason: "overdue", sessionKey: "s1" }]);
  });

  test("leaves healthy registered VMs alone", () => {
    expect(
      judge(
        [{ sandboxId: "vm-1", state: "SUSPENDED", startedAt: now }],
        [{ ...registered[0]!, deadline: now + 60_000 }],
        now,
      ),
    ).toEqual([]);
  });
});
