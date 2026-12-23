-- AECI-762: the dry-run projection for backfill.sql. One row per bot_name with a NULL
-- bot_purpose: how many rows, and whether backfill.sql would write them. 'left NULL'
-- rows carry a label that mixed purposes (LEGACY_MERGED_LABELS). The NOT IN list is
-- byte for byte the one in backfill.sql.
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
 WHERE is_bot = 1
   AND bot_purpose IS NULL
   AND bot_name IS NOT NULL
 GROUP BY bot_name
 ORDER BY outcome, rows DESC, bot_name COLLATE NOCASE, bot_name;
