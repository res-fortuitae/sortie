import { agentToolingCommands, VERIFY_ISOLATION } from "@sortie/runner/Sandbox";

export const dockerfile = [
  "FROM ubuntu:24.04",
  "RUN apt-get update -q && apt-get install -y -q sudo && useradd -m user && printf 'user ALL=(ALL) NOPASSWD:ALL\\n' > /etc/sudoers.d/user",
  "USER user",
  "WORKDIR /home/user",
  // Docker builds have restricted namespaces. Run this same snapshot command at runtime.
  "COPY --chown=user tooling /tmp/tooling",
  "RUN for command in /tmp/tooling/install-*; do /bin/sh \"$command\" || exit; done",
  "COPY --chown=user --chmod=755 claude-fixture /tmp/claude-fixture",
  "COPY --chown=user runner.mjs /home/user/.sortie/app/runner.mjs",
].join("\n");

export const tooling = agentToolingCommands().map((command, index) => ({
  name: command === VERIFY_ISOLATION ? "verify" : `install-${index}`,
  command,
}));
