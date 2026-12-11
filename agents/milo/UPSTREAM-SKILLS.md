# UI Skills

Source: https://github.com/ibelick/skills/tree/aa3806d9817883d1c9d7a0a31d14d22d2da06571/skills

Imported all 33 files from all 14 upstream skill directories at commit `aa3806d9817883d1c9d7a0a31d14d22d2da06571`. Every source file was verified against its Git blob hash and remains unchanged, including helpers, templates, tests, and agent metadata. Each imported skill also carries a copy of the repository's MIT license. Milo retains the local `verify` skill.

`skills.ts` statically bundles all 48 files as text for the Worker and sandbox. Upstream TypeScript helpers are assets, excluded from application TypeScript compilation. Importing does not execute helpers, inspect transcripts, launch browsers, install dependencies, or configure integrations.

Browser and device inspection, Node, Chrome, ffmpeg, rendering, transcript availability, and user-reviewed exports depend on the runtime. In particular, session-reels needs accessible history; this import does not enable session persistence. Upstream skill scopes and review requirements are preserved.

Refresh from an explicit upstream revision and regenerate static imports and this notice when updating.
