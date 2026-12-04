/** Looking into the fake GitHub's bare repository. */
import * as Effect from "effect/Effect";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedGitEnv } from "../../apps/fakes/src/index.ts";
import { World } from "./world.ts";

const repo = World.pipe(Effect.map(({ github }) => join(github.state.gitRoot, "acme", "sample.git")));

export const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const child = Bun.spawn(["git", ...args], { cwd, env: isolatedGitEnv(), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { ok: (await child.exited) === 0, out: out.trim(), err };
  });

export const fileAt = (ref: string, file: string) =>
  repo.pipe(Effect.flatMap((dir) => git(dir, "show", `${ref}:${file}`)), Effect.map(({ out }) => out));

export const commitsOn = (ref: string) =>
  repo.pipe(
    Effect.flatMap((dir) => git(dir, "log", "--format=%an|%s", `main..${ref}`)),
    Effect.map(({ ok, out }) => (ok && out !== "" ? out.split("\n") : [])),
  );

/** As branch protection does. */
export const refusePushes = repo.pipe(
  Effect.map((dir) => {
    const hook = join(dir, "hooks", "pre-receive");
    mkdirSync(join(dir, "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'protected branch hook declined' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
  }),
);
export { repo };
