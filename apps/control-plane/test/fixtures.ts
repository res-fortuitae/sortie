import type { Link, Reporter } from "@sortie/core";
import * as Effect from "effect/Effect";
import { effectiveLimits, type SessionRecord } from "../src/SessionModel.ts";

export const T0 = Date.UTC(2026, 10, 18, 12, 0, 0);

export const makeRecord = (overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  key: "linear_sess-1",
  source: "linear",
  tenantId: "org_1",
  externalSessionId: "sess-1",
  status: "queued",
  requester: { id: "user_1", name: "Ada Lovelace", email: "ada@example.com" },
  task: { title: "Fix the login bug", body: "Users cannot log in.", identifier: "ENG-42", url: "https://linear.app/x/ENG-42" },
  hints: {},
  meta: {},
  origin: "http://localhost:1337",
  envId: "sample",
  repo: { owner: "acme", name: "app", baseBranch: "main" },
  branch: "agent/eng-42",
  limits: effectiveLimits(),
  vm: null,
  tokenHash: null,
  queuedPrompts: [],
  prUrl: null,
  prNumber: null,
  pendingTurns: 0,
  costUsd: 0,
  vmCostUsd: 0,
  provisions: 0,
  createdAt: T0,
  updatedAt: T0,
  provisionStartedAt: null,
  lastActivityAt: T0,
  lastInteractionAt: T0,
  stopRequestedAt: null,
  stopReason: null,
  lastKeepaliveAt: null,
  keepaliveFailures: 0,
  error: null,
  ...overrides,
});

export type Recorded =
  | { readonly kind: "thought"; readonly text: string; readonly ephemeral: boolean }
  | { readonly kind: "action"; readonly action: string; readonly parameter: string; readonly result?: string }
  | { readonly kind: "response"; readonly markdown: string }
  | { readonly kind: "error"; readonly markdown: string }
  | { readonly kind: "requestAuth"; readonly url: string; readonly providerName: string }
  | { readonly kind: "addLink"; readonly link: Link };

/** A Reporter that records every call (optionally failing them). */
export const recordingReporter = (options: { readonly failing?: boolean } = {}) => {
  const calls: Recorded[] = [];
  const record = (entry: Recorded) =>
    Effect.suspend(() => {
      calls.push(entry);
      return options.failing ? Effect.die(new Error("reporter down")) : Effect.void;
    });
  const reporter: Reporter = {
    thought: (text, opts) => record({ kind: "thought", text, ephemeral: opts?.ephemeral ?? false }),
    action: (action, parameter, result) =>
      record(result === undefined ? { kind: "action", action, parameter } : { kind: "action", action, parameter, result }),
    response: (markdown) => record({ kind: "response", markdown }),
    error: (markdown) => record({ kind: "error", markdown }),
    requestAuth: (prompt) => record({ kind: "requestAuth", url: prompt.url, providerName: prompt.providerName }),
    addLink: (link) => record({ kind: "addLink", link }),
  };
  return { reporter, calls };
};
