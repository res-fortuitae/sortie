/**
 * The sample environment's snapshot: the agent tooling plus Bun (and the
 * build tools native modules need). See `../snapshot.ts`.
 */
import { agentSnapshot } from "../snapshot.ts";

export const SampleSnapshot = agentSnapshot("Sample", {
  type: "small",
  buildEnvironment: "sortie-build",
  setup: [
    "sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -q unzip build-essential",
    "curl -fsSL https://bun.sh/install | sudo env BUN_INSTALL=/usr/local bash && bun --version",
  ],
});
