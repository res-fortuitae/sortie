/** Which repository a session works in. Pure. */
import type { AgentBundle, RepoRef, SessionStarted } from "@sortie/core";
import { isBranchName, normalizeRepository } from "../Prompt.ts";
import type { SessionEnvironment } from "../services.ts";

/** The repository a session works in, or why it may not. */
export const resolveRepository = (
  bundle: AgentBundle,
  environment: SessionEnvironment,
  hints: SessionStarted["hints"],
): RepoRef | { readonly refused: string } => {
  const own = `${environment.repo.owner}/${environment.repo.name}`.toLowerCase();
  const baseBranch = hints.baseBranch ?? environment.repo.baseBranch;
  if (!isBranchName(baseBranch)) return { refused: `"${baseBranch}" is not a branch name.` };
  const asked = hints.repository === undefined ? own : normalizeRepository(hints.repository);
  if (asked === own) return { ...environment.repo, baseBranch };
  const refused = { refused: `Agent "${bundle.spec.name}" may not work in "${hints.repository}".` };
  if (!REPOSITORY.test(asked)) return refused;
  const [askedOwner = "", askedName = ""] = asked.split("/");
  const allowed = bundle.spec.repositories.find((repository) => grants(repository.toLowerCase(), askedOwner, askedName));
  if (allowed === undefined) return refused;
  const [owner = askedOwner, name = askedName] = allowed.split("/");
  // A wildcard grant names no repository: the one asked for is used as written (GitHub ignores case).
  return name === "*" ? { owner, name: askedName, baseBranch } : { owner, name, baseBranch };
};

/** `owner/name`, where neither part is `.` or `..`. */
const REPOSITORY = /^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/;

/** Whether a grant (`owner/name` or `owner/*`, lower case) covers the repository. */
const grants = (grant: string, owner: string, name: string): boolean => {
  const [grantOwner, grantName] = grant.split("/");
  return grantOwner === owner && (grantName === "*" || grantName === name);
};

/** A repository other than the environment's is never checked out over the baked one. */
export const workdirOf = (environment: SessionEnvironment, repo: RepoRef): string =>
  repo.owner === environment.repo.owner && repo.name === environment.repo.name
    ? environment.workdir
    : `${environment.workdir.replace(/\/[^/]*$/, "")}/${repo.owner}-${repo.name}`;
