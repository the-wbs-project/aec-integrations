-- AECI-940: fill page_view_classification_days for days classified before migration 0160.
-- One chunk per run: the 7 earliest days that have page_view_classifications rows and no
-- ledger row. run.sh repeats it until remaining.sql reads 0. Each day gets one ledger row
-- per classifier version, with the greatest evaluated_at, the value the nightly writer
-- stores. The day list walks the calendar from the oldest to the newest classified day,
-- one index seek per day, so no chunk scans the whole table to find its days.
-- A day that already has a ledger row was written by classifyDay since 0160, which stores
-- every version of the day, so it is skipped. The upsert keeps the greater timestamp, so
-- a run racing the nightly writer cannot move a row backwards. A re-run changes nothing.
-- classification-day-ledger.spec.ts runs this file against the migrated test harness.
-- Postgres (AECI-2636): view_day is ISO text, so the calendar steps with
-- to_char(day::date + 1, 'YYYY-MM-DD'), where D1 used date(day, '+1 day').
-- The upsert keeps the greater timestamp with GREATEST, where D1 used the two-argument max.
WITH RECURSIVE
  calendar(day) AS (
    SELECT (SELECT min(view_day) FROM page_view_classifications)
     WHERE (SELECT min(view_day) FROM page_view_classifications) IS NOT NULL
    UNION ALL
    SELECT to_char(day::date + 1, 'YYYY-MM-DD') FROM calendar
     WHERE day < (SELECT max(view_day) FROM page_view_classifications)
  ),
  todo(day) AS (
    SELECT day FROM calendar
     WHERE NOT EXISTS (SELECT 1 FROM page_view_classification_days l WHERE l.view_day = calendar.day)
       AND EXISTS (SELECT 1 FROM page_view_classifications p WHERE p.view_day = calendar.day)
     ORDER BY day
     LIMIT 7
  )
INSERT INTO page_view_classification_days (view_day, classifier_version, last_evaluated_at)
SELECT view_day, classifier_version, max(evaluated_at)
  FROM page_view_classifications
 WHERE view_day IN (SELECT day FROM todo)
 GROUP BY view_day, classifier_version
    ON CONFLICT (view_day, classifier_version)
    DO UPDATE SET last_evaluated_at = GREATEST(page_view_classification_days.last_evaluated_at,
                                               excluded.last_evaluated_at);
