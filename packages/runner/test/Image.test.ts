import { describe, expect, test } from "bun:test";
import { AGENT_IMAGE_EXTERNALS, agentDockerfile, agentImageProps, agentToolingDockerfile } from "../src/Image.ts";
import {
  subreaperDecision,
  TINI_PATH,
  TINI_SHA256,
  TINI_URL,
  UNDER_TINI_ENV,
  type SubreaperInput,
} from "../src/Subreaper.ts";

describe("agent image", () => {
  test("installs the pinned static tini and verifies its sha256", () => {
    const dockerfile = agentToolingDockerfile();
    expect(TINI_URL).toBe("https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-arm64");
    expect(TINI_SHA256).toBe("eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9");
    expect(dockerfile).toContain(`curl -fsSL -o ${TINI_PATH} ${TINI_URL}`);
    expect(dockerfile).toContain(`echo "${TINI_SHA256}  ${TINI_PATH}" | sha256sum -c -`);
    expect(dockerfile).toContain(`chmod 0755 ${TINI_PATH}`);
    // Verified before it is made executable / used.
    expect(dockerfile.indexOf("sha256sum -c")).toBeLessThan(dockerfile.indexOf("chmod 0755"));
    expect(agentDockerfile("FROM base")).toContain(dockerfile);
  });

  test("keeps the SDK and dev-only optional modules external", () => {
    expect(AGENT_IMAGE_EXTERNALS).toEqual([
      "@anthropic-ai/claude-agent-sdk",
      "@anthropic-ai/claude-agent-sdk/*",
      "react-devtools-core",
    ]);
    const props = agentImageProps({ main: "/x/image.ts", buildRole: {} as never, external: ["extra"] });
    expect(props.external).toEqual([...AGENT_IMAGE_EXTERNALS, "extra"]);
    // alchemy's dev watcher only honours build.input.external.
    expect(props.build?.input?.external).toEqual([...AGENT_IMAGE_EXTERNALS, "extra"]);
  });
});

describe("subreaperDecision", () => {
  const base: SubreaperInput = {
    pid: 1,
    env: { PATH: "/usr/bin", PORT: "8080" },
    tiniExists: true,
    execPath: "/usr/local/bin/node",
    execArgv: ["--enable-source-maps"],
    argv: ["/usr/local/bin/node", "/app/index.mjs", "--flag"],
  };

  test("PID 1 with tini re-execs the same program under tini -s -g", () => {
    expect(subreaperDecision(base)).toEqual({
      action: "reexec",
      command: TINI_PATH,
      args: ["-s", "-g", "--", "/usr/local/bin/node", "--enable-source-maps", "/app/index.mjs", "--flag"],
      env: { PATH: "/usr/bin", PORT: "8080", [UNDER_TINI_ENV]: "1" },
    });
  });

  test("otherwise continues in-process", () => {
    expect(subreaperDecision({ ...base, pid: 42 })).toEqual({ action: "continue", reason: "not-pid-1" });
    expect(subreaperDecision({ ...base, tiniExists: false })).toEqual({ action: "continue", reason: "no-tini" });
    expect(subreaperDecision({ ...base, env: { [UNDER_TINI_ENV]: "1" } })).toEqual({
      action: "continue",
      reason: "already-under-tini",
    });
  });
});
