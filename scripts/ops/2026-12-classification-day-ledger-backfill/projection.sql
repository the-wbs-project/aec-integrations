-- AECI-940: the dry-run count. Classified days with no ledger row (what backfill.sql
-- will write), classified days in all, and ledger rows today. Same day test as
-- backfill.sql. One index seek per calendar day.
-- Postgres (AECI-2636): view_day is ISO text, so the calendar steps with
-- to_char(day::date + 1, 'YYYY-MM-DD'), where D1 used date(day, '+1 day').
WITH RECURSIVE
  calendar(day) AS (
    SELECT (SELECT min(view_day) FROM page_view_classifications)
     WHERE (SELECT min(view_day) FROM page_view_classifications) IS NOT NULL
    UNION ALL
    SELECT to_char(day::date + 1, 'YYYY-MM-DD') FROM calendar
     WHERE day < (SELECT max(view_day) FROM page_view_classifications)
  ),
  classified(day) AS (
    SELECT day FROM calendar
     WHERE EXISTS (SELECT 1 FROM page_view_classifications p WHERE p.view_day = calendar.day)
  )
SELECT (SELECT count(*) FROM classified
         WHERE NOT EXISTS (SELECT 1 FROM page_view_classification_days l WHERE l.view_day = classified.day)
       ) AS days_to_backfill,
       (SELECT count(*) FROM classified) AS classified_days,
       (SELECT count(*) FROM page_view_classification_days) AS ledger_rows;
