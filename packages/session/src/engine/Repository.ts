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
  const allowed = bundle.spec.repositories.find((repository) => repository.toLowerCase() === asked);
  const [owner, name] = allowed?.split("/") ?? [];
  return owner !== undefined && name !== undefined
    ? { owner, name, baseBranch }
    : { refused: `Agent "${bundle.spec.name}" may not work in "${hints.repository}".` };
};

/** A repository other than the environment's is never checked out over the baked one. */
export const workdirOf = (environment: SessionEnvironment, repo: RepoRef): string =>
  repo.owner === environment.repo.owner && repo.name === environment.repo.name
    ? environment.workdir
    : `${environment.workdir.replace(/\/[^/]*$/, "")}/${repo.owner}-${repo.name}`;
