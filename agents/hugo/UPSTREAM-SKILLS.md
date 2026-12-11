# Product insights skills

Selected after Sonnet assessed all requested sources. Imported 49 source files unchanged from 14 whole upstream skill directories, including their reference material, helpers, examples and evaluation fixtures. Copied each source root license into each imported directory. Added one adapted funnel skill with a copied license and retained local verify: 67 bundled text assets across 16 skills in total.

All imported source files and license copies were checked against pinned Git blob hashes; unchanged skill-directory contents were verified before copying. The PostHog companion finding-replay-for-issue was fetched at the pinned revision and checked against API blob 75dbb01c63643549358945cacde160537a6adb89. No upstream helpers, install scripts or hooks were executed.

## Unchanged imports

| Repository | Revision | Original directory | Source files |
| --- | --- | --- | --- |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/product_analytics/skills/investigate-metric) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/product_analytics/skills/investigate-metric` | 15 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/product_analytics/skills/analyzing-funnel-correlation) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/product_analytics/skills/analyzing-funnel-correlation` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/product_analytics/skills/auditing-tracking-coverage) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/product_analytics/skills/auditing-tracking-coverage` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/session_replay/skills/finding-sessions-to-watch) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/session_replay/skills/finding-sessions-to-watch` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/session_replay/skills/investigating-replay) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/session_replay/skills/investigating-replay` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/session_replay/skills/finding-replay-for-issue) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/session_replay/skills/finding-replay-for-issue` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/error_tracking/skills/investigating-error-issue) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/error_tracking/skills/investigating-error-issue` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/error_tracking/skills/triaging-error-issues) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/error_tracking/skills/triaging-error-issues` | 1 |
| [PostHog/posthog](https://github.com/PostHog/posthog/tree/3cfbe1c54e41b0806e72ade2a37653520ee2d9aa/products/surveys/skills/analyzing-survey-responses) | `3cfbe1c54e41b0806e72ade2a37653520ee2d9aa` | `products/surveys/skills/analyzing-survey-responses` | 2 |
| [phuryn/pm-skills](https://github.com/phuryn/pm-skills/tree/9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef/pm-data-analytics/skills/cohort-analysis) | `9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef` | `pm-data-analytics/skills/cohort-analysis` | 1 |
| [phuryn/pm-skills](https://github.com/phuryn/pm-skills/tree/9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef/pm-product-discovery/skills/opportunity-solution-tree) | `9af7bfd0bc47fdad43c2eaa7a43cd13918e7aaef` | `pm-product-discovery/skills/opportunity-solution-tree` | 1 |
| [rampstackco/claude-skills](https://github.com/rampstackco/claude-skills/tree/9d281db6e7a5c4a0084ba89c91633a07f5f7e42b/skills/discovery-research-synthesis) | `9d281db6e7a5c4a0084ba89c91633a07f5f7e42b` | `skills/discovery-research-synthesis` | 11 |
| [product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills/tree/ff3ee7041b8abc0dcce7a2bb2dfc567a633748e5/skills/define-hypothesis) | `ff3ee7041b8abc0dcce7a2bb2dfc567a633748e5` | `skills/define-hypothesis` | 5 |
| [product-on-purpose/pm-skills](https://github.com/product-on-purpose/pm-skills/tree/ff3ee7041b8abc0dcce7a2bb2dfc567a633748e5/skills/measure-experiment-design) | `ff3ee7041b8abc0dcce7a2bb2dfc567a633748e5` | `skills/measure-experiment-design` | 7 |

## Licenses and attribution

- PostHog/posthog: Copyright (c) 2020-2026 PostHog Inc.; selected products/ paths are under the root MIT Expat terms, outside ee/. Root LICENSE is preserved in every selected directory.
- PostHog/community-skills: MIT, Copyright (c) 2026 PostHog; preserved with the local funnel adaptation.
- phuryn/pm-skills: MIT, Copyright (c) 2026 Pawel Huryn.
- rampstackco/claude-skills: MIT, Copyright (c) 2026 RampStack Co.
- product-on-purpose/pm-skills: Apache-2.0; full LICENSE and original attribution comments preserved. No NOTICE file was supplied. These files are unchanged, including evaluation fixtures which are bundled assets and are not automatically run.

## Modified funnel adaptation

Source: https://github.com/PostHog/community-skills/tree/6b6a3bcc5e787e910f56c5a1cae5a4f2442577fa/skills/funnel-conversion-scout

Verified source SKILL.md blob 08570fca290478fefd3c0e7c2ce1cf7e8837c05f and root license blob d852901f52bb40e0d88fd471d15bfb0861bf4115. Local funnel-conversion-check replaces invalid space-containing skill-name frontmatter and scout runtime/template variables with explicit inputs, a bounded analysis method and an adapted SQL reference. Removed automatic scheduling, inbox writes, memory keys and preset tracker priorities. Retained mature cohorts, traffic gates, measurement checks and pre-drop baselines. Explicitly describes the screening threshold as a heuristic rather than a calibrated significance or causal test.

## PostHog plugin assessment

Assessed https://github.com/PostHog/ai-plugin/tree/d19640b4e703ece52201b117ad32a2646377eef3 . It no longer bundles skills; its current MCP learns them dynamically. The pinned PostHog product-source copies provide the requested material, including newer metric-investigation references. No historical plugin skill copies were substituted. Excluded plugin authentication helpers, commands, telemetry uploads, hooks and subagent definitions.

The extra finding-replay-for-issue skill is included because several requested replay/error skills refer to it. Other unselected sibling skills, broad PM catalogs, workflow orchestration and plugin-root integrations are not installed.

## Runtime limits

Sortie registers GitHub, Linear and Board MCP only. This import does not configure PostHog, credentials, read-only execution, internal replay/vision tools, a scout inbox, chart rendering, a scheduler, Python or analytics libraries. Access in the parent harness is not access in a remote Sortie session.

Hugo can work from authorized supplied data, code and schemas or prepare queries. Live claims require an actual authorized connection and executed queries. Side-effecting tools, scans and experiment/flag changes remain outside a routine analysis task. Raw exports and identifying replay/survey evidence stay out of checkpoint-published repository contents.

Both investigate-metric Python helpers are packaged as source; their relative paths resolve from the installed skill base directory. The runner materializes shebang files with owner execute permission. Their inclusion is not proof Python is available or that they ran.

Sortie-specific behavior lives in instructions.md; unchanged imports retain upstream frontmatter. Refresh against explicit source revisions and regenerate static imports and this notice when updating.
