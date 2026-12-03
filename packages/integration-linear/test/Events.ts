import { AgentName, sessionKey } from "@sortie/core";
import type { HandoffResult, SessionEvent, SessionEventBody } from "@sortie/core";

export const handoff = (overrides: Partial<HandoffResult> = {}): HandoffResult => ({
  outcome: "completed",
  agent: AgentName.make("coder"),
  summary: "Did it.",
  repo: { owner: "acme", name: "api", baseBranch: "main" },
  branch: "agent/eng-42",
  headSha: "a".repeat(40),
  commits: 1,
  pushed: true,
  pullRequest: null,
  rescue: null,
  structured: null,
  cost: { usd: 0, turns: 1, estimated: true },
  durationSeconds: 1,
  vms: 1,
  error: null,
  ...overrides,
});

export const eventOf = (seq: number, body: SessionEventBody): SessionEvent => ({
  sessionKey: sessionKey({ source: "linear", tenantId: "org-1", externalSessionId: "sess-1" }),
  seq,
  at: 1_000_000 + seq,
  body,
  metadata: {},
});
