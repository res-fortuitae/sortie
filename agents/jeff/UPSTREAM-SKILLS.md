# AI Hero conversation skills

The requested AI Hero pages link to Matt Pocock's skill repository:

- https://www.aihero.dev/skills-teach
- https://www.aihero.dev/skills-wait-what
- https://www.aihero.dev/skills-to-questionnaire
- https://www.aihero.dev/skills-grill-me

Pinned source: https://github.com/mattpocock/skills/tree/f72828b1963140a33111a18bb3c4c64ebac305bc/skills/productivity

Imported all 14 files from teach, wait-what, to-questionnaire, grill-me, and its required grilling dependency at commit `f72828b1963140a33111a18bb3c4c64ebac305bc`. All files were verified against Git blob hashes and remain unchanged. Each imported directory includes the repository's license. The local verify skill is retained, for 20 bundled assets total.

`skills.ts` packages the complete contents as text. Upstream explicit-only invocation flags are preserved. Jeff's persona explains how to honor explicit mode requests received as task text in a headless session, including the namespaced grilling dependency.

Web research tools are granted but their live availability depends on the provider and runtime. Document editing supports explicitly requested lessons and questionnaires; there is no shell access and GitHub/Linear tools are read-only. Durable teaching state requires the resulting documents to be preserved and checked out in a later session; importing these skills does not enable automatic cross-session memory or browser tooling.
