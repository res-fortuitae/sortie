import { expect, test } from "bun:test";
import { startLimitResetAt } from "../src/index.ts";

const BOAT = "You used all 60 sandbox starts included in the last hour.\nYour running sandboxes keep running. New ones can start again at 21:26 UTC.\nThen try again.";
const at = (iso: string) => Date.parse(iso);

test("Boat's start limit resets at the time its message names, just after it", () => {
  expect(startLimitResetAt(BOAT, at("2026-12-08T20:58:00Z"))).toBe(at("2026-12-08T21:26:30Z"));
  // The named time already passed today: it is tomorrow's.
  expect(startLimitResetAt(BOAT.replace("21:26", "00:05"), at("2026-12-08T23:50:00Z"))).toBe(at("2026-12-09T00:05:30Z"));
  // A message that names no time: the next full hour.
  expect(startLimitResetAt("You used all 60 sandbox starts included in the last hour.", at("2026-12-08T20:58:00Z"))).toBe(at("2026-12-08T21:00:30Z"));
});
