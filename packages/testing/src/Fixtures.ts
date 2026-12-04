import { type AgentBundle, AgentName, type AgentSpec, SandboxId, type SessionKey, sessionKey, type StartRequest } from "@sortie/core";
import * as Redacted from "effect/Redacted";

export const testSessionKey: SessionKey = sessionKey({ source: "http", tenantId: "board", externalSessionId: "ses-1" });
export const testSandboxId: SandboxId = SandboxId.make("sbx_1");

/** A read-only agent that may push (so every engine path is reachable). */
export const makeAgentSpec = (overrides: Partial<AgentSpec> = {}): AgentSpec => ({
  name: AgentName.make("tester"),
  description: "Test agent.",
  environment: "sample",
  model: "sonnet",
  auth: "subscription",
  tools: { builtin: ["Read"], allow: ["Read"], deny: [] },
  mcp: {},
  subagents: {},
  permissionMode: "dontAsk",
  repoConfig: "text",
  handoffs: [],
  git: { push: true, openPullRequest: true },
  repositories: [],
  limits: {},
  ...overrides,
});

export const makeAgentBundle = (
  spec: Partial<AgentSpec> = {},
  overrides: Partial<Omit<AgentBundle, "spec">> = {},
): AgentBundle => ({
  spec: makeAgentSpec(spec),
  instructions: "Test instructions.",
  skills: {},
  outputSchema: null,
  hash: "0".repeat(64),
  ...overrides,
});

/** Session `linear_s1`, subscription auth. */
export const makeStartRequest = (overrides: Partial<StartRequest> = {}): StartRequest => ({
  sessionKey: "linear_s1",
  controlUrl: "wss://worker.example/vm/linear_s1/ws",
  sessionToken: Redacted.make("tok"),
  repo: {
    cloneUrl: "https://worker.example/git/linear_s1/acme/sample.git",
    baseBranch: "main",
    branch: "agent/eng-1",
    workdir: "/tmp",
  },
  git: { authorName: "Agent", authorEmail: "agent@example.com", coAuthors: ["Jane <jane@example.com>"] },
  agent: {
    bundle: makeAgentBundle(),
    auth: { _tag: "oauth", token: Redacted.make("oauth-token") },
    prompt: "# ENG-1 Add a button",
    systemPromptAppend: "append",
    model: "claude-sonnet",
    maxBudgetUsd: 5,
    maxTurns: 20,
  },
  mcp: [],
  previousTurns: [],
  rescueUrl: "https://worker.example/rescue/linear_s1",
  checkpointSeconds: null,
  setupCommands: [],
  ...overrides,
});
