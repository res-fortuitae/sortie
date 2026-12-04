import { AgentRegistry, StartRequestJson, type StartRequest } from "@sortie/core";
import { RUNNER_ENTRY } from "@sortie/runner/Sandbox";
import { makeStartRequest } from "@sortie/testing";
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerAgents } from "../../agents/index.ts";
import { bundleRunner } from "../../environments/runner-bundle.ts";
import { dockerfile, tooling } from "./image.ts";
import { type Call, modelResponse } from "./model.ts";

const dockerReady = Bun.env.SORTIE_CONTAINER_TEST === "1" && Bun.which("docker") !== null
  && Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).success;

const command = async (args: string[], input?: string) => {
  const child = Bun.spawn(args, {
    stdout: "pipe", stderr: "pipe", ...(input === undefined ? {} : { stdin: new Response(input).body! }),
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exit !== 0) throw new Error(`${args.join(" ")} exited ${exit}\n${stdout}\n${stderr}`);
  return stdout.trim();
};
const docker = (...args: string[]) => command(["docker", ...args]);
const workdir = "/home/user/workspace/sample";
const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`;
const sessionBearer = "sortie_container_session_fixture";
const modelKey = "sortie_container_model_fixture";
const oauthFixture = "sk-ant-oat01-sortie_container_oauth_fixture";
const procCanary = `if printenv | grep -qE 'CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|GIT_CONFIG_VALUE_[0-9]+=Authorization'; then echo ENV_LEAK; exit 1; fi
for entry in /proc/[0-9]*/environ; do
  if [ -r "$entry" ] && grep -aqE 'CLAUDE_CODE_OAUTH_TOKEN=|ANTHROPIC_API_KEY=|sortie_container_session'_'fixture' "$entry"; then echo PROC_LEAK; exit 1; fi
done
echo ISOLATION_PROBE_OK`;

const homeFixture = [
  "mkdir -p ~/.claude/skills/home-skill",
  "echo HOME_NOTES_CANARY > ~/CLAUDE.md",
  "echo HOME_SETTINGS_NOTES_CANARY > ~/.claude/CLAUDE.md",
  `printf '%s' '${skill("home-skill", "HOME_SKILL_CANARY")}' > ~/.claude/skills/home-skill/SKILL.md`,
  "cp -R /fixtures/sample.git /tmp/sample.git",
  "cp -R /fixtures/source.git /tmp/source.git",
  "chmod -R u+w /tmp/sample.git /tmp/source.git",
  `exec tini -s -g -- node ${RUNNER_ENTRY}`,
].join("\n");

const Wire = Schema.Struct({ _tag: Schema.String, seq: Schema.optionalKey(Schema.Number) });
const decodeWire = Schema.decodeUnknownSync(Schema.fromJsonString(Wire));
const encodeStart = Schema.encodeSync(StartRequestJson);

test.skipIf(!dockerReady)("bundled runner confines agent context and can run isolated Bash", async () => {
  const temp = mkdtempSync(join(tmpdir(), "sortie-container-"));
  const image = `sortie-container:${crypto.randomUUID()}`;
  const fixtures = join(temp, "fixtures");
  const build = join(temp, "build");
  mkdirSync(join(build, "tooling"), { recursive: true });
  mkdirSync(fixtures);
  const containers: string[] = [];
  const runs = new Map<string, {
    readonly calls: ReadonlyArray<Call>;
    readonly frames: string[];
    readonly requests: string[];
    readonly finished: ReturnType<typeof Promise.withResolvers<void>>;
  }>();
  const fake = Bun.serve<string>({
    hostname: "0.0.0.0",
    port: 0,
    async fetch(req, server) {
      const [, id, ...route] = new URL(req.url).pathname.split("/");
      const run = id === undefined ? undefined : runs.get(id);
      if (run === undefined || id === undefined) return new Response(null, { status: 404 });
      if (route[0] === "control") {
        if (req.headers.get("authorization") !== `Bearer ${sessionBearer}`) return new Response(null, { status: 401 });
        if (server.upgrade(req, { data: id })) return;
      }
      if (route.join("/") === "v1/messages" && !new URL(req.url).searchParams.has("count_tokens")) {
        const authenticated = id === "coder"
          ? req.headers.get("authorization") === `Bearer ${oauthFixture}`
          : req.headers.get("x-api-key") === modelKey;
        if (!authenticated) return new Response(null, { status: 401 });
        const body: unknown = await req.json();
        run.requests.push(JSON.stringify(body));
        return modelResponse(body, run.calls);
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(ws, input) {
        const run = runs.get(ws.data)!;
        const text = String(input);
        const { _tag, seq } = decodeWire(text);
        run.frames.push(text);
        if (seq !== undefined) ws.send(JSON.stringify({ _tag: "Ack", ack: seq }));
        if (_tag === "Failed" || _tag === "TurnCompleted") run.finished.resolve();
      },
    },
  });
  try {
    writeFileSync(join(build, "Dockerfile"), dockerfile);
    for (const { name, command: script } of tooling) writeFileSync(join(build, "tooling", name), script);
    writeFileSync(join(build, "claude-fixture"), [
      "#!/bin/sh",
      `export ANTHROPIC_BASE_URL=http://host.docker.internal:${fake.port}/coder`,
      'exec /home/user/.sortie/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude "$@"',
    ].join("\n"), { mode: 0o755 });
    writeFileSync(join(build, "runner.mjs"), await Effect.runPromise(bundleRunner));
    const bundles = await Effect.runPromise(Effect.gen(function* () {
      const registry = yield* AgentRegistry;
      return yield* Effect.forEach(registry.list, ({ name }) => registry.get(name));
    }).pipe(Effect.provide(layerAgents)));

    for (const kind of ["sample", "source"]) {
      const repo = join(temp, kind);
      mkdirSync(join(repo, ".claude", "skills", "repo-skill"), { recursive: true });
      mkdirSync(join(repo, "agents"));
      writeFileSync(join(repo, ".claude", "skills", "repo-skill", "SKILL.md"), skill("repo-skill", "REPO_SKILL_CANARY"));
      writeFileSync(join(repo, "CLAUDE.md"), "REPO_NOTES_CANARY\n");
      writeFileSync(join(repo, "AGENTS.md"), "REPO_AGENTS_CANARY\n");
      writeFileSync(join(repo, "agents", "package.json"), JSON.stringify({ name: kind === "source" ? "@sortie/agents" : "ordinary-agents" }));
      const git = (...args: string[]) => command(["git", "-C", repo, ...args]);
      await git("init", "-q", "--initial-branch=main");
      await git("add", ".");
      await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "GIT_FIXTURE_COMMIT");
      await git("clone", "-q", "--bare", ".", join(fixtures, `${kind}.git`));
    }
    await docker("build", "-t", image, build);
    const permissive = [
      "--security-opt", "seccomp=unconfined",
      "--security-opt", "systempaths=unconfined",
      "--security-opt", `apparmor=${Bun.env.SORTIE_CONTAINER_APPARMOR ?? "unconfined"}`,
      "--cap-add", "SYS_ADMIN",
    ];
    await docker("run", "--rm", ...permissive, image, "/bin/sh", "/tmp/tooling/verify");

    const run = async (id: string, bundle: StartRequest["agent"]["bundle"], options: {
      readonly isolated: boolean;
      readonly source?: boolean;
      readonly calls?: ReadonlyArray<Call>;
    }) => {
      const data = { calls: options.calls ?? [], frames: [] as string[], requests: [] as string[], finished: Promise.withResolvers<void>() };
      runs.set(id, data);
      const host = `host.docker.internal:${fake.port}`;
      const request = makeStartRequest({
        sessionKey: id,
        controlUrl: `ws://${host}/${id}/control`,
        sessionToken: Redacted.make(sessionBearer),
        repo: { cloneUrl: options.source ? "file:///tmp/source.git" : "file:///tmp/sample.git", baseBranch: "main", branch: "sortie/test", workdir },
        agent: {
          bundle, auth: id === "coder"
            ? { _tag: "oauth", token: Redacted.make(oauthFixture) }
            : { _tag: "api_key", baseUrl: `http://${host}/${id}`, key: Redacted.make(modelKey) },
          prompt: "Run the container isolation checks.", systemPromptAppend: "",
          model: "claude-haiku-5-5", maxBudgetUsd: 5, maxTurns: 30,
        },
      });
      const container = await docker("run", "-d", ...(options.isolated ? permissive : []),
        "--dns", "127.0.0.1", "--add-host", "host.docker.internal:host-gateway",
        ...(id === "coder" ? ["-e", "CLAUDE_CODE_EXECUTABLE=/tmp/claude-fixture"] : []), "-v", `${fixtures}:/fixtures:ro`,
        image, "/bin/sh", "-ec", homeFixture);
      containers.push(container);
      try {
        await command(["docker", "exec", "-i", container, "curl", "--retry", "8", "--retry-connrefused",
          "--max-time", "10", "-fsS", "-H", "Content-Type: application/json", "--data-binary", "@-", "http://127.0.0.1:8080/start"],
        encodeStart(request));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            data.finished.promise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Runner emitted no terminal event.")), 60_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return { container, frames: data.frames.join("\n"), requests: data.requests };
      } catch (error) {
        throw new Error(`Container ${id} failed: ${String(error)}\n${data.frames.join("\n")}\n${await docker("logs", container)}`);
      }
    };

    for (const bundle of bundles) {
      const { name } = bundle.spec;
      const ownSkill = Object.keys(bundle.skills)[0]?.split("/")[0];
      expect(ownSkill).toBeDefined();
      const ownSkillPath = `${ownSkill}/SKILL.md`;
      const other = bundles.find((item) => item.spec.name !== name)!;
      const otherSkill = Object.keys(other.skills)[0]!.split("/")[0];
      const ownInstructions = `INSTRUCTIONS_CANARY_${name}`;
      const ownContent = `SKILL_BODY_CANARY_${name}`;
      const canaryBundle = {
        ...bundle,
        instructions: `${bundle.instructions}\n${ownInstructions}`,
        skills: { ...bundle.skills, [ownSkillPath]: `${bundle.skills[ownSkillPath]}\n${ownContent}\n` },
      };
      const bash = name === "coder"
        ? `git log --oneline && printf '%s\\n' CODER_WRITE > verification.txt\n${procCanary}`
        : "git log --oneline";
      const { container, frames, requests } = await run(name, canaryBundle, {
        isolated: true,
        calls: [
          { name: "Skill", input: { skill: `${name}:${ownSkill}` } },
          { name: "Skill", input: { skill: `${other.spec.name}:${otherSkill}` } },
          { name: "Skill", input: { skill: "repo-skill" } },
          { name: "Skill", input: { skill: "home-skill" } },
          { name: "Bash", input: { command: bash } },
        ],
      });
      expect(frames).not.toContain('"_tag":"Failed"');
      expect(frames).toContain('"_tag":"TurnCompleted"');
      expect(frames).toContain("GIT_FIXTURE_COMMIT");
      const refused = frames.split("\n").filter((line) => /Unknown skill|not granted|not allowed/i.test(line));
      for (const foreign of [`${other.spec.name}:${otherSkill}`, "repo-skill", "home-skill"]) {
        expect(refused.some((line) => line.includes(foreign))).toBe(true);
      }
      if (name === "coder") {
        const probe = frames.split("\n").find((line) => line.includes('"tool":"Bash"') && line.includes('"result":'));
        expect(probe).toContain('ISOLATION_PROBE_OK"');
        expect(probe?.includes("Error: Exit code")).toBe(false);
        expect(await docker("exec", container, "cat", `${workdir}/verification.txt`)).toBe("CODER_WRITE");
      }
      expect(await docker("exec", container, "find", "/home/user/.sortie/agents", "-name", "SKILL.md", "-printf", "%P\n"))
        .toBe(`${bundle.hash}/skills/${ownSkillPath}`);
      const model = requests.join("\n");
      expect(model).toContain(ownInstructions);
      expect(model).toContain(ownContent);
      for (const foreign of bundles.filter((item) => item.spec.name !== name)) {
        expect(model).not.toContain(`INSTRUCTIONS_CANARY_${foreign.spec.name}`);
        expect(model).not.toContain(`SKILL_BODY_CANARY_${foreign.spec.name}`);
      }
      for (const canary of ["REPO_NOTES_CANARY", "REPO_AGENTS_CANARY", "REPO_SKILL_CANARY", "HOME_NOTES_CANARY",
        "HOME_SETTINGS_NOTES_CANARY", "HOME_SKILL_CANARY", modelKey, oauthFixture, sessionBearer]) {
        expect(model.includes(canary), canary).toBe(false);
      }
    }

    const chosen = bundles[0]!;
    const restricted = await run("restricted", chosen, { isolated: false });
    expect(restricted.frames).toContain('"code":"sandbox_isolation_unavailable"');
    expect(restricted.requests).toEqual([]);
    const source = await run("source", chosen, { isolated: true, source: true });
    expect(source.frames).toContain('"code":"repository_not_allowed"');
    expect(source.requests).toEqual([]);
  } finally {
    fake.stop(true);
    try {
      if (containers.length > 0) await docker("rm", "-f", ...containers);
    } finally {
      await docker("image", "rm", "-f", image).catch(() => undefined);
      rmSync(temp, { recursive: true, force: true });
    }
  }
}, 300_000);
