/// <reference path="../raw.d.ts" />
/** Static text imports preserve the complete upstream skill tree in the Worker bundle. */
import verifyCandidate from "./skills/verify-candidate/SKILL.md?raw";
import type { SkillFiles } from "../src/Define.ts";
import file0 from "./skills/axiom-alerting/.meta/.gitkeep?raw";
import file1 from "./skills/axiom-alerting/LICENSE?raw";
import file2 from "./skills/axiom-alerting/README.md?raw";
import file3 from "./skills/axiom-alerting/SKILL.md?raw";
import file4 from "./skills/axiom-alerting/SPEC.md?raw";
import file5 from "./skills/axiom-build-dashboard/.meta/.gitkeep?raw";
import file6 from "./skills/axiom-build-dashboard/LICENSE?raw";
import file7 from "./skills/axiom-build-dashboard/README.md?raw";
import file8 from "./skills/axiom-build-dashboard/SKILL.md?raw";
import file9 from "./skills/axiom-build-dashboard/SPEC.md?raw";
import file10 from "./skills/axiom-build-dashboard/references/composition.md?raw";
import file11 from "./skills/axiom-build-dashboard/references/design.md?raw";
import file12 from "./skills/axiom-build-dashboard/references/migration/grafana.md?raw";
import file13 from "./skills/axiom-build-dashboard/references/migration/splunk.md?raw";
import file14 from "./skills/axiom-build-dashboard/references/migration.md?raw";
import file15 from "./skills/axiom-build-dashboard/tests/fixtures/layout-cases.json?raw";
import file16 from "./skills/axiom-build-dashboard/tests/fixtures/measurement-cases.json?raw";
import file17 from "./skills/axiom-build-dashboard/tests/manual-tests.md?raw";
import file18 from "./skills/axiom-control-costs/LICENSE?raw";
import file19 from "./skills/axiom-control-costs/README.md?raw";
import file20 from "./skills/axiom-control-costs/SKILL.md?raw";
import file21 from "./skills/axiom-control-costs/SPEC.md?raw";
import file22 from "./skills/axiom-control-costs/reference/analysis-report-template.md?raw";
import file23 from "./skills/axiom-control-costs/reference/analysis-workflow.md?raw";
import file24 from "./skills/axiom-control-costs/reference/dashboard-panels.md?raw";
import file25 from "./skills/axiom-control-costs/reference/monitor-strategy.md?raw";
import file26 from "./skills/axiom-control-costs/reference/usage.md?raw";
import file27 from "./skills/axiom-control-costs/scripts/analyze-query-coverage?raw";
import file28 from "./skills/axiom-control-costs/scripts/baseline-stats?raw";
import file29 from "./skills/axiom-control-costs/scripts/lib/ast-parser.jq?raw";
import file30 from "./skills/axiom-control-costs/scripts/lib/cost_analysis.py?raw";
import file31 from "./skills/axiom-control-costs/scripts/prepare-queries?raw";
import file32 from "./skills/axiom-control-costs/scripts/test-analysis?raw";
import file33 from "./skills/axiom-control-costs/scripts/test-ast-parser?raw";
import file34 from "./skills/axiom-control-costs/tests/manual-tests.md?raw";
import file35 from "./skills/axiom-create-org/LICENSE?raw";
import file36 from "./skills/axiom-create-org/README.md?raw";
import file37 from "./skills/axiom-create-org/SKILL.md?raw";
import file38 from "./skills/axiom-ingest/LICENSE?raw";
import file39 from "./skills/axiom-ingest/README.md?raw";
import file40 from "./skills/axiom-ingest/SKILL.md?raw";
import file41 from "./skills/axiom-ingest/references/events.md?raw";
import file42 from "./skills/axiom-ingest/references/export.md?raw";
import file43 from "./skills/axiom-ingest/references/sources.md?raw";
import file44 from "./skills/axiom-metrics-chart/.gitignore?raw";
import file45 from "./skills/axiom-metrics-chart/LICENSE?raw";
import file46 from "./skills/axiom-metrics-chart/README.md?raw";
import file47 from "./skills/axiom-metrics-chart/SKILL.md?raw";
import file48 from "./skills/axiom-metrics-chart/examples/v3_gaps.json?raw";
import file49 from "./skills/axiom-metrics-chart/examples/v3_golden.json?raw";
import file50 from "./skills/axiom-metrics-chart/examples/v3_many.json?raw";
import file51 from "./skills/axiom-metrics-chart/scripts/metrics_chart.py?raw";
import file52 from "./skills/axiom-metrics-chart/scripts/test_metrics_chart.py?raw";
import file53 from "./skills/axiom-spl-to-apl/.meta/2026-01-28-schema-read-findings.md?raw";
import file54 from "./skills/axiom-spl-to-apl/.meta/DESIGN-NOTES.md?raw";
import file55 from "./skills/axiom-spl-to-apl/.meta/axiom-spl-to-apl.eval.ts?raw";
import file56 from "./skills/axiom-spl-to-apl/.meta/cases.ts?raw";
import file57 from "./skills/axiom-spl-to-apl/LICENSE?raw";
import file58 from "./skills/axiom-spl-to-apl/README.md?raw";
import file59 from "./skills/axiom-spl-to-apl/SKILL.md?raw";
import file60 from "./skills/axiom-spl-to-apl/reference/command-mapping.md?raw";
import file61 from "./skills/axiom-spl-to-apl/reference/dataset-schemas.md?raw";
import file62 from "./skills/axiom-spl-to-apl/reference/examples.md?raw";
import file63 from "./skills/axiom-spl-to-apl/reference/function-mapping.md?raw";
import file64 from "./skills/axiom-spl-to-apl/tests/test-queries.md?raw";
import file65 from "./skills/axiom-sre/LICENSE?raw";
import file66 from "./skills/axiom-sre/README.md?raw";
import file67 from "./skills/axiom-sre/SKILL.md?raw";
import file68 from "./skills/axiom-sre/reference/api-capabilities.md?raw";
import file69 from "./skills/axiom-sre/reference/api-methods.md?raw";
import file70 from "./skills/axiom-sre/reference/apl-functions.md?raw";
import file71 from "./skills/axiom-sre/reference/apl-operators.md?raw";
import file72 from "./skills/axiom-sre/reference/apl.md?raw";
import file73 from "./skills/axiom-sre/reference/axiom.md?raw";
import file74 from "./skills/axiom-sre/reference/blocks.md?raw";
import file75 from "./skills/axiom-sre/reference/failure-modes.md?raw";
import file76 from "./skills/axiom-sre/reference/grafana.md?raw";
import file77 from "./skills/axiom-sre/reference/memory-system.md?raw";
import file78 from "./skills/axiom-sre/reference/metrics.md?raw";
import file79 from "./skills/axiom-sre/reference/postmortem-template.md?raw";
import file80 from "./skills/axiom-sre/reference/pyroscope.md?raw";
import file81 from "./skills/axiom-sre/reference/query-patterns.md?raw";
import file82 from "./skills/axiom-sre/reference/sentry.md?raw";
import file83 from "./skills/axiom-sre/reference/slack-api.md?raw";
import file84 from "./skills/axiom-sre/reference/slack.md?raw";
import file85 from "./skills/axiom-sre/scripts/axiom-api?raw";
import file86 from "./skills/axiom-sre/scripts/axiom-deployments?raw";
import file87 from "./skills/axiom-sre/scripts/axiom-link?raw";
import file88 from "./skills/axiom-sre/scripts/axiom-metrics-discover?raw";
import file89 from "./skills/axiom-sre/scripts/axiom-metrics-query?raw";
import file90 from "./skills/axiom-sre/scripts/axiom-query?raw";
import file91 from "./skills/axiom-sre/scripts/axiom-query-fmt?raw";
import file92 from "./skills/axiom-sre/scripts/config?raw";
import file93 from "./skills/axiom-sre/scripts/curl-auth?raw";
import file94 from "./skills/axiom-sre/scripts/discover-alerts?raw";
import file95 from "./skills/axiom-sre/scripts/discover-axiom?raw";
import file96 from "./skills/axiom-sre/scripts/discover-grafana?raw";
import file97 from "./skills/axiom-sre/scripts/discover-k8s?raw";
import file98 from "./skills/axiom-sre/scripts/discover-pyroscope?raw";
import file99 from "./skills/axiom-sre/scripts/discover-slack?raw";
import file100 from "./skills/axiom-sre/scripts/grafana-alerts?raw";
import file101 from "./skills/axiom-sre/scripts/grafana-api?raw";
import file102 from "./skills/axiom-sre/scripts/grafana-config?raw";
import file103 from "./skills/axiom-sre/scripts/grafana-dashboards?raw";
import file104 from "./skills/axiom-sre/scripts/grafana-datasources?raw";
import file105 from "./skills/axiom-sre/scripts/grafana-link?raw";
import file106 from "./skills/axiom-sre/scripts/grafana-query?raw";
import file107 from "./skills/axiom-sre/scripts/init?raw";
import file108 from "./skills/axiom-sre/scripts/lib-query-edge?raw";
import file109 from "./skills/axiom-sre/scripts/lib-time?raw";
import file110 from "./skills/axiom-sre/scripts/mem-doctor?raw";
import file111 from "./skills/axiom-sre/scripts/mem-share?raw";
import file112 from "./skills/axiom-sre/scripts/mem-sync?raw";
import file113 from "./skills/axiom-sre/scripts/mem-write?raw";
import file114 from "./skills/axiom-sre/scripts/memory-test?raw";
import file115 from "./skills/axiom-sre/scripts/org-add?raw";
import file116 from "./skills/axiom-sre/scripts/pyroscope-config?raw";
import file117 from "./skills/axiom-sre/scripts/pyroscope-diff?raw";
import file118 from "./skills/axiom-sre/scripts/pyroscope-flamegraph?raw";
import file119 from "./skills/axiom-sre/scripts/pyroscope-labels?raw";
import file120 from "./skills/axiom-sre/scripts/pyroscope-link?raw";
import file121 from "./skills/axiom-sre/scripts/pyroscope-profiles?raw";
import file122 from "./skills/axiom-sre/scripts/pyroscope-query?raw";
import file123 from "./skills/axiom-sre/scripts/pyroscope-services?raw";
import file124 from "./skills/axiom-sre/scripts/resolve-query-edge.py?raw";
import file125 from "./skills/axiom-sre/scripts/sentry-api?raw";
import file126 from "./skills/axiom-sre/scripts/sentry-config?raw";
import file127 from "./skills/axiom-sre/scripts/sentry-link?raw";
import file128 from "./skills/axiom-sre/scripts/slack?raw";
import file129 from "./skills/axiom-sre/scripts/slack-download?raw";
import file130 from "./skills/axiom-sre/scripts/slack-envs?raw";
import file131 from "./skills/axiom-sre/scripts/slack-fmt?raw";
import file132 from "./skills/axiom-sre/scripts/slack-upload?raw";
import file133 from "./skills/axiom-sre/scripts/sleep?raw";
import file134 from "./skills/axiom-sre/scripts/test-axiom-query-time-bounds?raw";
import file135 from "./skills/axiom-sre/scripts/test-config-toml?raw";
import file136 from "./skills/axiom-sre/scripts/test-curl-auth?raw";
import file137 from "./skills/axiom-sre/scripts/test-discover-envs?raw";
import file138 from "./skills/axiom-sre/templates/README.memory.md?raw";
import file139 from "./skills/axiom-sre/templates/archive/.gitkeep?raw";
import file140 from "./skills/axiom-sre/templates/journal/.gitkeep?raw";
import file141 from "./skills/axiom-sre/templates/kb/facts.md?raw";
import file142 from "./skills/axiom-sre/templates/kb/incidents.md?raw";
import file143 from "./skills/axiom-sre/templates/kb/integrations.md?raw";
import file144 from "./skills/axiom-sre/templates/kb/patterns.md?raw";
import file145 from "./skills/axiom-sre/templates/kb/queries.md?raw";
import file146 from "./skills/logging-best-practices/README.md?raw";
import file147 from "./skills/logging-best-practices/SKILL.md?raw";
import file148 from "./skills/logging-best-practices/metadata.json?raw";
import file149 from "./skills/logging-best-practices/rules/context.md?raw";
import file150 from "./skills/logging-best-practices/rules/pitfalls.md?raw";
import file151 from "./skills/logging-best-practices/rules/structure.md?raw";
import file152 from "./skills/logging-best-practices/rules/wide-events.md?raw";
import file153 from "./skills/otel-instrumentation/LICENSE?raw";
import file154 from "./skills/otel-instrumentation/SKILL.md?raw";
import file155 from "./skills/otel-instrumentation/references/capture.md?raw";
import file156 from "./skills/otel-instrumentation/references/export.md?raw";
import file157 from "./skills/otel-instrumentation/references/logs.md?raw";
import file158 from "./skills/otel-instrumentation/references/metrics.md?raw";
import file159 from "./skills/otel-instrumentation/references/runtime.md?raw";
import file160 from "./skills/otel-instrumentation/references/telemetry.md?raw";
import file161 from "./skills/otel-instrumentation/references/traces.md?raw";
import file162 from "./skills/otel-semantic-conventions/LICENSE?raw";
import file163 from "./skills/otel-semantic-conventions/SKILL.md?raw";
import file164 from "./skills/otel-semantic-conventions/references/attributes.md?raw";
import file165 from "./skills/otel-semantic-conventions/references/axiom.md?raw";
import file166 from "./skills/otel-semantic-conventions/references/versioning.md?raw";
import file167 from "./skills/verify/SKILL.md?raw";

