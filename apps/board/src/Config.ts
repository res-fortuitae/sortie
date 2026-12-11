/**
 * Runtime configuration, read once from the process environment. Errors name variables, never values.
 * No file is ever loaded here: the service manager supplies the environment.
 */
import * as Redacted from "effect/Redacted";

export interface SlackConfig {
  readonly signingSecret: Redacted.Redacted<string>;
  readonly botToken: Redacted.Redacted<string>;
  /** Slack workspace IDs (`T…`) whose events are considered at all. */
  readonly teamIds: ReadonlySet<string>;
  /** Slack user IDs (`U…`) whose words are owner instructions, within those workspaces. */
  readonly ownerUserIds: ReadonlySet<string>;
}

export interface BoardConfig {
  /** Board's own tables (public schema of this database). */
  readonly boardDatabaseUrl: Redacted.Redacted<string>;
  /** Coordinator and bridge tables; defaults to the Board database. */
  readonly coordinatorDatabaseUrl: Redacted.Redacted<string>;
  /** Derives claim tokens and MCP bearers. Not a Sortie signing key. */
  readonly listenerSecret: Redacted.Redacted<string>;
  readonly sortie: { readonly url: string; readonly keyId: string; readonly secret: Redacted.Redacted<string> };
  /** HTTPS origin of the public machine gateway (Cloudflare Tunnel). Callback and MCP URLs live under it. */
  readonly publicUrl: string;
  /** HTTPS origin Tailscale Serve presents for the private listener. */
  readonly privateUrl: string;
  readonly privateHost: string;
  readonly privatePort: number;
  readonly publicPort: number;
  /** Lowercase Tailscale login of the only person who may use the private listener. */
  readonly ownerLogin: string;
  /** The coordinator's owner: `tailscale:user:<login>`. Every verified owner identity maps to it. */
  readonly ownerActor: string;
  /** Board actors whose tasks and replies are owner instructions (exact actor IDs). */
  readonly ownerActors: ReadonlySet<string>;
  readonly defaultRepository: string | null;
  /** Private attachment directory (mode 0700). */
  readonly directory: string;
  /** Board channel where owner-created tasks become features. */
  readonly intakeChannel: string;
  /** Zero (the default) disables the cap on live sessions. */
  readonly maxActiveSessions: number;
  /** Zero disables the rolling daily dispatch cap. */
  readonly maxDispatchesPerDay: number;
  /**
   * When set, sessions are created at this depth: equal to the deployment's maximum, so any handoff a
   * session attempts exceeds it. Unset: depth 0 and agent handoffs remain possible.
   */
  readonly handoffFenceDepth: number | null;
  /** A read-only Sortie agent for Hugo's research stage. Unset: research proceeds on planner evidence alone. */
  readonly researchHugoAgent: string | null;
  /** The read-only Sortie agent for the planner's research stage (the writer-capable `planner` is refused). */
  readonly researchPlannerAgent: string;
  /** Add the former fixed reviewers to every plan (tests and deployments that want them). Default off. */
  readonly fixedReviewGates?: boolean;
  readonly slack: SlackConfig | null;
  /**
   * Re-evaluate features held by the fixed-pipeline coordinator without a typed reason (one automatic re-ask each).
   * Off by default: on upgrade such features show "re-evaluating" and wait until this is enabled.
   */
  readonly reevaluateLegacy: boolean;
  /**
   * `drain` is the rollout kill switch: no new feature is started and no new session is created or resumed (those
   * effects stay queued, nothing is dropped); running sessions finish and report, and stop, cancel, status, notes and
   * the pinned status keep working. `on` (default) dispatches normally.
   */
  readonly dispatch: "on" | "drain";
}

export type ConfigResult =
  | { readonly ok: true; readonly config: BoardConfig }
  | { readonly ok: false; readonly missing: readonly string[]; readonly invalid: readonly string[] };

export const LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,127}$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const AGENT = /^[a-z][a-z0-9-]{0,63}$/;

