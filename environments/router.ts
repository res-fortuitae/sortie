import type { RoutingHints } from "@sortie/core";
import type { EnvironmentSpec } from "@sortie/runner/Environment";

const norm = (s: string) => s.trim().toLowerCase();

const repoSlug = (env: EnvironmentSpec) => norm(`${env.repo.owner}/${env.repo.name}`);

/** Accepts `owner/name`, `https://github.com/owner/name(.git)`, `git@github.com:owner/name.git`. */
export const normalizeRepository = (repository: string): string => {
  let r = repository.trim();
  r = r.replace(/^[a-z+]+:\/\/[^/]+\//i, "").replace(/^[^@\s]+@[^:]+:/, "");
  r = r.replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = r.split("/").filter((p) => p.length > 0);
  return norm(parts.slice(-2).join("/"));
};

/**
 * Build a router over a registry. Priority:
 * 1. explicit `hints.environment` (an environment id);
 * 2. a label `env:<id>`;
 * 3. `hints.repository` vs `match.repositories` or the environment's own repo;
 * 4. a label listed in `match.labels`;
 * 5. `hints.team` vs `match.teams`;
 * 6. the default environment.
 * Unknown ids in 1/2 fall through to the next rule.
 */
export const makeRouter = (
  registry: ReadonlyArray<EnvironmentSpec>,
  defaultId: string,
): ((hints: RoutingHints) => EnvironmentSpec) => {
  const byId = new Map(registry.map((env) => [norm(env.id), env] as const));
  const fallback = byId.get(norm(defaultId)) ?? registry[0];
  if (!fallback) throw new Error("environment registry is empty");

  return (hints) => {
    if (hints.environment) {
      const env = byId.get(norm(hints.environment));
      if (env) return env;
    }
    const labels = (hints.labels ?? []).map(norm);
    for (const label of labels) {
      if (label.startsWith("env:")) {
        const env = byId.get(label.slice(4).trim());
        if (env) return env;
      }
    }
    if (hints.repository) {
      const repo = normalizeRepository(hints.repository);
      const env =
        registry.find((e) => (e.match.repositories ?? []).some((r) => normalizeRepository(r) === repo)) ??
        registry.find((e) => repoSlug(e) === repo);
      if (env) return env;
    }
    if (labels.length > 0) {
      const env = registry.find((e) => (e.match.labels ?? []).some((l) => labels.includes(norm(l))));
      if (env) return env;
    }
    if (hints.team) {
      const team = norm(hints.team);
      const env = registry.find((e) => (e.match.teams ?? []).some((t) => norm(t) === team));
      if (env) return env;
    }
    return fallback;
  };
};
