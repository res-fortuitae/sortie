import { expect, test } from "bun:test";
import { postgres, type Scheduler } from "@vercel/board/backend-postgres";
import { boardTimerCapabilities, initializeBoardTimers, requireCustomBoardScheduler, UnsupportedBoardScheduler } from "../src/Scheduler.ts";

test("the pinned public Scheduler shape cannot register an invented custom queue", () => {
  const fake: Scheduler = Object.assign(async () => new Response(null, { status: 204 }), { __boardScheduler: true as const });
  // No connection is attempted: postgres immediately requires its factory's private attach symbol.
  expect(() => postgres({ scheduler: fake, blob: { put: async () => {}, get: async () => null } })).toThrow(TypeError);
  expect(requireCustomBoardScheduler).toThrow(UnsupportedBoardScheduler);
  expect(boardTimerCapabilities.customPostgresScheduler).toBe(false);
});

test("startup invokes a normal public read to begin catch-up, without claiming awaited durable recovery", async () => {
  let calls = 0;
  await initializeBoardTimers({ schedules: async (query) => {
    expect(query).toEqual({});
    calls++;
    return [];
  } });
  expect(calls).toBe(1);
  expect(boardTimerCapabilities.awaitableRearm).toBe(false);
});

test("startup storage errors propagate instead of reporting successful initialization", async () => {
  await expect(initializeBoardTimers({ schedules: async () => { throw new Error("unavailable"); } })).rejects.toThrow("unavailable");
});