const list = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((item) => item.trim()).filter((item) => item !== "");

export const parseConfig = (env: Readonly<Record<string, string | undefined>>): ConfigResult => {
  const missing: string[] = [];
  const invalid: string[] = [];
  const required = (name: string): string => {
    const value = env[name]?.trim() ?? "";
    if (value === "") missing.push(name);
    return value;
  };
  const optional = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === "" ? undefined : value;
  };
  const httpsOrigin = (name: string, value: string): URL | null => {
    if (value === "") return null;
    const url = URL.parse(value);
    if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
      invalid.push(name);
      return null;
    }
    return url;
  };
  const port = (name: string, fallback: number): number => {
    const raw = optional(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 65535) invalid.push(name);
    return value;
  };

  const boardDatabaseUrl = required("BOARD_DATABASE_URL");
  const coordinatorDatabaseUrl = optional("BOARD_COORDINATOR_DATABASE_URL") ?? boardDatabaseUrl;
  const listenerSecret = required("BOARD_LISTENER_SECRET");
  if (listenerSecret !== "" && listenerSecret.length < 32) invalid.push("BOARD_LISTENER_SECRET");
  const sortieUrl = required("BOARD_SORTIE_URL");
  const sortieOrigin = httpsOrigin("BOARD_SORTIE_URL", sortieUrl);
  const keyId = required("BOARD_SORTIE_KEY_ID");
  const keySecret = required("BOARD_SORTIE_HTTP_KEY_SECRET");
  const publicOrigin = httpsOrigin("BOARD_PUBLIC_URL", required("BOARD_PUBLIC_URL"));
  const privateOrigin = httpsOrigin("BOARD_PRIVATE_URL", required("BOARD_PRIVATE_URL"));
  const ownerLogin = required("BOARD_OWNER_LOGIN").toLowerCase();
  if (ownerLogin !== "" && !LOGIN.test(ownerLogin)) invalid.push("BOARD_OWNER_LOGIN");
  const extraActors = list(env["BOARD_OWNER_ACTORS"]);
  if (extraActors.some((actor) => actor.length > 512 || /\s/.test(actor))) invalid.push("BOARD_OWNER_ACTORS");
  const defaultRepository = optional("BOARD_DEFAULT_REPOSITORY") ?? null;
  if (defaultRepository !== null && !REPOSITORY.test(defaultRepository)) invalid.push("BOARD_DEFAULT_REPOSITORY");
  const directory = required("BOARD_DIRECTORY");
  if (directory !== "" && !directory.startsWith("/")) invalid.push("BOARD_DIRECTORY");
  const intakeChannel = optional("BOARD_INTAKE_CHANNEL") ?? "features";
  if (!/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(intakeChannel)) invalid.push("BOARD_INTAKE_CHANNEL");
  const fence = optional("BOARD_SORTIE_HANDOFF_FENCE_DEPTH");
  const handoffFenceDepth = fence === undefined ? null : Number(fence);
  if (handoffFenceDepth !== null && (!Number.isInteger(handoffFenceDepth) || handoffFenceDepth < 1 || handoffFenceDepth > 1000)) invalid.push("BOARD_SORTIE_HANDOFF_FENCE_DEPTH");
  const researchHugoAgent = optional("BOARD_RESEARCH_HUGO_AGENT") ?? null;
  if (researchHugoAgent !== null && (!AGENT.test(researchHugoAgent) || researchHugoAgent === "hugo")) invalid.push("BOARD_RESEARCH_HUGO_AGENT");

  const researchPlannerAgent = optional("BOARD_RESEARCH_PLANNER_AGENT") ?? "planner-research";
  if (!AGENT.test(researchPlannerAgent) || researchPlannerAgent === "planner") invalid.push("BOARD_RESEARCH_PLANNER_AGENT");

  // Slack is all-or-nothing: a partial configuration must not silently accept unsigned or unowned events.
  const slackNames = ["BOARD_SLACK_SIGNING_SECRET", "BOARD_SLACK_BOT_TOKEN", "BOARD_SLACK_TEAM_IDS", "BOARD_SLACK_OWNER_USER_IDS"] as const;
  const slackGiven = slackNames.filter((name) => optional(name) !== undefined);
  let slack: SlackConfig | null = null;
  if (slackGiven.length > 0) {
    for (const name of slackNames) if (optional(name) === undefined) missing.push(name);
    const teamIds = list(env["BOARD_SLACK_TEAM_IDS"]);
    const ownerUserIds = list(env["BOARD_SLACK_OWNER_USER_IDS"]);
    if (teamIds.some((id) => !/^[TE][A-Z0-9]{2,31}$/.test(id))) invalid.push("BOARD_SLACK_TEAM_IDS");
    if (ownerUserIds.some((id) => !/^[UW][A-Z0-9]{2,31}$/.test(id))) invalid.push("BOARD_SLACK_OWNER_USER_IDS");
    if (slackGiven.length === slackNames.length) {
      slack = {
        signingSecret: Redacted.make(optional("BOARD_SLACK_SIGNING_SECRET")!),
        botToken: Redacted.make(optional("BOARD_SLACK_BOT_TOKEN")!),
        teamIds: new Set(teamIds),
        ownerUserIds: new Set(ownerUserIds),
      };
    }
  }

  const privatePort = port("BOARD_PRIVATE_PORT", 4100);
  const publicPort = port("BOARD_PUBLIC_PORT", 4200);
  if (privatePort === publicPort) invalid.push("BOARD_PUBLIC_PORT");
  const activeRaw = optional("BOARD_MAX_ACTIVE_SESSIONS");
  const maxActiveSessions = activeRaw === undefined ? 0 : Number(activeRaw);
  if (!Number.isInteger(maxActiveSessions) || maxActiveSessions < 0) invalid.push("BOARD_MAX_ACTIVE_SESSIONS");
  const dailyRaw = optional("BOARD_MAX_DISPATCHES_PER_DAY");
  const maxDispatchesPerDay = dailyRaw === undefined ? 0 : Number(dailyRaw);
  if (!Number.isInteger(maxDispatchesPerDay) || maxDispatchesPerDay < 0 || maxDispatchesPerDay > 10_000) invalid.push("BOARD_MAX_DISPATCHES_PER_DAY");
  const reevaluation = optional("BOARD_LEGACY_REEVALUATION") ?? "off";
  if (reevaluation !== "on" && reevaluation !== "off") invalid.push("BOARD_LEGACY_REEVALUATION");
  const dispatch = optional("BOARD_DISPATCH") ?? "on";
  if (dispatch !== "on" && dispatch !== "drain") invalid.push("BOARD_DISPATCH");

  if (missing.length > 0 || invalid.length > 0 || sortieOrigin === null || publicOrigin === null || privateOrigin === null) {
    return { ok: false, missing, invalid };
  }
  const ownerActor = `tailscale:user:${ownerLogin}`;
  return {
    ok: true,
    config: {
      boardDatabaseUrl: Redacted.make(boardDatabaseUrl),
      coordinatorDatabaseUrl: Redacted.make(coordinatorDatabaseUrl),
      listenerSecret: Redacted.make(listenerSecret),
      sortie: { url: sortieOrigin.origin, keyId, secret: Redacted.make(keySecret) },
      publicUrl: publicOrigin.origin,
      privateUrl: privateOrigin.origin,
      privateHost: privateOrigin.host.toLowerCase(),
      privatePort,
      publicPort,
      ownerLogin,
      ownerActor,
      ownerActors: new Set([ownerActor, ...extraActors]),
      defaultRepository,
      directory,
      intakeChannel,
      maxActiveSessions,
      maxDispatchesPerDay,
      handoffFenceDepth,
      researchHugoAgent,
      researchPlannerAgent,
      slack,
      reevaluateLegacy: reevaluation === "on",
      dispatch: dispatch === "drain" ? "drain" : "on",
    },
  };
};
