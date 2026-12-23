-- AECI-940: the parity check, run after the backfill. Every (day, version) of the last
-- 35 days where the ledger and the classifications table disagree, both ways. An empty
-- result is a pass. It reads every classification row of 35 days, so it is a one-off
-- check, not a monitor. Widen the window by editing both dates.
-- Postgres (AECI-2636): the window starts 35 UTC days before today, as D1's
-- date('now', '-35 days') did, and IS DISTINCT FROM stands in for SQLite's IS NOT.
WITH scan AS (
  SELECT view_day, classifier_version, max(evaluated_at) AS at
    FROM page_view_classifications
   WHERE view_day >= to_char((now() AT TIME ZONE 'UTC')::date - 35, 'YYYY-MM-DD')
   GROUP BY view_day, classifier_version
),
ledger AS (
  SELECT view_day, classifier_version, last_evaluated_at AS at
    FROM page_view_classification_days
   WHERE view_day >= to_char((now() AT TIME ZONE 'UTC')::date - 35, 'YYYY-MM-DD')
)
SELECT 'ledger_missing_or_differs' AS problem, s.view_day, s.classifier_version, s.at AS scan_at, l.at AS ledger_at
  FROM scan s LEFT JOIN ledger l
    ON l.view_day = s.view_day AND l.classifier_version = s.classifier_version
 WHERE l.at IS DISTINCT FROM s.at
UNION ALL
SELECT 'not_in_table', l.view_day, l.classifier_version, NULL, l.at
  FROM ledger l
 WHERE NOT EXISTS (
         SELECT 1 FROM scan s
          WHERE s.view_day = l.view_day AND s.classifier_version = l.classifier_version
       )
 ORDER BY 2, 3;