export const noraSkills: Readonly<Record<string, SkillFiles>> = {
  "axiom-alerting": {
    ".meta/.gitkeep": file0,
    "LICENSE": file1,
    "README.md": file2,
    "SKILL.md": file3,
    "SPEC.md": file4,
  },
  "axiom-build-dashboard": {
    ".meta/.gitkeep": file5,
    "LICENSE": file6,
    "README.md": file7,
    "SKILL.md": file8,
    "SPEC.md": file9,
    "references/composition.md": file10,
    "references/design.md": file11,
    "references/migration/grafana.md": file12,
    "references/migration/splunk.md": file13,
    "references/migration.md": file14,
    "tests/fixtures/layout-cases.json": file15,
    "tests/fixtures/measurement-cases.json": file16,
    "tests/manual-tests.md": file17,
  },
  "axiom-control-costs": {
    "LICENSE": file18,
    "README.md": file19,
    "SKILL.md": file20,
    "SPEC.md": file21,
    "reference/analysis-report-template.md": file22,
    "reference/analysis-workflow.md": file23,
    "reference/dashboard-panels.md": file24,
    "reference/monitor-strategy.md": file25,
    "reference/usage.md": file26,
    "scripts/analyze-query-coverage": file27,
    "scripts/baseline-stats": file28,
    "scripts/lib/ast-parser.jq": file29,
    "scripts/lib/cost_analysis.py": file30,
    "scripts/prepare-queries": file31,
    "scripts/test-analysis": file32,
    "scripts/test-ast-parser": file33,
    "tests/manual-tests.md": file34,
  },
  "axiom-create-org": {
    "LICENSE": file35,
    "README.md": file36,
    "SKILL.md": file37,
  },
  "axiom-ingest": {
    "LICENSE": file38,
    "README.md": file39,
    "SKILL.md": file40,
    "references/events.md": file41,
    "references/export.md": file42,
    "references/sources.md": file43,
  },
  "axiom-metrics-chart": {
    ".gitignore": file44,
    "LICENSE": file45,
    "README.md": file46,
    "SKILL.md": file47,
    "examples/v3_gaps.json": file48,
    "examples/v3_golden.json": file49,
    "examples/v3_many.json": file50,
    "scripts/metrics_chart.py": file51,
    "scripts/test_metrics_chart.py": file52,
  },
  "axiom-spl-to-apl": {
    ".meta/2026-01-28-schema-read-findings.md": file53,
    ".meta/DESIGN-NOTES.md": file54,
    ".meta/axiom-spl-to-apl.eval.ts": file55,
    ".meta/cases.ts": file56,
    "LICENSE": file57,
    "README.md": file58,
    "SKILL.md": file59,
    "reference/command-mapping.md": file60,
    "reference/dataset-schemas.md": file61,
    "reference/examples.md": file62,
    "reference/function-mapping.md": file63,
    "tests/test-queries.md": file64,
  },
  "axiom-sre": {
    "LICENSE": file65,
    "README.md": file66,
    "SKILL.md": file67,
    "reference/api-capabilities.md": file68,
    "reference/api-methods.md": file69,
    "reference/apl-functions.md": file70,
    "reference/apl-operators.md": file71,
    "reference/apl.md": file72,
    "reference/axiom.md": file73,
    "reference/blocks.md": file74,
    "reference/failure-modes.md": file75,
    "reference/grafana.md": file76,
    "reference/memory-system.md": file77,
    "reference/metrics.md": file78,
    "reference/postmortem-template.md": file79,
    "reference/pyroscope.md": file80,
    "reference/query-patterns.md": file81,
    "reference/sentry.md": file82,
    "reference/slack-api.md": file83,
    "reference/slack.md": file84,
    "scripts/axiom-api": file85,
    "scripts/axiom-deployments": file86,
    "scripts/axiom-link": file87,
    "scripts/axiom-metrics-discover": file88,
    "scripts/axiom-metrics-query": file89,
    "scripts/axiom-query": file90,
    "scripts/axiom-query-fmt": file91,
    "scripts/config": file92,
    "scripts/curl-auth": file93,
    "scripts/discover-alerts": file94,
    "scripts/discover-axiom": file95,
    "scripts/discover-grafana": file96,
    "scripts/discover-k8s": file97,
    "scripts/discover-pyroscope": file98,
    "scripts/discover-slack": file99,
    "scripts/grafana-alerts": file100,
    "scripts/grafana-api": file101,
    "scripts/grafana-config": file102,
    "scripts/grafana-dashboards": file103,
    "scripts/grafana-datasources": file104,
    "scripts/grafana-link": file105,
    "scripts/grafana-query": file106,
    "scripts/init": file107,
    "scripts/lib-query-edge": file108,
    "scripts/lib-time": file109,
    "scripts/mem-doctor": file110,
    "scripts/mem-share": file111,
    "scripts/mem-sync": file112,
    "scripts/mem-write": file113,
    "scripts/memory-test": file114,
    "scripts/org-add": file115,
    "scripts/pyroscope-config": file116,
    "scripts/pyroscope-diff": file117,
    "scripts/pyroscope-flamegraph": file118,
    "scripts/pyroscope-labels": file119,
    "scripts/pyroscope-link": file120,
    "scripts/pyroscope-profiles": file121,
    "scripts/pyroscope-query": file122,
    "scripts/pyroscope-services": file123,
    "scripts/resolve-query-edge.py": file124,
    "scripts/sentry-api": file125,
    "scripts/sentry-config": file126,
    "scripts/sentry-link": file127,
    "scripts/slack": file128,
    "scripts/slack-download": file129,
    "scripts/slack-envs": file130,
    "scripts/slack-fmt": file131,
    "scripts/slack-upload": file132,
    "scripts/sleep": file133,
    "scripts/test-axiom-query-time-bounds": file134,
    "scripts/test-config-toml": file135,
    "scripts/test-curl-auth": file136,
    "scripts/test-discover-envs": file137,
    "templates/README.memory.md": file138,
    "templates/archive/.gitkeep": file139,
    "templates/journal/.gitkeep": file140,
    "templates/kb/facts.md": file141,
    "templates/kb/incidents.md": file142,
    "templates/kb/integrations.md": file143,
    "templates/kb/patterns.md": file144,
    "templates/kb/queries.md": file145,
  },
  "logging-best-practices": {
    "README.md": file146,
    "SKILL.md": file147,
    "metadata.json": file148,
    "rules/context.md": file149,
    "rules/pitfalls.md": file150,
    "rules/structure.md": file151,
    "rules/wide-events.md": file152,
  },
  "otel-instrumentation": {
    "LICENSE": file153,
    "SKILL.md": file154,
    "references/capture.md": file155,
    "references/export.md": file156,
    "references/logs.md": file157,
    "references/metrics.md": file158,
    "references/runtime.md": file159,
    "references/telemetry.md": file160,
    "references/traces.md": file161,
  },
  "otel-semantic-conventions": {
    "LICENSE": file162,
    "SKILL.md": file163,
    "references/attributes.md": file164,
    "references/axiom.md": file165,
    "references/versioning.md": file166,
  },
  "verify": {
    "SKILL.md": file167,
  },
  "verify-candidate": {
    "SKILL.md": verifyCandidate,
  },
};
