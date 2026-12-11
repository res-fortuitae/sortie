---
name: funnel-conversion-check
description: Assess whether a product journey's conversion rate fell beyond its recent mature-cohort baseline while entrant volume stayed stable. Use for suspected conversion regressions; distinguish tracking failures, identity changes, seasonality and population shifts before reporting.
license: MIT
---

# Funnel conversion check

Modified from PostHog/community-skills skills/funnel-conversion-scout at 6b6a3bcc5e787e910f56c5a1cae5a4f2442577fa. Preserves the cohort comparison and measurement checks; replaces the scout harness, schedule, memory keys, automatic priorities and inbox writes with a bounded analysis and result. See LICENSE.

## Inputs and data access

Establish the journey, exact entry and completion event names, conversion window, population filters, time zone, analysis as-of time and minimum entrant count. A 7-day conversion window and 50 minimum entrants are starting proposals, not silent replacements for a product definition. Require a whole-number window from 1 to 60 days and a minimum count of at least 10; surface invalid configuration.

Confirm event definitions from an authorized schema or supplied export. If access is absent, provide the query and required fields without inventing results. A missing event is a configuration/measurement finding, not zero observed conversions.

Read [references/cohort-query.sql](references/cohort-query.sql) for the adapted HogQL template. Replace CONVERSION_WINDOW_DAYS only with the validated integer and ENTRY_EVENT/COMPLETION_EVENT only with confirmed event names. If an event name contains a single quote or backslash, use an available structured query-funnel tool with equivalent cohorts; never interpolate that name into this SQL. Verify the project's schema and query support before execution. Record the exact executed query and its window.

## Compare mature cohorts

Count people once per seven-day entrant cohort, using their first entry in that cohort and a completion after entry within the specified window. Use nine weekly cohorts: the newest fully mature cohort and eight baseline cohorts. The template allows six hours for late arrival; adjust only with documented ingestion evidence. Exclude cohorts that have not had the full conversion window and explain any remaining late-event risk.

The current cohort and each qualifying baseline must meet the entrant gate. Require at least four qualifying baseline cohorts. If the current entrant count falls below half the baseline median, investigate capture/traffic first and withhold a conversion-only verdict. Overlapping daily re-reads of weekly cohorts are not independent replications.

Let m be the median baseline conversion percentage, r the current percentage, n the current entrants, and p=m/100. The upstream screening bar requires all of:

- m-r is at least 5 percentage points and at least 20% of m.
- m-r exceeds 2 * 100 * sqrt(p * (1-p) / n).
- r is below every qualifying baseline cohort.

This is a screening heuristic, not a causal test or a calibrated significance result: it does not model baseline uncertainty, repeated looks or multiple comparisons. State those limits. For a marginal signal, propose a later mature-cohort recheck rather than inventing corroboration or a scheduled run. Preserve the pre-drop baseline when investigating an existing regression; a degraded rolling baseline must not masquerade as recovery.

## Challenge the signal

Check daily capture and overall event volume, identity merges/person matching, bot/internal traffic, release/platform differences, conversion delays, holidays, weekly patterns and population mix. A completion-event decline alone cannot distinguish broken tracking from a broken product journey. Seek independent success evidence, event renames or capture changes before naming a tracking break. Otherwise report the observed decline and the competing explanations.

Compare segments with the pre-drop population and quantify contributions to missing completions. Date the onset using mature daily cohorts where suitable. Check release, flag or experiment timing as leads; timing alone does not prove cause. Longer time-to-complete can produce lower within-window conversion without fewer eventual completions.

## Result

Report journey/events/window, cohort dates and time zone, entrants and completions, rates, baseline median/range, screening bar, measurement checks, onset/segments if established, evidence source and a reproducible query. Separate observed change from hypotheses and recommended next checks. Mark insufficient data explicitly. Update an existing finding instead of duplicating it when authorized. Tracker writes and later runs require the corresponding task authorization; this skill creates no scheduler or persistent memory.
