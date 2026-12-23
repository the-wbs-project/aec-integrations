-- AECI-940: 1 while backfill.sql still has a day to write, else 0. run.sh repeats
-- backfill.sql until this reads 0. The calendar and the day test are backfill.sql's.
WITH RECURSIVE
  calendar(day) AS (
    SELECT (SELECT min(view_day) FROM page_view_classifications)
     WHERE (SELECT min(view_day) FROM page_view_classifications) IS NOT NULL
    UNION ALL
    SELECT date(day, '+1 day') FROM calendar
     WHERE day < (SELECT max(view_day) FROM page_view_classifications)
  )
SELECT EXISTS (
         SELECT 1 FROM calendar
          WHERE NOT EXISTS (SELECT 1 FROM page_view_classification_days l WHERE l.view_day = calendar.day)
            AND EXISTS (SELECT 1 FROM page_view_classifications p WHERE p.view_day = calendar.day)
       ) AS more;
