# Axiom skills

Source: https://github.com/axiomhq/skills/tree/eef40f11cd7bb6ab90b774b792cd0312e9d4478d/skills

Imported all 150 files from all 10 upstream skill directories at commit `eef40f11cd7bb6ab90b774b792cd0312e9d4478d`. File contents were verified against Git blob hashes and are unchanged, including hidden metadata, fixtures, scripts and memory templates. Each skill includes the repository's MIT license. Nora also retains the local `verify` skill.

`skills.ts` bundles every file as text for the Worker and sandbox; upstream TypeScript examples are assets and are excluded from the agents workspace's TypeScript compilation. Helpers are packaged without executing initialization, discovery, queries, setup or production operations. The runner grants owner execute permission to shebang scripts when materializing skill files so helper-to-helper calls work.

Importing these files does not configure Axiom, Grafana, Sentry, Pyroscope, Slack, Kubernetes or any other integration. Those operations require the session's available tools and independently configured credentials. Upstream CLI memory is local to the sandbox unless a separately authorized persistence mechanism exists.

Refresh from an explicit upstream revision and update this notice and static imports when files change.

## Logging best practices

Source: https://github.com/boristane/agent-skills/tree/8aa14dd16a1340a6049e6d7cd58e2ed52333a550/skills/logging-best-practices

Imported all 7 files at commit `8aa14dd16a1340a6049e6d7cd58e2ed52333a550`, including the README, metadata and four rule references. Contents were verified against Git blob hashes and are unchanged. The upstream SKILL.md declares the MIT license and credits boristane; this attribution and metadata are preserved. The skill is bundled alongside the Axiom skills and local `verify` skill.
