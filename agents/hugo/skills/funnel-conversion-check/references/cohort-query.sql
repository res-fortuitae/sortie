-- Adapted from PostHog/community-skills funnel-conversion-scout at 6b6a3bcc5e787e910f56c5a1cae5a4f2442577fa.
-- Template only: validate and substitute the three inputs described in SKILL.md before use.
SELECT
    cohort,
    count() AS entrants,
    countIf(is_converted) AS conversions,
    round(100 * countIf(is_converted) / count(), 1) AS conversion_pct
FROM (
    SELECT
        e.cohort AS cohort,
        arrayExists(
            t -> t >= e.entered_at AND t < e.entered_at + INTERVAL CONVERSION_WINDOW_DAYS DAY,
            c.completed_at
        ) AS is_converted
    FROM (
        -- one row per person per 7-day entrant cohort; cohort 0 is the newest mature one
        SELECT
            person_id,
            intDiv(dateDiff('day', toStartOfDay(timestamp), toStartOfDay(now() - INTERVAL 6 HOUR) - INTERVAL CONVERSION_WINDOW_DAYS DAY) - 1, 7) AS cohort,
            min(timestamp) AS entered_at
        FROM events
        WHERE event = 'ENTRY_EVENT'
          AND timestamp >= toStartOfDay(now() - INTERVAL 6 HOUR) - INTERVAL CONVERSION_WINDOW_DAYS DAY - INTERVAL 63 DAY
          AND timestamp < toStartOfDay(now() - INTERVAL 6 HOUR) - INTERVAL CONVERSION_WINDOW_DAYS DAY
        GROUP BY person_id, cohort
    ) AS e
    LEFT JOIN (
        SELECT person_id, groupArray(timestamp) AS completed_at
        FROM events
        WHERE event = 'COMPLETION_EVENT'
          AND timestamp >= toStartOfDay(now() - INTERVAL 6 HOUR) - INTERVAL CONVERSION_WINDOW_DAYS DAY - INTERVAL 63 DAY
          AND timestamp < toStartOfDay(now() - INTERVAL 6 HOUR)
        GROUP BY person_id
    ) AS c ON c.person_id = e.person_id
)
GROUP BY cohort
ORDER BY cohort
