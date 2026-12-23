-- AECI-762: the dry-run projection for backfill.sql. One row per bot_name with a NULL
-- bot_purpose: how many rows, and whether backfill.sql would write them. 'left NULL'
-- rows carry a label that mixed purposes (LEGACY_MERGED_LABELS). The NOT IN list is
-- byte for byte the one in backfill.sql.
-- Postgres (AECI-2636): `is_bot = true` on the boolean column. The label tiebreak sorts
-- on lower(bot_name), which stands in for D1's COLLATE NOCASE, then on bot_name.
SELECT bot_name,
       CASE
         WHEN bot_name NOT IN ('OpenAI', 'Meta', 'PerplexityBot', 'ClaudeBot (Anthropic)', 'DuckDuckBot', 'Googlebot')
           THEN 'backfilled'
         ELSE 'left NULL'
       END AS outcome,
       count(*) AS rows,
       min(created_at) AS first_created_at,
       max(created_at) AS last_created_at
  FROM page_views
 WHERE is_bot = true
   AND bot_purpose IS NULL
   AND bot_name IS NOT NULL
 GROUP BY bot_name
 ORDER BY outcome, rows DESC, lower(bot_name), bot_name;
